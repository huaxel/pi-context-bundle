import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_POLICY } from "../projection-policy.ts";
import { readJsonl, sessionMessages, trimToBudget, selectProbes, probeQuestion,
  normalizeTarget, recoverableResults, resolveRecovery, addUsage } from "./session-replay.mjs";
import { createArm, BUILTIN_ARMS, OFFLINE_ARMS, PAID_ARMS } from "./session-replay-arms.mjs";

const ai = import.meta.resolve("@earendil-works/pi-ai");
const { convertResponsesMessages } = await import(new URL("./api/openai-responses-shared.js", ai));
const { convertMessages: convertCompletionsMessages } = await import(new URL("./api/openai-completions.js", ai));

const PRICES = {
  "gpt-6.2-sol": { input: 2, read: 0.1, write: 2.5, output: 10 },
  "gpt-6.1-terra": { input: 1, read: 0.05, write: 1.25, output: 5 },
  "gpt-6-luna": { input: 0.1, read: 0.01, write: 0.125, output: 0.5 },
  "gpt-6.2-astra": { input: 8, read: 0.4, write: 10, output: 40 },
};

const { values } = parseArgs({ options: {
  sessions: { type: "string" },
  session: { type: "string", multiple: true },
  limit: { type: "string", default: "2" },
  skip: { type: "string", default: "0" },
  "max-messages": { type: "string", default: "80" },
  "max-tokens": { type: "string", default: "16000" },
  "output-tokens": { type: "string", default: "512" },
  steps: { type: "string", default: "4" },
  probes: { type: "string", default: "3" },
  provider: { type: "string", default: "openai" },
  model: { type: "string", default: "gpt-6.2-sol" },
  api: { type: "string" },
  "base-url": { type: "string" },
  "input-price": { type: "string" },
  "output-price": { type: "string" },
  "cache-read-price": { type: "string" },
  "cache-write-price": { type: "string" },
  arms: { type: "string" },
  budget: { type: "string", default: "5" },
  run: { type: "string" },
  "allow-session-content": { type: "boolean", default: false },
  recovery: { type: "boolean", default: false },
  summarize: { type: "string" },
} });

const hash = (seed) => createHash("sha256").update(seed).digest("hex");
const outputLimit = Number(values["output-tokens"]);
assert.ok(Number.isInteger(outputLimit) && outputLimit >= 16 && outputLimit <= 32768,
  "--output-tokens must be an integer between 16 and 32768");
const MAX_RECOVERY_CALLS = 2;
const RECOVERY_FUNCTION = {
  name: "projection_unfold",
  description: "Restore an omitted or shortened earlier tool result verbatim. Pass a tool call id, a tool name, or a tool/target substring such as `read src/app.ts`.",
  parameters: {
    type: "object",
    properties: { target: { type: "string", description: "Tool call id, tool name, or tool/target substring." } },
    required: ["target"],
    additionalProperties: false,
  },
  strict: true,
};
const RECOVERY_TOOL_RESPONSES = { type: "function", ...RECOVERY_FUNCTION };
const RECOVERY_TOOL_COMPLETIONS = { type: "function", function: RECOVERY_FUNCTION };

function normalizeCompletionUsage(usage) {
  if (!usage) return usage;
  const details = usage.prompt_tokens_details ?? {};
  return {
    input_tokens: usage.prompt_tokens ?? 0,
    output_tokens: usage.completion_tokens ?? 0,
    input_tokens_details: {
      cached_tokens: details.cached_tokens ?? 0,
      cache_write_tokens: details.cache_write_tokens ?? 0,
    },
  };
}

function usageCost(usage, rates) {
  const input = usage?.input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  const details = usage?.input_tokens_details ?? {};
  const read = details.cached_tokens ?? 0;
  const write = details.cache_write_tokens ?? 0;
  assert.ok(read >= 0 && write >= 0 && read + write <= input, "cache usage exceeds input tokens");
  return ((input - read - write) * rates.input + read * rates.read
    + write * rates.write + output * rates.output) / 1e6;
}

