import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import projection from "../projection.ts";
import { ELISION_MARKER } from "../projection-policy.ts";
import { excerptTool, recoverExcerpts } from "./evidence-excerpt.mjs";

const ai = import.meta.resolve("@earendil-works/pi-ai");
const { convertResponsesMessages } = await import(new URL("./api/openai-responses-shared.js", ai));
const { values } = parseArgs({ options: {
  model: { type: "string", default: "gpt-6-luna" },
  run: { type: "string" },
  "skip-whole": { type: "boolean", default: false },
  "output-cap": { type: "string", default: "2048" },
  "legacy-prompt": { type: "boolean", default: false },
  budget: { type: "string", default: "1" },
} });
// Published standard long-context prices per million: input, cache read,
// 30-minute cache write, output. The actual request is not a background job.
const prices = new Map([["gpt-6-luna", [0.2, 0.02, 0.25, 0.75]], ["gpt-6.2-sol", [4, 0.2, 5, 15]]]);
const rates = prices.get(values.model);
assert.ok(rates, "choose a supported long-context model");
const contextWindow = 1_050_000;
const maxInput = 922_000;
const maxOutput = Number(values["output-cap"]);
assert.ok(Number.isInteger(maxOutput) && maxOutput >= 256 && maxOutput <= 4096);
const reservation = (values["skip-whole"] ? 2 : 3) * (contextWindow * rates[2] + maxOutput * rates[3]) / 1e6;
assert.ok(reservation <= Number(values.budget) && Number(values.budget) <= 12, "reservation exceeds budget");
const model = { api: "openai-responses", provider: "openai", id: values.model, input: ["text"], reasoning: true };
const seed = values.run ? randomUUID() : "offline";
const token = (suffix) => createHash("sha256").update(`${seed}:${suffix}`).digest("hex").slice(0, 10).toUpperCase();
const text = (value) => ({ type: "text", text: value });
const user = (content) => ({ role: "user", timestamp: 0, content });
const assistant = (...content) => ({ role: "assistant", timestamp: 0, api: model.api,
  provider: model.provider, model: model.id, stopReason: "stop", content });
const paths = ["audit/blue.log", "audit/green.log"];
const receipts = [token("blue"), token("green")];
const filler = (units) => " a b c d e f g h".repeat(units);
const originals = new Map();
const messages = [{ role: "system", timestamp: 0, content: [
  `Synthetic replay ${seed}. Answer only the latest audit question.`,
  values["legacy-prompt"]
    ? 'Use one recover_excerpts call for all missing source fields, then answer only as {"value":"BLUE|GREEN"}.'
    : "Use one recover_excerpts call for all missing source fields. Copy the exact text after receipt= for each path into the corresponding JSON field.",
  "Do not guess a receipt. Repetitive filler is unrelated to the requested fields.",
].join("\n") }];
for (let i = 0; i < 24; i++) {
  const path = paths[i] ?? `audit/filler-${i}.log`;
  const name = i < 2 ? "read" : "context_lookup"; // protected retained ballast
  const id = `call_window_${i}`;
  const content = i < 2 ? `${filler(5_500)}\nreceipt=${receipts[i]}\n${filler(5_500)}` : filler(5_025);
  if (i < 2) originals.set(path, content);
  messages.push(user(`Check ${path}.`),
    { ...assistant({ type: "toolCall", id, name, arguments: { path } }), stopReason: "toolUse" },
    { role: "toolResult", timestamp: 0, toolName: name, toolCallId: id, isError: false, content: [text(content)] },
    assistant(text("Audit source checked.")));
}
messages.push(user(`What are the exact receipt values from ${paths[0]} then ${paths[1]}?`));
const handlers = new Map();
const runtime = projection({ on: (name, handler) => handlers.set(name, handler) });
runtime.setMode("apply");
const projected = handlers.get("context_with_system")({ messages }, {
  model, getContextUsage: () => ({ percent: 100 }), sessionManager: { getBranch: () => [] },
})?.messages;
assert.ok(projected);
assert.equal(projected.filter((m) => m.role === "toolResult" && m.content[0].text.includes(ELISION_MARKER)).length, 2);
assert.ok(projected.every((m) => m.role !== "toolResult" || receipts.every((r) => !m.content[0].text.includes(r))));
const input = convertResponsesMessages(model, { messages: projected }, new Set([model.provider]));
const body = { model: model.id, store: false, truncation: "disabled", prompt_cache_key: seed,
  max_output_tokens: maxOutput, reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"],
  tools: [excerptTool], parallel_tool_calls: false, input,
  ...(!values["legacy-prompt"] && { text: { format: { type: "json_schema", name: "receipts", strict: true,
    schema: { type: "object", additionalProperties: false, required: ["blue_receipt", "green_receipt"],
      properties: { blue_receipt: { type: "string" }, green_receipt: { type: "string" } } } } } }) };
