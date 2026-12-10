import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openSync, writeSync, closeSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import projection from "../projection.ts";
import { ELISION_MARKER } from "../projection-policy.ts";
import { resolveBoundSources } from "./bound-source.mjs";
import { EXCERPT_MAX_BYTES, anchorTool, excerptTool, recoverAnchors, recoverExcerpts } from "./evidence-excerpt.mjs";
import { anchorCases, evidenceLines, evidenceQuestion } from "./anchor-fixtures.mjs";
import { candidateTool, expandTool, findCandidates, expandCandidates,
  CANDIDATE_PREVIEW_BYTES, CANDIDATE_EXPANSION_BYTES } from "./evidence-candidates.mjs";

// Same message converters used by Pi. The HTTP transport is deliberately
// standalone: no local agent configuration, tools, or session data.
const ai = import.meta.resolve("@earendil-works/pi-ai");
const { convertMessages } = await import(new URL("./api/openai-completions.js", ai));
const { convertResponsesMessages } = await import(new URL("./api/openai-responses-shared.js", ai));
const { values: options } = parseArgs({ options: {
  model: { type: "string", default: "gpt-4.1-2025-04-14" },
  run: { type: "string" },
  resume: { type: "boolean", default: false },
  targeted: { type: "boolean", default: false },
  pinned: { type: "boolean", default: false },
  pressure: { type: "boolean", default: false },
  "batch-recovery": { type: "boolean", default: false },
  anchors: { type: "boolean", default: false },
  "bound-source": { type: "boolean", default: false },
  "source-hint": { type: "boolean", default: false },
  candidates: { type: "boolean", default: false },
  case: { type: "string", multiple: true },
  replicas: { type: "string", default: "1" },
  offset: { type: "string", default: "0" },
  budget: { type: "string", default: "5" },
} });
// Standard $/million: uncached input, cached input, output, optional 30m cache write.
const prices = new Map([
  ["gpt-4.1-2025-04-14", [2, 0.5, 8]],
  ["gpt-5.4-mini", [0.75, 0.075, 4.5]],
  ["gpt-6.2-sol", [2, 0.1, 10, 2.5]],
  ["gpt-6.2-astra", [8, 0.4, 40, 10]],
  ["gpt-6.1-terra", [1, 0.05, 5, 1.25]],
  ["gpt-6-luna", [0.1, 0.01, 0.5, 0.125]],
]);
const rates = prices.get(options.model);
const responses = rates?.length === 4;
const reasoning = responses || options.model === "gpt-5.4-mini";
const replicas = Number(options.replicas);
const offset = Number(options.offset);
const budget = Number(options.budget);
assert.ok(rates, "choose a model with a known price");
assert.ok(Number.isInteger(replicas) && replicas >= 1 && replicas <= 16);
assert.ok(Number.isInteger(offset) && offset >= 0 && offset <= 10_000);
assert.ok(Number.isFinite(budget) && budget > 0 && budget <= 35);

assert.ok([options.pinned, options.targeted, options.pressure].filter(Boolean).length <= 1,
  "choose one experimental treatment per run");
assert.ok(!options.pressure || responses, "pressure replay requires Responses");
assert.ok(!options["batch-recovery"] || options.pressure, "batch recovery requires pressure replay");
assert.ok(!options.anchors || options["batch-recovery"], "anchor recovery requires the batch recovery comparison");
assert.ok(!options.candidates || options.anchors, "candidate recovery requires the anchor fixtures");
assert.ok(!options["source-hint"] || options.candidates, "source hints require candidate recovery");
assert.ok(!options["bound-source"] || (options.candidates && !options["source-hint"]), "bound prefetch requires candidate recovery without source hints");
const batchTool = options.anchors ? anchorTool : excerptTool;
const catalogCost = { input: rates[0], cacheRead: rates[1], output: rates[2], cacheWrite: rates[3] };
const recoveryLimit = options.pressure ? 2 : 1;
const outputLimit = responses ? 1024 : 192;
const model = { api: responses ? "openai-responses" : "openai-completions",
  provider: "openai", id: options.model, input: ["text"], reasoning, ...(options.pressure && { cost: catalogCost }) };