function summarizeRun(path) {
  const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(header.experiment, "session-replay-v1");
  const table = [];
  for (const arm of header.arms) {
    const armRows = rows.filter((row) => row.arm === arm);
    const probes = armRows.filter((row) => row.kind === "probe");
    const acks = armRows.filter((row) => row.kind === "ack");
    const input = armRows.reduce((sum, row) => sum + (row.usage?.input_tokens ?? 0), 0);
    const read = armRows.reduce((sum, row) => sum + (row.usage?.input_tokens_details?.cached_tokens ?? 0), 0);
    const cost = armRows.reduce((sum, row) => sum + usageCost(row.usage, header.rates), 0);
    const entry = {
      arm,
      "probe correct": `${probes.filter((row) => row.correct).length}/${probes.length}`,
      "probe retained": `${probes.filter((row) => row.retained).length}/${probes.length}`,
      UNKNOWN: probes.filter((row) => row.unknown).length,
      "ACK correct": `${acks.filter((row) => row.correct).length}/${acks.length}`,
      requests: armRows.length,
      "input tokens": input,
      "cache read %": input > 0 ? Math.round((read / input) * 100) : 0,
      usd: Number(cost.toFixed(3)),
      rewrites: armRows.filter((row) => row.step > 0 && row.prefix < row.previousItems).length,
      "paged items": armRows.reduce((sum, row) => sum + (row.paged ?? 0), 0),
      faults: armRows.reduce((sum, row) => sum + (row.faults ?? 0), 0),
    };
    if (header.recovery) {
      entry["recovery calls"] = armRows.reduce((sum, row) => sum + (row.recoveryCalls ?? 0), 0);
      entry["recovery bytes"] = armRows.reduce((sum, row) => sum + (row.recoveryBytes ?? 0), 0);
    }
    table.push(entry);
  }
  console.log(`\n${header.provider ?? "openai"}/${header.model} (${path})`);
  console.table(table);
  const traces = [...new Set(rows.map((row) => row.trace))];
  for (const trace of traces) {
    const traceRows = rows.filter((row) => row.trace === trace);
    const costs = header.arms.map((arm) => ({
      arm,
      usd: traceRows.filter((row) => row.arm === arm)
        .reduce((sum, row) => sum + usageCost(row.usage, header.rates), 0),
    }));
    console.log(`Trace ${trace}: ` + costs.map(({ arm, usd }) => `${arm} $${usd.toFixed(3)}`).join(", "));
  }
  console.log(`Metered spend (all rows): $${rows.reduce((sum, row) => sum + usageCost(row.usage, header.rates), 0).toFixed(3)}`);
}