console.log(`Projected prompt: ${Buffer.byteLength(JSON.stringify(body))} serialized bytes. Generation reservation $${reservation.toFixed(2)}.`);
if (!values.run) process.exit(0);
assert.ok(process.env.OPENAI_API_KEY, "OPENAI_API_KEY is required for --run");

const fd = openSync(values.run, "wx", 0o600);
const record = (row) => writeSync(fd, `${JSON.stringify(row)}\n`);
async function post(route, payload) {
  const response = await fetch(`https://api.openai.com/v1/responses${route}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(240_000),
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, data: await response.json() };
}
async function count(arm, payload) {
  const { status, data } = await post("/input_tokens", { model: payload.model, truncation: payload.truncation,
    tools: payload.tools, tool_choice: payload.tool_choice, parallel_tool_calls: payload.parallel_tool_calls, input: payload.input });
  record({ kind: "count", arm, status, code: data.error?.code, tokens: data.input_tokens });
  console.log(arm, "count", status, data.input_tokens ?? data.error?.code);
  return { status, data };
}
async function generate(arm, payload) {
  let { status, data } = await post("", payload);
  if (status === 429 && data.error?.code === "rate_limit_exceeded") {
    record({ kind: "retry", arm, status, code: data.error.code, delaySeconds: 65 });
    console.log(arm, "rate limited; waiting one minute before retry");
    await delay(65_000);
    ({ status, data } = await post("", payload));
  }
  const output = data.output?.map(({ encrypted_content, ...item }) => item);
  record({ kind: "generation", arm, status, code: data.error?.code, model: data.model, id: data.id,
    completion: data.status, incomplete: data.incomplete_details, usage: data.usage, output });
  console.log(arm, "generation", status, data.usage?.input_tokens ?? data.error?.code);
  return { status, data };
}
try {
  record({ kind: "run", model: model.id, seed, contextWindow, maxInput, maxOutput, rates, reservation, receipts,
    answerFormat: values["legacy-prompt"] ? "legacy" : "named-fields" });
  const initialCount = await count("initial", body);
  assert.equal(initialCount.status, 200);
  assert.ok(initialCount.data.input_tokens > 0.94 * maxInput && initialCount.data.input_tokens + maxOutput < maxInput,
    "initial replay is not within the planned input band");
  const initial = await generate("initial", body);
  assert.equal(initial.status, 200, "initial request did not fit or provider limits denied it");
  const calls = initial.data.output.filter((item) => item.type === "function_call");
  assert.equal(calls.length, 1, "model did not request exactly one batch of recovery excerpts");
  const call = calls[0];
  assert.equal(call.name, excerptTool.name);
  const args = JSON.parse(call.arguments);
  const excerpts = recoverExcerpts(originals, args);
  assert.deepEqual(new Set(excerpts?.paths), new Set(paths), "model did not request both sources");
  const recovery = (output) => ({ ...body, tool_choice: "none",
    input: [...input, ...initial.data.output, { type: "function_call_output", call_id: call.call_id, output }] });
  const whole = recovery(JSON.stringify({ originals: excerpts.paths.map((path) => ({ path, text: originals.get(path) })) }));
  const bounded = recovery(excerpts.output);
  const boundedCount = await count("bounded", bounded);
  assert.equal(boundedCount.status, 200);
  assert.ok(boundedCount.data.input_tokens + maxOutput < maxInput);
  if (!values["skip-whole"]) {
    const wholeCount = await count("whole", whole);
    assert.ok(wholeCount.status === 200 ? wholeCount.data.input_tokens > contextWindow :
      wholeCount.status === 400 && wholeCount.data.error?.code === "context_length_exceeded", "unexpected whole-log count result");
    const wholeResult = await generate("whole", whole);
    assert.equal(wholeResult.status, 400);
    assert.equal(wholeResult.data.error?.code, "context_length_exceeded");
  }
  const result = await generate("bounded", bounded);
  assert.equal(result.status, 200);
  const answer = result.data.output.filter((item) => item.type === "message").flatMap((item) => item.content)
    .filter((item) => item.type === "output_text").map((item) => item.text).join("");
  let value;
  try { value = JSON.parse(answer); } catch { /* malformed answer is not a pass */ }
  const correct = values["legacy-prompt"] ? value?.value === receipts.join("|")
    : value?.blue_receipt === receipts[0] && value?.green_receipt === receipts[1];
  record({ kind: "verdict", correct, fit: result.status === 200, completion: result.data.status,
    incompleteReason: result.data.incomplete_details?.reason, excerptBytes: Buffer.byteLength(excerpts.output) });
  console.log(`Exact answer: ${correct}; excerpt payload ${Buffer.byteLength(excerpts.output)} bytes.`);
} finally { closeSync(fd); }