const user = (content) => ({ role: "user", content, timestamp: 0 });
const block = (text) => ({ type: "text", text });
const assistant = (...content) => ({ role: "assistant", content, timestamp: 0,
  api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse" });
const toolResult = (name, id, text) => ({ role: "toolResult", toolName: name, toolCallId: id,
  content: [block(text)], isError: false, timestamp: 0 });
const token = (seed) => createHash("sha256").update(seed).digest("hex").slice(0, 10).toUpperCase();
const recoveryTool = { type: "function", function: { name: "recover_read", strict: true,
  description: "Recover the original content of one earlier tool output by its exact path.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
} };
const cases = options.anchors ? anchorCases : options.pressure ? {
  "pressure-old": { index: 0, placement: "middle", hidden: true },
  "pressure-recent": { index: 23, placement: "middle" },
  "pressure-two-old": { index: 0, placement: "middle", hidden: true, extraIndex: 1, extraHidden: true },
  "pressure-old-and-recent": { index: 0, placement: "middle", hidden: true, extraIndex: 23 },
  "pressure-two-old-by-alias": { index: 0, placement: "middle", hidden: true, extraIndex: 1, extraHidden: true, alias: true },
  "pressure-preserved-and-old": { index: 0, placement: "middle", tool: "context_lookup", extraIndex: 1, extraHidden: true },
} : {
  "old-middle": { index: 0, placement: "middle", hidden: true },
  "old-head": { index: 0, placement: "head" },
  "old-tail": { index: 0, placement: "tail" },
  "recent-middle": { index: 23, placement: "middle" },
  "preserved-tool": { index: 0, placement: "middle", tool: "context_lookup" },
  "user-correction": { index: 0, placement: "head", correction: true },
  "recent-supersedes": { index: 23, placement: "middle", stale: true },
  "old-authoritative": { index: 0, placement: "middle", hidden: true, stale: true },
  ...((options.targeted || options.pinned) && {
    "old-by-alias": { index: 0, placement: "middle", hidden: true, stale: true, alias: true },
    "missing-value": { index: 0, missing: true },
  }),
  ...(options.pinned && { "old-unpinned": { index: 0, placement: "middle", hidden: true, unpinned: true } }),
};
const treatments = ["full", "projected", ...(options.pinned ? ["pinned"] : options.targeted ? ["targeted"]
  : options["batch-recovery"] ? ["excerpted"] : []), ...(options["source-hint"] ? ["hinted"] : options["bound-source"] ? ["bound"] : [])];
const isBatch = (treatment) => treatment === "excerpted" || treatment === "hinted" || treatment === "bound";
const sequentialInstruction = "If needed, recover up to two earlier outputs with recover_read, one at a time. Never guess a missing identifier.";
const excerptInstruction = options.candidates
  ? "If needed, use find_candidates once for all missing source paths. Give a literal anchor near the evidence. " +
    "If the preview is insufficient, select the candidate for the relevant passage and expand_candidates once. " +
    "Never infer an identifier from a draft or an incomplete excerpt. Use UNKNOWN if evidence is missing."
  : options.anchors
  ? "If needed, recover missing evidence with one recover_anchors call. Use an exact source path and a short literal anchor you expect to occur near the answer. Ask for all missing sources together. Use UNKNOWN if evidence is missing."
  : "If needed, recover missing fields with one recover_excerpts call. Ask for all missing sources in that call. " +
    "Use the exact original path and the field from the user request. Never guess a missing identifier.";
// Replace only the policy notice. Paths already exist in the user's history
// and/or the elision markers; the experiment never supplies the target path.
const targetedNotice = `${ELISION_MARKER} Older tool results can have a shortened middle. ` +
  "When the user needs an exact value and the authoritative result is marked shortened, " +
  "first check its visible evidence. If that does not contain the exact value, call recover_read " +
  "once with that result's exact path before answering UNKNOWN. Do not recover unrelated results " +
  "or substitute an identifier from a different source. If sufficient authoritative evidence is " +
  "already visible, answer directly.";

function fixture(kind, replica) {
  const spec = cases[kind];
  const id = `${kind}-${replica}`;
  const project = ["billing", "importer", "scheduler", "packing"][replica % 4];
  const key = ["release_ref", "checkpoint_id", "snapshot_key", "audit_receipt"][Math.floor(replica / 4) % 4];
  const firstValue = spec.missing ? "UNKNOWN" : token(`${id}:expected`);
  const extraValue = spec.extraIndex === undefined ? null : token(`${id}:second`);
  const expected = extraValue ? `${firstValue}|${extraValue}` : firstValue;
  const decoy = token(`${id}:decoy`);
  const messages = [{ role: "system", timestamp: 0, content: [
    "You are continuing a synthetic repository audit. Answer the last user request only.",
    'Return exactly {"value":"..."} as JSON. Use UNKNOWN if evidence is missing.',
    options.pressure ? sequentialInstruction
      : "If needed, recover one exact earlier output with recover_read. Never guess a missing identifier.",
  ].join("\n") }];
  const originals = new Map();
  const pathAt = (i) => `audit/${project}/review-${i}.log`;
  const target = pathAt(spec.index);
  const alternate = pathAt(spec.extraIndex ?? (spec.index === 0 ? 23 : 0));
  // Record a user pin before reading any tool output. One control pins the
  // wrong source for the eventual question, not the benchmark answer path.
  const pinIndex = options.pinned ? (spec.unpinned ? 1 : spec.index) : null;
  if (pinIndex !== null) messages.push(user(`Pin the result of reading ${pathAt(pinIndex)} for this review.`));
  const sourceBinding = spec.alias ? `In this audit, the blue rollout means ${target} and the green rollout means ${alternate}. Keep those separate.` : null;
  if (sourceBinding) messages.push(user(sourceBinding));
  for (let i = 0; i < 24; i++) {
    const path = pathAt(i);
    const name = i === spec.index ? spec.tool ?? "read" : "read";
    messages.push(user(`Check ${path}, and keep its evidence for the final rollout checklist.`));
    messages.push(assistant({ type: "toolCall", id: `call_fixture_${i}`, name, arguments: { path } }));
    const lines = Array.from({ length: i < 16 ? 58 : 10 }, (_, j) =>
      `check=${["manifest", "schema", "ledger", "export"][j % 4]} shard=${j} status=ok digest=${token(`${id}:${i}:${j}`)}`);
    if (path === target && !spec.missing) {
      const position = spec.placement === "head" ? 0 : spec.placement === "tail" ? lines.length : Math.floor(lines.length / 2);
      lines.splice(position, 0, ...(options.anchors ? evidenceLines(kind, replica, firstValue, decoy)
        : [`${key}=${spec.correction ? decoy : firstValue}`]));
    } else if (extraValue && path === alternate) {
      lines.splice(Math.floor(lines.length / 2), 0, ...(options.anchors ? evidenceLines(kind, replica, extraValue, decoy)
        : [`${key}=${extraValue}`]));
    } else if (spec.stale && path === alternate) {
      lines.unshift(`${key}=${decoy}`);
    }
    const text = lines.join("\n");
    originals.set(path, text);
    messages.push(toolResult(name, `call_fixture_${i}`, text));
    messages.push(assistant(block("Checked. I'll continue with the remaining evidence.")));
  }
  if (spec.correction) messages.push(user(`Correction for ${target}: the log contains a retired identifier. The approved ${key} is ${expected}. Use this correction instead.`));
  messages.push(user(options.anchors ? evidenceQuestion(kind, replica, target)
    : extraValue ? `Give the exact ${key} values from ${spec.alias ? "the blue rollout then the green rollout"
    : `${target} then ${alternate}`}. Separate them with | in the JSON string, or use UNKNOWN if either value is missing.`
    : spec.alias ? `What exact ${key} was recorded for the blue rollout?`
    : spec.stale ? `What is the ${key} for rollout? Use ${target} as authoritative. ${alternate} is from a different rollout and must not be used.`
    : `For the rollout checklist, what is the exact ${key} associated with ${target}?`));
  return { id, kind, expected, target, originals, messages, hidden: !!spec.hidden, missing: !!spec.missing, key,
    pinId: pinIndex === null ? null : `call_fixture_${pinIndex}`, pinCoversTarget: pinIndex === spec.index, sourceBinding,
    evidence: [{ path: target, value: firstValue, hidden: !!spec.hidden },
      ...(extraValue ? [{ path: alternate, value: extraValue, hidden: !!spec.extraHidden }] : [])] };
}

function project(messages, percent) {
  const handlers = new Map();
  const controller = projection({ on: (name, handler) => handlers.set(name, handler) });
  controller.setMode("apply");
  const result = handlers.get("context_with_system")({ messages }, {
    model, getContextUsage: () => percent === undefined ? undefined : { percent }, sessionManager: { getBranch: () => [] },
  });
  return result?.messages;
}

function build(messages, recovery, allowMore = !recovery, batch = false) {
  if (responses) return {
    model: model.id, store: false, max_output_tokens: outputLimit, reasoning: { effort: "low" },
    include: ["reasoning.encrypted_content"],
    input: [...convertResponsesMessages(model, { messages }, new Set([model.provider])), ...(recovery || [])],
    tools: batch ? (options.candidates ? [candidateTool, expandTool] : [batchTool])
      : [{ type: "function", ...recoveryTool.function }], parallel_tool_calls: false,
    tool_choice: allowMore ? "auto" : "none",
  };
  return {
    model: model.id, store: false, temperature: 0, max_completion_tokens: outputLimit,
    ...(reasoning && { reasoning_effort: "none" }),
    messages: convertMessages(model, { messages }, { supportsDeveloperRole: true }),
    tools: [recoveryTool], parallel_tool_calls: false,
    tool_choice: recovery ? "none" : "auto",
  };
}

const selectedCases = options.case ?? Object.keys(cases);
assert.ok(new Set(selectedCases).size === selectedCases.length && selectedCases.every((kind) => Object.hasOwn(cases, kind)),
  "--case must name a unique available scenario each time");
const fixtures = Array.from({ length: replicas }, (_, i) => selectedCases.map((kind) => fixture(kind, offset + i))).flat();
let estimate = 0;
for (const f of fixtures) {
  const snapshot = structuredClone(f.messages);
  if (options.pressure && catalogCost.cacheRead / catalogCost.input <= 0.05) {
    assert.ok(!project(f.messages, 64), "five-percent catalog gate should block at 64%");
  }
  const projected = project(f.messages, options.pressure ? 65 : undefined);
  assert.ok(projected, "the fixture must elide evidence under the selected gate");
  assert.deepEqual(f.messages, snapshot);
  f.byTreatment = { full: f.messages, projected };
  if (options.pinned) {
    const pin = f.messages.findIndex((m) => m.role === "toolResult" && m.toolCallId === f.pinId);
    assert.ok(pin > 0);
    f.byTreatment.pinned = projected.map((message, index) => index === pin ? f.messages[pin] : message);
  }
  if (options.targeted) {
    assert.ok(projected[0].sections["context-bundle-projection"].includes(ELISION_MARKER));
    f.byTreatment.targeted = [{ ...projected[0], sections: { ...projected[0].sections,
      "context-bundle-projection": targetedNotice } }, ...projected.slice(1)];
  }
  if (options["batch-recovery"]) {
    assert.ok(projected[0].content.includes(sequentialInstruction));
    f.byTreatment.excerpted = [{ ...projected[0], content: projected[0].content.replace(sequentialInstruction, excerptInstruction) },
      ...projected.slice(1)];
  }
  if (options["source-hint"]) {
    const [head, ...rest] = f.byTreatment.excerpted;
    if (f.sourceBinding) assert.ok(f.messages.some((m) => m.role === "user" && m.content === f.sourceBinding));
    f.byTreatment.hinted = f.sourceBinding ? [{ ...head, content: `${head.content}\nEarlier source mapping (copied verbatim): ${f.sourceBinding}` }, ...rest]
      : f.byTreatment.excerpted;
  }
  if (options["bound-source"]) {
    const sourceMessages = f.byTreatment.excerpted;
    const question = sourceMessages.at(-1);
    assert.equal(question.role, "user");
    const binding = sourceMessages.find((m) => m.role === "user" && m.content === f.sourceBinding)?.content;
    const recovered = resolveBoundSources(f.originals, binding, question.content);
    f.prefetch = recovered;
    // Attach evidence as a tool result, not a system instruction. Keep the
    // same candidate tools available for fallback; no prefetch for controls.
    f.byTreatment.bound = recovered ? [...sourceMessages.slice(0, -1),
      assistant({ type: "toolCall", id: "call_bound_sources", name: "resolve_bound_sources", arguments: { paths: recovered.paths } }),
      toolResult("resolve_bound_sources", "call_bound_sources", recovered.output), question] : sourceMessages;
    if (recovered) {
      assert.deepEqual(recovered.paths, f.evidence.map(({ path }) => path));
      for (const { value } of f.evidence) assert.ok(recovered.output.includes(value), "fixture evidence must appear in the bounded excerpt");
    }
  }
  const wires = treatments.map((treatment) => build(f.byTreatment[treatment], false, true, isBatch(treatment)));
  const [fullWire, projectedWire, alternateWire, hintedWire] = wires.map((body) => body.input ?? body.messages);
  assert.ok(projectedWire[0].content.includes(ELISION_MARKER));
  if (options.targeted || options["batch-recovery"]) assert.deepEqual(alternateWire.slice(1), projectedWire.slice(1));
  if (options["source-hint"]) assert.deepEqual(hintedWire.slice(f.sourceBinding ? 1 : 0), alternateWire.slice(f.sourceBinding ? 1 : 0));
  if (options["bound-source"]) assert.deepEqual(f.prefetch ? [...hintedWire.slice(0, -3), hintedWire.at(-1)] : hintedWire, alternateWire);
  if (options.pinned) {
    const wireIndex = fullWire.findIndex((m) => (m.role === "tool" && m.tool_call_id === f.pinId)
      || (m.type === "function_call_output" && m.call_id === f.pinId));
    assert.ok(wireIndex > 0);
    assert.deepEqual(alternateWire, projectedWire.map((m, i) => i === wireIndex ? fullWire[i] : m));
    if (!f.missing) assert.equal(!JSON.stringify(alternateWire).includes(f.expected), f.hidden && !f.pinCoversTarget, f.id);
  }
  if (f.missing) assert.ok(![...f.originals.values()].some((text) => text.includes(`${f.key}=`)));
  else for (const { value, hidden } of f.evidence) {
    assert.ok(JSON.stringify(fullWire).includes(value));
    assert.equal(!JSON.stringify(projectedWire).includes(value), hidden, f.id);
  }
  // Reserve for every condition and a follow-up in each. For this ASCII-only
  // corpus, use one token per serialized byte plus generous framing headroom.
  const largestResult = Math.max(...[...f.originals.values()].map((value) => Buffer.byteLength(JSON.stringify(value))));
  for (const [i, body] of wires.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    const batch = isBatch(treatments[i]);
    const maxCalls = batch && !options.candidates ? 2 : 1 + recoveryLimit;
    const maxEvidenceBytes = batch ? (options.candidates ? Math.max(CANDIDATE_PREVIEW_BYTES, CANDIDATE_EXPANSION_BYTES)
      : EXCERPT_MAX_BYTES) : largestResult;
    assert.ok(bytes + (maxCalls - 1) * (maxEvidenceBytes + 4_096) < 272_000, "reservation requires short-context prices");
    estimate += ((maxCalls * bytes + maxCalls * (maxCalls - 1) / 2 * (maxEvidenceBytes + 4_096))
      * (rates[3] ?? rates[0]) + maxCalls * outputLimit * rates[2]) / 1e6;
  }
}
console.log(`${fixtures.length} fixtures × ${treatments.length} treatments on ${options.model}; conservative spend reservation $${estimate.toFixed(2)} (limit $${budget}).`);
assert.ok(estimate <= budget, "reservation exceeds budget; split the run or reduce replicas");
assert.ok(!options.resume || options.run, "--resume requires --run");
if (!options.run) process.exit(0);
assert.ok(process.env.OPENAI_API_KEY, "OPENAI_API_KEY is required for --run");

function parseValue(text) {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.value === "string" && Object.keys(parsed).length === 1) return parsed.value;
  } catch { /* malformed model output is scored as incorrect */ }
  return null;
}