if (values.summarize) {
  assert.ok(!values.run, "--summarize does not make requests");
  summarizeRun(values.summarize);
  process.exit(0);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function resolveProvider(providerName, modelId) {
  if (providerName === "openai") {
    const rates = PRICES[modelId];
    assert.ok(rates, `unknown openai model price: ${modelId}`);
    return {
      rates, provider: providerName, baseUrl: "https://api.openai.com/v1",
      apiKey: () => process.env.OPENAI_API_KEY,
      model: { api: "openai-responses", provider: "openai", id: modelId, input: ["text"], reasoning: true },
      headers: () => ({}),
    };
  }
  const store = readJson(join(homedir(), ".pi", "agent", "models-store.json"));
  const meta = store?.[providerName]?.models?.find((entry) => entry.id === modelId);
  const api = values.api ?? meta?.api;
  const baseUrl = values["base-url"] ?? meta?.baseUrl;
  assert.ok(api === "openai-responses" || api === "openai-completions",
    `${providerName}/${modelId}: set --api openai-responses or openai-completions`);
  assert.ok(baseUrl, `${providerName}/${modelId} has no baseUrl; pass --base-url`);
  const cost = meta?.cost;
  const price = (flag, value, fallback) => {
    if (values[flag] !== undefined) return Number(values[flag]);
    if (value !== undefined) return value;
    assert.fail(`${providerName}/${modelId} lacks cost metadata; pass --${flag}`);
  };
  const rates = {
    input: price("input-price", cost?.input),
    read: price("cache-read-price", cost?.cacheRead ?? 0),
    write: price("cache-write-price", cost?.cacheWrite ?? 0),
    output: price("output-price", cost?.output),
  };
  for (const [name, value] of Object.entries(rates)) {
    assert.ok(Number.isFinite(value) && value >= 0, `invalid ${name} price: ${value}`);
  }
  const auth = readJson(join(homedir(), ".pi", "agent", "auth.json"))?.[providerName];
  const storedKey = auth?.type === "api_key" ? (auth.key ?? auth.apiKey) : undefined;
  const opencode = providerName === "opencode-go" || providerName === "opencode";
  return {
    rates, provider: providerName, baseUrl,
    apiKey: () => typeof storedKey === "string" && storedKey.length > 0 ? storedKey : undefined,
    model: {
      ...(meta ?? {}), api, provider: providerName, id: modelId,
      input: meta?.input ?? ["text"], reasoning: meta?.reasoning ?? true,
    },
    headers: (body) => opencode ? { "x-opencode-session": String(body.prompt_cache_key ?? "session-replay") } : {},
  };
}

const providerConfig = resolveProvider(values.provider, values.model);
const rates = providerConfig.rates;
const model = providerConfig.model;
const budget = Number(values.budget);
assert.ok(Number.isFinite(budget) && budget > 0 && budget <= 35);
const steps = Number(values.steps);
assert.ok(Number.isInteger(steps) && steps >= 1 && steps <= 48);
const probeCount = Number(values.probes);
assert.ok(Number.isInteger(probeCount) && probeCount >= 1 && probeCount <= 12);
const limit = Number(values.limit);
assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 500);
const skip = Number(values.skip);
assert.ok(Number.isInteger(skip) && skip >= 0 && skip <= 5000);
const maxMessages = Number(values["max-messages"]);
const maxTokens = Number(values["max-tokens"]);
assert.ok(Number.isInteger(maxMessages) && maxMessages >= 40 && maxMessages <= 500);
assert.ok(Number.isFinite(maxTokens) && maxTokens >= 2000 && maxTokens <= 400000);

const armNames = (values.arms ?? (values.run ? PAID_ARMS : OFFLINE_ARMS).join(",")).split(",").map((name) => name.trim()).filter(Boolean);
for (const name of armNames) assert.ok(BUILTIN_ARMS.includes(name), `unknown arm: ${name}`);
assert.equal(new Set(armNames).size, armNames.length, "arms must be unique");

const sessionDir = values.sessions ?? join(homedir(), ".pi", "agent", "sessions");
const files = [];
for (const path of values.session ?? []) files.push({ path, mtime: 0 });
function walk(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const full = join(dir, name);
    let stat;
    try { stat = statSync(full); } catch { continue; }
    if (stat.isDirectory()) walk(full);
    else if (name.endsWith(".jsonl")) files.push({ path: full, mtime: stat.mtimeMs });
  }
}
if (!values.session?.length) walk(sessionDir);
const seenFiles = new Set();
const orderedFiles = files.filter((file) => {
  if (seenFiles.has(file.path)) return false;
  seenFiles.add(file.path);
  return true;
}).sort((a, b) => b.mtime - a.mtime);

const minMessages = DEFAULT_POLICY.preserveMessages + 8;
const skipped = { unreadable: 0, short: 0, trimmed: 0, noProbes: 0, sampledOut: 0 };
const traces = [];
let usable = 0;
for (const file of orderedFiles) {
  if (traces.length >= limit) break;
  let entries;
  try { entries = readJsonl(file.path); } catch { skipped.unreadable += 1; continue; }
  const all = sessionMessages(entries);
  if (all.length < minMessages) { skipped.short += 1; continue; }
  const messages = trimToBudget(all, { maxMessages, maxTokens });
  if (messages.length < minMessages) { skipped.trimmed += 1; continue; }
  const probes = selectProbes(messages, { count: Math.min(probeCount, steps) });
  if (probes.length === 0) { skipped.noProbes += 1; continue; }
  usable += 1;
  if (usable <= skip) { skipped.sampledOut += 1; continue; }
  traces.push({ key: hash(`${file.path}:${entries.length}`).slice(0, 10), messages, probes });
}
assert.ok(traces.length > 0, `no usable session traces in ${sessionDir} (${JSON.stringify(skipped)})`);
console.log(`Loaded ${traces.length} trace(s); skipped ${JSON.stringify(skipped)}.`);
for (const trace of traces) console.log(`  ${trace.key}: ${trace.messages.length} messages, ${trace.probes.length} probe(s)`);

