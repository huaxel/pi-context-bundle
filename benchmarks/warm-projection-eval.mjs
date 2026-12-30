import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import projection from "../projection.ts";
import { DEFAULT_POLICY, ELISION_MARKER, projectMessages, projectionEconomics } from "../projection-policy.ts";

const ai = import.meta.resolve("@earendil-works/pi-ai");
const { convertResponsesMessages } = await import(new URL("./api/openai-responses-shared.js", ai));
const { values } = parseArgs({ options: {
  model: { type: "string", default: "gpt-6.2-sol" },
  run: { type: "string" },
  summarize: { type: "string", multiple: true },
  budget: { type: "string", default: "15" },
  steps: { type: "string", default: "24" },
  traces: { type: "string", default: "2" },
  "start-trace": { type: "string", default: "0" },
  "catalog-cost": { type: "boolean", default: false },
} });
const ratesByModel = {
  "gpt-6.2-sol": { input: 2, read: 0.1, write: 2.5, output: 10 },
  "gpt-6.1-terra": { input: 1, read: 0.05, write: 1.25, output: 5 },
};
const hash = (seed) => createHash("sha256").update(seed).digest("hex");
const outputLimit = 256;

function cost(usage, rates) {
  const { input_tokens: input, output_tokens: output, input_tokens_details: details } = usage;
  const read = details?.cached_tokens ?? 0;
  const write = details?.cache_write_tokens;
  assert.ok(Number.isInteger(write) && write >= 0 && read + write <= input, "need cache-write usage to meter this run");
  assert.ok(!details?.cache_write_tokens_details?.ttl_12h_tokens, "unexpected twelve-hour cache writes");
  return ((input - read - write) * rates.input + read * rates.read + write * rates.write + output * rates.output) / 1e6;
}

function summarize(path) {
  const [header, ...records] = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(header.experiment, "warm-prefix-v1");
  console.log(`\n${header.model} (${path})`);
  const startTrace = header.startTrace ?? 0;
  for (let trace = startTrace; trace < startTrace + (header.traces ?? 2); trace++) {
    const full = records.filter((r) => r.trace === trace && r.arm === "full");
    const applied = records.filter((r) => r.trace === trace && r.arm === "apply");
    const n = Math.min(full.length, applied.length);
    let fullUsd = 0, applyUsd = 0, fullInputs = 0, applyInputs = 0;
    let preRewriteDelta, firstPayback;
    const rows = [];
    for (let i = 0; i < n; i++) {
      const a = full[i], b = applied[i];
      assert.equal(a.step, i);
      assert.equal(b.step, i);
      if (preRewriteDelta === undefined && b.prefix < b.previousItems) preRewriteDelta = applyUsd - fullUsd;
      fullUsd += cost(a.usage, header.rates);
      applyUsd += cost(b.usage, header.rates);
      fullInputs += a.usage.input_tokens;
      applyInputs += b.usage.input_tokens;
      if (firstPayback === undefined && preRewriteDelta !== undefined && applyUsd - fullUsd <= preRewriteDelta) firstPayback = i + 1;
      rows.push({ step: i + 1, elided: b.elided, rewrite: b.prefix < b.previousItems,
        fullCache: a.usage.input_tokens_details.cached_tokens, applyCache: b.usage.input_tokens_details.cached_tokens,
        fullMilliUsd: +(1000 * cost(a.usage, header.rates)).toFixed(2), applyMilliUsd: +(1000 * cost(b.usage, header.rates)).toFixed(2),
        cumulativeExtraMilliUsd: +(1000 * (applyUsd - fullUsd)).toFixed(2) });
    }
    console.log(`Trace ${trace + 1}: ${n}/${header.steps} matched requests per arm; ` +
      `exact ACK ${full.slice(0, n).filter((r) => r.correct).length}/${n} full, ${applied.slice(0, n).filter((r) => r.correct).length}/${n} apply`);
    console.table(rows);
    console.log(`Full $${fullUsd.toFixed(3)}, apply $${applyUsd.toFixed(3)}; ${fullInputs} vs ${applyInputs} input tokens.`);
    console.log(`Rewrite payback: ${firstPayback ? `request ${firstPayback}` : "not observed"} (excluding cost differences before the first rewrite).`);
  }
  console.log(`Metered spend (all rows): $${records.reduce((sum, r) => sum + cost(r.usage, header.rates), 0).toFixed(3)}`);
}
if (values.summarize) {
  assert.ok(!values.run, "--summarize does not make requests");
  for (const path of values.summarize) summarize(path);
  process.exit(0);
}
const rates = ratesByModel[values.model];
assert.ok(Object.hasOwn(ratesByModel, values.model));
const budget = Number(values.budget);
assert.ok(Number.isFinite(budget) && budget > 0 && budget <= 20);
assert.ok(!values["catalog-cost"] || !values.run, "--catalog-cost is an offline wire comparison");
const catalogCost = { input: rates.input, output: rates.output, cacheRead: rates.read, cacheWrite: rates.write };
// The metered runs intentionally omit metadata to reproduce the legacy gate.
const model = { api: "openai-responses", provider: "openai", id: values.model, input: ["text"], reasoning: true,
  ...(values["catalog-cost"] && { cost: catalogCost }) };