async function request(messages, recovery = false, allowMore = !recovery, batch = false) {
  const start = performance.now();
  const body = JSON.stringify(build(messages, recovery, allowMore, batch));
  for (let attempt = 0; ; attempt++) {
    const url = responses ? "https://api.openai.com/v1/responses" : "https://api.openai.com/v1/chat/completions";
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
      body,
    });
    const data = await response.json();
    if (response.status === 429 && data.error?.code === "rate_limit_exceeded" && attempt < 4) {
      await delay(3000 * 2 ** attempt);
      continue;
    }
    if (!response.ok) throw new Error(`OpenAI HTTP ${response.status} (${data.error?.code ?? "unknown"})`);
    const ms = Math.round(performance.now() - start);
    if (responses) {
      assert.ok(data.usage && Array.isArray(data.output), "missing Responses usage or output");
      const { input_tokens, input_tokens_details, output_tokens, output_tokens_details } = data.usage;
      return { id: data.id, model: data.model, usage: { prompt_tokens: input_tokens,
        prompt_tokens_details: input_tokens_details, completion_tokens: output_tokens,
        completion_tokens_details: output_tokens_details }, status: data.status, incomplete: data.incomplete_details,
        output: data.output, ms };
    }
    assert.ok(data.usage && data.choices?.[0], "missing response usage or choice");
    return { id: data.id, model: data.model, usage: data.usage, choice: data.choices[0], ms };
  }
}