const shot = values.run ? randomUUID() : "offline";
const catalogCost = { input: rates.input, cacheRead: rates.read, output: rates.output, cacheWrite: rates.write };
const scenarios = traces.map((trace) => {
  const arms = {};
  const runtimes = new Map();
  for (const name of armNames) {
    const arm = createArm(name, model, catalogCost);
    runtimes.set(name, arm);
    const nonce = values.run ? hash(`${shot}:${model.id}:${trace.key}:${name}`).slice(0, 12) : "offline";
    const cacheKey = values.run
      ? hash(`${shot}:${trace.key}:${name}`).slice(0, 32)
      : hash(`offline:${trace.key}:${name}`).slice(0, 32);
    const history = structuredClone(trace.messages);
    history.unshift({
      role: "system", timestamp: 0,
      content: `Replay transcript ${nonce}. Answer the latest user request exactly.`,
    });
    const requests = [];
    let previous = [];
    for (let step = 0; step < steps; step++) {
      const probe = step < trace.probes.length ? trace.probes[step] : undefined;
      const expected = probe ? probe.value : `ACK-${hash(`${trace.key}:${step}:${nonce}`).slice(0, 8).toUpperCase()}`;
      history.push({
        role: "user", timestamp: 0,
        content: [{ type: "text", text: probe ? probeQuestion(probe) : `Reply only with ${expected}.` }],
      });
      assert.ok(!probe || !probeQuestion(probe).includes(probe.value), "probe question leaked its answer");
      const { messages: shaped, changed, paged = 0, faults = 0, appended = [] } = arm.transform(history);
      const input = model.api === "openai-responses"
        ? convertResponsesMessages(model, { messages: shaped }, new Set([model.provider]))
        : convertCompletionsMessages(model, { messages: shaped }, { supportsDeveloperRole: false });
      const items = input.map((item) => JSON.stringify(item));
      let prefix = 0;
      while (prefix < previous.length && previous[prefix] === items[prefix]) prefix++;
      const serialized = JSON.stringify(input);
      const retained = probe ? serialized.includes(probe.value) : null;
      const elided = items.filter((item) => item.includes("[context projection]")).length;
      const estPromptTokens = Math.ceil(serialized.length / 4);
      const recoverable = values.recovery ? recoverableResults(history, serialized) : [];
      const recoveryBody = values.recovery && model.api === "openai-responses"
        ? { tools: [RECOVERY_TOOL_RESPONSES], parallel_tool_calls: false, tool_choice: "auto" }
        : values.recovery
          ? { tools: [RECOVERY_TOOL_COMPLETIONS], parallel_tool_calls: false, tool_choice: "auto" }
          : {};
      const body = model.api === "openai-responses"
        ? {
          model: model.id, store: false, reasoning: { effort: "low" },
          max_output_tokens: outputLimit, prompt_cache_key: cacheKey, input, ...recoveryBody,
        }
        : { model: model.id, messages: input, max_tokens: outputLimit, stream: false, ...recoveryBody };
      requests.push({
        step, kind: probe ? "probe" : "ack", expected, retained, elided, paged, faults, changed,
        prefix, previousItems: previous.length, estPromptTokens, recoverable, body,
      });
      previous = items;
      history.push(...appended);
      history.push({
        role: "assistant", timestamp: 0, api: model.api, provider: model.provider, model: model.id,
        stopReason: "stop", content: [{ type: "text", text: "OK." }],
      });
    }
    arms[name] = requests;
  }
  return { trace: trace.key, messageCount: trace.messages.length, probes: trace.probes.length, arms, runtimes };
});

// Deterministic invariants: full context retains every probe; a report-only arm
// must leave the wire transcript identical to full.
const fullArm = scenarios[0].arms.full;
if (fullArm) {
  for (const scenario of scenarios) {
    for (const row of scenario.arms.full) {
      assert.ok(row.kind !== "probe" || row.retained, `full context lost a probe value in trace ${scenario.trace} step ${row.step}`);
    }
    if (scenario.arms.report) {
      for (let step = 0; step < steps; step++) {
        const a = scenario.arms.full[step], b = scenario.arms.report[step];
        assert.equal(b.changed, false);
        assert.equal(b.estPromptTokens, a.estPromptTokens);
        assert.equal(b.retained, a.retained);
      }
    }
  }
}