const epoch = values.run ? randomUUID() : "offline";
const steps = Number(values.steps);
const traces = Number(values.traces);
const startTrace = Number(values["start-trace"]);
assert.ok(Number.isInteger(steps) && steps >= 12 && steps <= 96);
assert.ok(traces === 1 || traces === 2);
assert.ok(startTrace === 0 || (startTrace === 1 && traces === 1));
const user = (content) => ({ role: "user", timestamp: 0, content });
const assistant = (...content) => ({ role: "assistant", timestamp: 0, api: model.api,
  provider: model.provider, model: model.id, stopReason: "stop", content });
const text = (value) => ({ type: "text", text: value });

function scenario(trace, arm) {
  // The early per-arm nonce prevents one arm from warming the other's prefix.
  const cacheKey = hash(`${epoch}:${model.id}:${trace}:${arm}`).slice(0, 32);
  const handlers = new Map();
  const runtime = projection({ on: (name, handler) => handlers.set(name, handler), registerTool() {} });
  runtime.setMode(arm === "full" ? "off" : "apply");
  const ctx = { model, getContextUsage: () => undefined, sessionManager: { getBranch: () => [] } };
  const messages = [{ role: "system", timestamp: 0,
    content: `Synthetic run ${cacheKey}. Follow the latest audit checkpoint request. Respond with its exact ACK only.` }];
  const addRead = (i, size) => {
    const id = `call_warm_${i}`;
    const path = `audit/report-${i}.log`;
    messages.push(user(`Read ${path} for the build audit.`));
    messages.push({ ...assistant({ type: "toolCall", id, name: "read", arguments: { path } }), stopReason: "toolUse" });
    const content = Array.from({ length: size }, (_, j) =>
      `report=${i} shard=${j} check=manifest status=ok digest=${hash(`${trace}:${i}:${j}`).slice(0, 12)}`).join("\n");
    messages.push({ role: "toolResult", timestamp: 0, toolName: "read", toolCallId: id, isError: false, content: [text(content)] });
    messages.push(assistant(text(`Recorded report ${i}.`)));
  };
  // Long logs are concentrated in the next eligible batch. Below the first
  // measured horizon change, the default gate should reject rewriting.
  for (let i = 0; i < 22; i++) addRead(i, i >= 12 && i < 18 ? 98 : 7);
  const requests = [];
  const calibrated = { ...DEFAULT_POLICY, mode: "apply", economics: projectionEconomics(catalogCost) };
  let calibratedOnset;
  let previous = [];
  for (let step = 0; step < steps; step++) {
    if (trace === 1 && step >= 8 && step % 4 === 0) addRead(step + 30, 20);
    const expected = `ACK-${hash(`${trace}:${step}`).slice(0, 8).toUpperCase()}`;
    messages.push(user(`Record the audit checkpoint. Reply only with ${expected}.`));
    const shaped = handlers.get("context_with_system")({ messages }, ctx)?.messages ?? messages;
    if (arm === "apply" && calibratedOnset === undefined && projectMessages(messages.slice(1), calibrated).report.changed) {
      calibratedOnset = step + 1;
    }
    const input = convertResponsesMessages(model, { messages: shaped }, new Set([model.provider]));
    const items = input.map((item) => JSON.stringify(item));
    let prefix = 0;
    while (prefix < previous.length && previous[prefix] === items[prefix]) prefix++;
    const elided = items.filter((item) => item.includes(ELISION_MARKER)).length - Number(items[0].includes(ELISION_MARKER));
    requests.push({ expected, prefix, previousItems: previous.length, elided, body: {
      model: model.id, store: false, reasoning: { effort: "low" }, max_output_tokens: outputLimit,
      prompt_cache_key: cacheKey, input,
    } });
    previous = items;
    // Teacher-forced transcript keeps future history identical across arms;
    // the provider's actual answer is scored but never feeds the next prompt.
    messages.push(assistant(text(expected)));
  }
  return { requests, calibratedOnset };
}