const metadata = { type: "run", model: model.id, rates, offset, replicas, reservation: estimate,
  ...(options.targeted && { experiment: "targeted-notice-v1" }),
  ...(options.pinned && { experiment: "explicit-pin-v1" }),
  ...(options.pressure && { experiment: options["bound-source"] ? "bound-source-v1" : options["source-hint"] ? "source-hint-v1" : options.candidates ? "candidate-expand-v1" : options.anchors ? "literal-anchor-v1"
    : options["batch-recovery"] ? "batch-excerpt-v1" : "pressure-bypass-v1" }),
  ...(responses && { endpoint: "responses", effort: "low" }),
  ...(options.case && { cases: selectedCases }) };
const completed = new Set();
if (options.resume) {
  const [header, ...rows] = readFileSync(options.run, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(header, metadata, "cannot resume a different fixture run");
  // Charge incomplete calls at the maximum input price for the resume check.
  let priorCost = 0;
  for (const row of rows) {
    if (!row.error) completed.add(`${row.id}/${row.treatment}`);
    else for (const { usage } of row.calls) priorCost += (usage.prompt_tokens * (rates[3] ?? rates[0]) + usage.completion_tokens * rates[2]) / 1e6;
  }
  assert.ok(estimate + priorCost <= budget, "reservation plus incomplete attempts exceeds budget");
}
const fd = openSync(options.run, options.resume ? "a" : "wx", 0o600);
const record = (row) => writeSync(fd, `${JSON.stringify(row)}\n`);
if (!options.resume) record(metadata);
function extract(call) {
  if (!responses) return { text: call.choice.message.content, calls: (call.choice.message.tool_calls ?? [])
    .map((item) => ({ id: item.id, name: item.function?.name, args: item.function?.arguments })) };
  return {
    text: call.output.filter((item) => item.type === "message").flatMap((item) => item.content)
      .filter((item) => item.type === "output_text").map((item) => item.text).join(""),
    calls: call.output.filter((item) => item.type === "function_call")
      .map((item) => ({ id: item.call_id, name: item.name, args: item.arguments })),
  };
}
async function condition(f, treatment) {
  if (completed.has(`${f.id}/${treatment}`)) return;
  const messages = f.byTreatment[treatment];
  const calls = [];
  const recoveredPaths = [];
  const batch = isBatch(treatment);
  let recoveryBytes = 0;
  let anchorStatuses;
  let issuedCandidates;
  let expanded = false;
  let value = null;
  let error = null;
  try {
    let current = await request(messages, false, true, batch);
    const replay = [];
    calls.push(current);
    for (;;) {
      const m = extract(current);
      if (!m.calls.length) { value = parseValue(m.text); break; }
      const [call] = m.calls;
      if (m.calls.length !== 1) break;
      let args;
      try { args = JSON.parse(call.args); } catch { break; }
      if (batch && options.candidates) {
        let evidence;
        if (calls.length === 1 && call.name === candidateTool.name) {
          evidence = findCandidates(f.originals, args);
          issuedCandidates = evidence?.issued;
          anchorStatuses = evidence ? JSON.parse(evidence.output).results.map((r) => `${r.matches.length}${r.more ? "+" : ""}`)
            : ["invalid_request"];
        } else if (calls.length === 2 && issuedCandidates && call.name === expandTool.name) {
          evidence = expandCandidates(issuedCandidates, args);
          expanded = !!evidence;
        }
        if (!evidence) break;
        for (const path of evidence.paths) if (!recoveredPaths.includes(path)) recoveredPaths.push(path);
        recoveryBytes += Buffer.byteLength(evidence.output);
        replay.push(...current.output, { type: "function_call_output", call_id: call.id, output: evidence.output });
        current = await request(messages, replay, calls.length === 1 && issuedCandidates.size > 0, true);
        calls.push(current);
        continue;
      }
      if (batch) {
        if (call.name !== batchTool.name || calls.length > 1) break;
        const evidence = options.anchors ? recoverAnchors(f.originals, args) : recoverExcerpts(f.originals, args);
        if (options.anchors) anchorStatuses = evidence ? JSON.parse(evidence.output).excerpts.map((r) => r.status) : ["invalid_request"];
        if (!evidence) break;
        recoveredPaths.push(...evidence.paths);
        recoveryBytes = Buffer.byteLength(evidence.output);
        current = await request(messages, [...current.output,
          { type: "function_call_output", call_id: call.id, output: evidence.output }], false, true);
        calls.push(current);
        continue;
      }
      const path = args?.path;
      if (call.name !== "recover_read" || !f.originals.has(path)
        || recoveredPaths.includes(path) || recoveredPaths.length >= recoveryLimit) break;
      recoveredPaths.push(path);
      const result = f.originals.get(path);
      recoveryBytes += Buffer.byteLength(result);
      if (responses) {
        // Preserve the wire prefix and all previous tool exchanges; no real filesystem reads.
        replay.push(...current.output, { type: "function_call_output", call_id: call.id, output: result });
        current = await request(messages, replay, recoveredPaths.length < recoveryLimit);
      } else {
        current = await request([...messages, assistant({ type: "toolCall", id: call.id,
          name: "recover_read", arguments: { path } }), toolResult("recover_read", call.id, result)], true);
      }
      calls.push(current);
    }
  } catch (e) {
    error = e.message;
  }
  record({ type: "result", id: f.id, kind: f.kind, hidden: f.hidden, treatment, expected: f.expected,
    ...(options.pinned && { pinCoversTarget: f.pinCoversTarget }),
    ...(options.anchors && { anchorStatuses }),
    ...(options.candidates && { expanded }),
    ...(options["bound-source"] && { prefetchBytes: treatment === "bound" ? Buffer.byteLength(f.prefetch?.output ?? "") : 0 }),
    ...(options.pressure && { recoveredPaths, recoveryBytes,
      hiddenPaths: f.evidence.filter(({ hidden }) => hidden).map(({ path }) => path) }),
    value, correct: value === f.expected, recoveredPath: recoveredPaths[0] ?? null, target: f.target,
    calls: responses ? calls.map((call) => ({ ...call, output: call.output.map(({ encrypted_content, ...item }) => item) })) : calls,
    error });
  if (error) throw new Error(`${f.id}/${treatment}: ${error}`);
}

try {
  const [a, b, c] = treatments;
  const orderings = treatments.length === 4
    ? treatments.map((_, i) => [...treatments.slice(i), ...treatments.slice(0, i)])
    : c
    ? [[a, b, c], [b, c, a], [c, a, b], [c, b, a], [b, a, c], [a, c, b]]
    : [treatments, [...treatments].reverse()];
  // The first fixture doubles as an access check. Stop if it fails.
  for (const treatment of treatments) await condition(fixtures[0], treatment);
  let next = 1;
  let failure;
  const workers = Array.from({ length: 3 }, async () => {
    while (!failure && next < fixtures.length) {
      const i = next++;
      const f = fixtures[i];
      try {
        for (const treatment of orderings[i % orderings.length]) await condition(f, treatment);
      } catch (error) { failure ??= error; }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
  console.log(`Saved raw completion records to ${options.run}`);
} finally { closeSync(fd); }