const offlineTable = [];
for (const name of armNames) {
  let probeTotal = 0, probeRetained = 0, changed = 0, rewrites = 0, estTokens = 0, pagedItems = 0, faults = 0, firstChange, firstRewrite;
  for (const scenario of scenarios) {
    for (const row of scenario.arms[name]) {
      if (row.kind === "probe") {
        probeTotal += 1;
        if (row.retained) probeRetained += 1;
      }
      if (row.changed) {
        changed += 1;
        if (firstChange === undefined) firstChange = row.step + 1;
      }
      if (row.step > 0 && row.prefix < row.previousItems) {
        rewrites += 1;
        if (firstRewrite === undefined) firstRewrite = row.step + 1;
      }
      estTokens += row.estPromptTokens;
      pagedItems += row.paged ?? 0;
      faults += row.faults ?? 0;
    }
  }
  const baselineName = armNames.includes("full") ? "full" : armNames[0];
  const fullTokens = scenarios.reduce((sum, scenario) =>
    sum + scenario.arms[baselineName].reduce((inner, row) => inner + row.estPromptTokens, 0), 0);
  const recoverable = scenarios.reduce((sum, scenario) =>
    sum + scenario.arms[name].reduce((inner, row) => inner + (row.recoverable?.length ?? 0), 0), 0);
  offlineTable.push({
    arm: name,
    "probe retained": `${probeRetained}/${probeTotal}`,
    ...(values.recovery && { recoverable }),
    "changed requests": changed,
    "first change": firstChange ?? "-",
    rewrites,
    "first rewrite": firstRewrite ?? "-",
    "paged items": pagedItems,
    faults,
    "est prompt tokens": estTokens,
    [`vs ${baselineName}`]: fullTokens > 0 ? `${(((estTokens - fullTokens) / fullTokens) * 100).toFixed(1)}%` : "-",
  });
}
console.log("\nOffline projection check (deterministic, no paid API calls):");
console.table(offlineTable);

let reservation = 0;
const recoveryFactor = values.recovery ? 1 + MAX_RECOVERY_CALLS : 1;
for (const scenario of scenarios) for (const name of armNames) for (const request of scenario.arms[name]) {
  reservation += recoveryFactor * ((Buffer.byteLength(JSON.stringify(request.body)) + 4096) * Math.max(rates.input, rates.write)
    + outputLimit * rates.output) / 1e6;
}
console.log(`Conservative reservation $${reservation.toFixed(2)} (budget $${budget.toFixed(2)}).`);
if (!values.run) {
  console.log("Offline only. Pass --run out.jsonl --allow-session-content to send these real transcripts to the API.");
  process.exit(0);
}
assert.ok(values["allow-session-content"], "--run sends private session text to the API; pass --allow-session-content");
const apiKey = providerConfig.apiKey();
assert.ok(apiKey, values.provider === "openai"
  ? "OPENAI_API_KEY is required for --run"
  : `no api_key credential for provider ${values.provider}`);
assert.ok(reservation <= budget, "reservation exceeds budget");

const fd = openSync(values.run, "wx", 0o600);
const record = (row) => writeSync(fd, `${JSON.stringify(row)}\n`);
record({
  experiment: "session-replay-v1", provider: model.provider, model: model.id, rates,
  reservation, steps, budget, arms: armNames, recovery: values.recovery,
  maxMessages, maxTokens, outputTokens: outputLimit, probes: probeCount, limit, skip,
  traces: scenarios.map(({ trace, messageCount, probes }) => ({ trace, messageCount, probes })),
});