const scenarios = Array.from({ length: traces }, (_, index) => {
  const trace = startTrace + index;
  const full = scenario(trace, "full");
  const apply = scenario(trace, "apply");
  return { trace, full: full.requests, apply: apply.requests, calibratedOnset: apply.calibratedOnset };
});
let reservation = 0;
for (const { full, apply, calibratedOnset } of scenarios) {
  assert.ok(full.every((r) => r.elided === 0 && r.prefix === r.previousItems));
  const onset = apply.findIndex((r) => r.elided > 0);
  if (values["catalog-cost"]) {
    assert.equal(onset, -1);
    assert.ok(apply.every((r) => r.prefix === r.previousItems));
    const comparable = ({ body: { prompt_cache_key, input, ...body } }) => ({ ...body,
      input: [{ ...input[0], content: input[0].content.replace(prompt_cache_key, "ARM") }, ...input.slice(1)] });
    assert.deepEqual(apply.map(comparable), full.map(comparable), "only isolation fields may differ");
    console.log(`Catalog-priced apply matches full at all ${steps} steps, excluding deliberate cache isolation.`);
    continue;
  }
  assert.ok(onset > 0 && onset < steps - 5, "need a warmed prefix before default projection activates");
  assert.equal(apply[onset].prefix, 0, "first projection should rewrite the opening instruction");
  assert.ok(apply.some((r, i) => i > onset && r.prefix === r.previousItems), "need a stable projected prefix after rewrite");
  for (const r of [...full, ...apply]) {
    reservation += ((Buffer.byteLength(JSON.stringify(r.body)) + 4096) * rates.write + outputLimit * rates.output) / 1e6;
  }
  console.log(`Offline trace: first projected request ${onset + 1}/${steps}; ${apply[onset].elided} shortened results. ` +
    `At provider prices, first rewrite: ${calibratedOnset ?? "none"}.`);
}
if (values["catalog-cost"]) process.exit(0);
console.log(`Conservative reservation $${reservation.toFixed(2)} (limit $${budget}).`);
assert.ok(reservation <= budget, "reservation exceeds budget");
if (!values.run) process.exit(0);
assert.ok(process.env.OPENAI_API_KEY, "OPENAI_API_KEY is required for --run");

async function run(body) {
  const serialized = JSON.stringify(body);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" }, body: serialized,
    });
    const data = await response.json();
    if (response.status === 429 && data.error?.code === "rate_limit_exceeded" && attempt < 4) {
      await delay(3000 * 2 ** attempt);
      continue;
    }
    if (!response.ok) throw new Error(`OpenAI HTTP ${response.status} (${data.error?.code ?? "unknown"})`);
    const answer = data.output?.filter((item) => item.type === "message").flatMap((item) => item.content)
      .filter((item) => item.type === "output_text").map((item) => item.text).join("");
    return { answer, usage: data.usage, responseId: data.id, responseModel: data.model, status: data.status };
  }
}
const fd = openSync(values.run, "wx", 0o600);
const record = (row) => writeSync(fd, `${JSON.stringify(row)}\n`);
record({ experiment: "warm-prefix-v1", model: model.id, epoch, rates, reservation, steps, traces, startTrace });
try {
  // Interleave in alternating order; never send two requests for the same arm
  // concurrently, so its previous prefix has been written before reuse.
  for (const { trace, ...byArm } of scenarios) for (let step = 0; step < steps; step++) {
    for (const arm of (step + trace) % 2 ? ["apply", "full"] : ["full", "apply"]) {
      const { body, expected, ...shape } = byArm[arm][step];
      const result = await run(body);
      record({ trace, step, arm, correct: result.answer?.trim() === expected, expected, ...shape, ...result });
      cost(result.usage, rates); // Stop before incurring more spend if cache usage is unaccountable.
    }
  }
} finally { closeSync(fd); }
summarize(values.run);