const baseUrl = providerConfig.baseUrl.replace(/\/+$/, "");
const endpoint = model.api === "openai-responses" ? `${baseUrl}/responses` : `${baseUrl}/chat/completions`;
async function send(body) {
  const serialized = JSON.stringify(body);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: {
        authorization: `Bearer ${apiKey}`, "content-type": "application/json",
        ...providerConfig.headers(body),
      },
      body: serialized,
    });
    const data = await response.json().catch(() => ({}));
    const errorType = String(data.error?.type ?? "");
    const errorMessage = String(data.error?.message ?? "");
    const quotaExhausted = /usage limit|quota|insufficient/i.test(`${errorType} ${errorMessage}`);
    const retryAfter = Number(response.headers.get("retry-after"));
    const longWait = Number.isFinite(retryAfter) && retryAfter > 300;
    const transient = (response.status === 429 || response.status >= 500) && !quotaExhausted && !longWait;
    if (transient && attempt < 7) {
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000 : Math.min(60_000, 2000 * 2 ** attempt + Math.floor(Math.random() * 500));
      await delay(waitMs);
      continue;
    }
    if (!response.ok) {
      throw new Error(`${model.provider} HTTP ${response.status} (${data.error?.code ?? errorType ?? "unknown"}): ${errorMessage.slice(0, 300)}`);
    }
    if (model.api === "openai-responses") {
      const answer = data.output?.filter((item) => item.type === "message").flatMap((item) => item.content)
        .filter((item) => item.type === "output_text").map((item) => item.text).join("");
      return { answer, usage: data.usage, status: data.status, output: data.output ?? [] };
    }
    const message = data.choices?.[0]?.message ?? {};
    const calls = (message.tool_calls ?? []).map((toolCall) => ({
      type: "function_call",
      call_id: toolCall.id,
      name: toolCall.function?.name,
      arguments: toolCall.function?.arguments,
    }));
    return {
      answer: message.content ?? "", usage: normalizeCompletionUsage(data.usage),
      status: data.choices?.[0]?.finish_reason ?? "completed", output: calls,
    };
  }
}

try {
  for (const scenario of scenarios) for (let step = 0; step < steps; step++) {
    const offset = (step + scenario.messageCount) % armNames.length;
    const order = [...armNames.slice(offset), ...armNames.slice(0, offset)];
    for (const name of order) {
      const { body, expected, recoverable, ...shape } = scenario.arms[name][step];
      let result = await send(body);
      let usage = result.usage;
      let input = body.input ?? body.messages;
      let recoveryCalls = 0;
      let recoveryBytes = 0;
      let recoveryMatched = null;
      let recoveryAmbiguous = false;
      while (values.recovery && recoveryCalls < MAX_RECOVERY_CALLS) {
        const calls = (result.output ?? []).filter((item) => item.type === "function_call");
        if (calls.length === 0) break;
        const call = calls[0];
        let target = "";
        try { target = JSON.parse(call.arguments ?? "{}").target ?? ""; } catch { /* treat as missing */ }
        const resolved = resolveRecovery(recoverable ?? [], target);
        input = model.api === "openai-responses"
          ? [...input, call, { type: "function_call_output", call_id: call.call_id, output: resolved.text }]
          : [
            ...input,
            { role: "assistant", content: null, tool_calls: [{
              id: call.call_id, type: "function", function: { name: call.name, arguments: call.arguments },
            }] },
            { role: "tool", tool_call_id: call.call_id, content: resolved.text },
          ];
        recoveryCalls += 1;
        recoveryBytes += resolved.text.length;
        recoveryMatched = resolved.matched;
        recoveryAmbiguous = Boolean(resolved.ambiguous);
        const followUp = {
          ...body, input,
          tool_choice: recoveryCalls < MAX_RECOVERY_CALLS ? "auto" : "none",
        };
        result = await send(followUp);
        usage = addUsage(usage, result.usage);
      }
      scenario.runtimes.get(name).observe(usage);
      const trimmed = result.answer?.trim() ?? "";
      record({
        trace: scenario.trace, step, arm: name, ...shape,
        expectedHash: hash(expected).slice(0, 8),
        correct: trimmed === expected, unknown: /^UNKNOWN\b/i.test(trimmed),
        answerHash: hash(trimmed).slice(0, 12), usage, status: result.status,
        ...(values.recovery && { recoveryCalls, recoveryBytes, recoveryMatched, recoveryAmbiguous }),
      });
      usageCost(usage, rates);
    }
  }
} finally { closeSync(fd); }
summarizeRun(values.run);
