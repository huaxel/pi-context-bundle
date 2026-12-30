import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
const ai = import.meta.resolve("@earendil-works/pi-ai");
const { convertResponsesMessages } = await import(new URL("./api/openai-responses-shared.js", ai));
const { convertMessages: convertCompletionsMessages } = await import(new URL("./api/openai-completions.js", ai));
const { encodeThinkingSignature } = await import(new URL("./api/openai-completions-reasoning.js", ai));
const path = fileURLToPath(new URL("../index.ts", import.meta.url));

// These tests exercise the optional request-projection extension.
process.env.PI_CONTEXT_PROJECTION = "1";

async function fixture({ outputChars = 8000 } = {}) {
  const { extensions: [bundle], errors, runtime } = await loadExtensions([path], process.cwd());
  assert.deepEqual(errors, []);
  const sm = SessionManager.inMemory(process.cwd());
  runtime.getSettings = () => ({ transparentCompact: { capMode: "off" } });
  const previews = [];
  const notices = [];
  const ctx = {
    mode: "tui", model: { api: "openai-completions", contextWindow: 16_000,
      cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } }, sessionManager: sm,
    getContextUsage: () => ({ tokens: 12_000, contextWindow: 16_000, percent: 75 }),
    ui: { notify(message) { notices.push(message); }, setStatus() {}, async editor(_title, draft) { previews.push(draft); } },
  };
  const head = { role: "system", content: "Keep the prompt", sections: { original: "Keep this section" }, timestamp: 0 };
  const patch = { role: "system", content: "Keep the patch", toolsAdded: [{ name: "read", description: "Read", parameters: {} }], timestamp: 1 };
  const oldOutput = `Old output ${"x".repeat(outputChars)}`;
  for (let i = 0; i < 32; i++) {
    const append = (message) => sm.appendMessage({ ...message, timestamp: 0 });
    append({ role: "user", content: `user ${i}` });
    append({ role: "assistant", content: [{ type: "text", text: `assistant ${i}` },
      { type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `fixture${i}` } }] });
    append({ role: "toolResult", toolName: "read", toolCallId: `c${i}`, content: [{ type: "text", text: oldOutput }], isError: false });
  }
  const conversation = sm.buildSessionProjection().messages;
  const input = [head, ...conversation.slice(0, 3), patch, ...conversation.slice(3)];
  const emit = async (type, data) => {
    for (const handler of bundle.handlers.get(type) ?? []) await handler({ ...data, type }, ctx);
  };
  const request = async (messages = input) => {
    let output = messages;
    for (const handler of bundle.handlers.get("context_with_system")) {
      output = (await handler({ type: "context_with_system", messages: output }, ctx))?.messages ?? output;
    }
    return output;
  };
  const context = (args = "") => bundle.commands.get("context").handler(args, ctx);
  const callTool = async (name, args) => {
    const definition = bundle.tools.get(name)?.definition;
    assert.ok(definition, `missing tool ${name}`);
    const result = await definition.execute("tool-call", args, undefined, undefined, ctx);
    return result.content.map((part) => part.text).join("\n");
  };
  await emit("session_start", { reason: "startup" });
  return { ctx, sm, previews, notices, input, patch, request, context, emit, oldOutput, callTool };
}

test("one inspector reports, applies, and turns projection off without editing history", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  const original = structuredClone(f.input);
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /report only[\s\S]+could omit/);

  await f.context("projection apply");
  const output = await f.request();
  assert.notEqual(output, f.input);
  assert.equal(output.length, f.input.length);
  assert.match(getCurrentSystemPrompt(output), /Keep the prompt[\s\S]+Keep the patch[\s\S]+Keep this section[\s\S]+context projection/);
  assert.deepEqual(getCurrentTools(output), getCurrentTools(f.input));
  assert.equal(output[4], f.patch);
  assert.match(output[3].content[0].text, /context projection/);
  assert.equal(output.at(-1).content[0].text, f.oldOutput);
  assert.deepEqual(f.input, original);
  assert.deepEqual(f.sm.getEntries(), saved);
  await f.context();
  assert.match(f.previews.at(-1), /apply[\s\S]+removed/);

  await f.context("projection off");
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /Request projection: off/);
  await f.emit("session_start", { reason: "resume" });
  assert.equal(await f.request(), f.input);
});

test("Responses projection preserves signed reasoning and emits exactly one result per replayed call", async () => {
  const f = await fixture();
  const model = { api: "openai-responses", provider: "openai", id: "responses-fixture",
    input: ["text"], reasoning: true, contextWindow: 16_000,
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } };
  f.ctx.model = model;
  const input = structuredClone(f.input);
  const saved = structuredClone(f.sm.getEntries());
  const reasoning = { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "x".repeat(4_000) };
  const [assistant, result] = input.slice(2, 4);
  const id = "call_fixture|fc_fixture";
  Object.assign(assistant, { provider: model.provider, api: model.api, model: model.id, stopReason: "toolUse" });
  assistant.content.unshift({ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) });
  assistant.content.find((block) => block.type === "toolCall").id = id;
  result.toolCallId = id;

  const serialize = (messages) => convertResponsesMessages(model, { messages }, new Set([model.provider]));
  const matchingResults = (wire) => wire.filter((item) => item.type === "function_call_output" && item.call_id === "call_fixture");
  const before = serialize(await f.request(input));
  assert.equal(matchingResults(before).length, 1);
  assert.equal(matchingResults(before)[0].output, f.oldOutput);

  await f.context("projection apply");
  const after = serialize(await f.request(input));
  const results = matchingResults(after);
  assert.equal(results.length, 1, "projection must not introduce a synthetic second tool result");
  assert.match(results[0].output, /context projection/);
  assert.deepEqual(after.find((item) => item.id === reasoning.id), reasoning);
  assert.equal(after.find((item) => item.type === "function_call" && item.call_id === "call_fixture").id, "fc_fixture");
  assert.deepEqual(f.sm.getEntries(), saved);
});

test("Chat Completions projection keeps reasoning required for tool replay", async () => {
  const f = await fixture();
  const model = { api: "openai-completions", provider: "deepseek", id: "deepseek-flash",
    input: ["text"], reasoning: true, contextWindow: 16_000,
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } };
  f.ctx.model = model;
  const input = structuredClone(f.input);
  const assistant = input[2];
  const reasoning = "synthetic reasoning ".repeat(150);
  Object.assign(assistant, { provider: model.provider, api: model.api, model: model.id, stopReason: "toolUse" });
  assistant.content.unshift({ type: "thinking", thinking: reasoning,
    thinkingSignature: encodeThinkingSignature({ kind: "field", field: "reasoning_content" }) });

  await f.context("projection apply");
  const projected = await f.request(input);
  assert.match(projected[3].content[0].text, /context projection/, "old tool results are still shortened");
  const wire = convertCompletionsMessages(model, { messages: projected }, { requiresReasoningContentOnAssistantMessages: true });
  const replayed = wire.find((message) => message.tool_calls?.some((call) => call.id === "c0"));
  assert.ok(replayed);
  assert.ok(replayed.reasoning_content === reasoning, "the paired replay field must not be blank or shortened");
});

test("unsupported providers and explicit checkpoint fidelity cannot be projected", async () => {
  const f = await fixture();
  await f.context("projection apply");
  f.ctx.model.api = "anthropic-messages";
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /skipped \(no supported request format\)/);

  f.ctx.model.api = "openai-completions";
  f.sm.appendCompaction("checkpoint", f.sm.getLeafId(), 12_000, { fidelity: { a: "full" } });
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /skipped \(checkpoint has explicit retention choices/);
});

test("only the active checkpoint's effective fidelity blocks projection", async () => {
  const f = await fixture();
  await f.context("projection apply");
  const checkpoint = f.sm.appendCompaction("checkpoint", f.sm.getLeafId(), 12_000, { fidelity: { a: "full" } });
  f.sm.appendCustomEntry("transparent-compact:filter-revision", { compactionId: "unrelated" });
  assert.equal(await f.request(), f.input);
  f.sm.appendCustomEntry("transparent-compact:filter-revision", { compactionId: checkpoint });
  assert.notEqual(await f.request(), f.input, "clearing fidelity re-enables request projection");
});

test("a resumed request carries the notice on its later prompt patch without moving it", async () => {
  const f = await fixture();
  await f.context("projection apply");
  const input = f.input.slice(1);
  const output = await f.request(input);
  assert.equal(output.length, input.length);
  assert.equal(output[0], input[0], "conversation before the patch stays in place");
  assert.equal(output[3].role, "system");
  assert.equal(output[3].content, f.patch.content);
  assert.deepEqual(output[3].toolsAdded, f.patch.toolsAdded);
  assert.match(getCurrentSystemPrompt(output), /context projection/);
  assert.deepEqual(getCurrentTools(output), getCurrentTools(input));
  assert.equal(f.patch.sections, undefined, "the original patch is not mutated");
});

test("a request without any system prompt is reported, not projected", async () => {
  const f = await fixture();
  await f.context("projection apply");
  const input = f.input.filter((message) => message.role !== "system");
  assert.equal(await f.request(input), input);
  await f.context();
  assert.match(f.previews.at(-1), /skipped \(no system prompt to carry the required projection notice\)/);
});

test("refetch backoff reacts only to calls first seen after their target was elided", async () => {
  const f = await fixture();
  const input = structuredClone(f.input);
  const repeated = input.at(-2).content.find((block) => block.type === "toolCall");
  repeated.arguments.path = "fixture0";
  await f.context("projection apply");
  const first = await f.request(input);
  assert.match(first[3].content[0].text, /context projection/);
  const second = await f.request(input);
  assert.ok(JSON.stringify(second) === JSON.stringify(first), "a repeated call already in the first request is not a refetch");

  const refetch = structuredClone(input.at(-2));
  refetch.content.find((block) => block.type === "toolCall").id = "call_new_read";
  const result = { ...input.at(-1), toolCallId: "call_new_read" };
  const third = await f.request([...input, refetch, result]);
  assert.equal(third[3].content[0].text, f.oldOutput, "a genuinely new read protects its target");
  const unrelated = third.find((message) => message.role === "toolResult" && message.toolCallId === "c1");
  assert.match(unrelated.content[0].text, /context projection/, "projection still elides unrelated reads");
  await f.context();
  assert.match(f.previews.at(-1), /Session: [\s\S]*1 refetched/, "a re-fetch is counted once per target");
});

test("the request gate follows active model pricing without a pressure override", async () => {
  const f = await fixture();
  let percent = 40;
  f.ctx.getContextUsage = () => ({ tokens: 160 * percent, contextWindow: 16_000, percent });
  f.ctx.model.cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /below the cache-cost threshold/);
  assert.match(f.previews.at(-1), /Session: 1 gated/, "a gate skip is counted");

  await f.context("projection apply");
  assert.equal(await f.request(), f.input);
  percent = 80;
  assert.equal(await f.request(), f.input, "window pressure does not bypass the price gate");

  percent = 40;
  f.ctx.model.cost = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
  await f.emit("model_select", { model: f.ctx.model });
  assert.notEqual(await f.request(), f.input, "the same history is economical at the newly selected rates");
});

test("the gate stays closed when observed responses show no prompt caching", async () => {
  const f = await fixture();
  f.ctx.model.cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  f.ctx.getContextUsage = () => ({ tokens: 4_000, contextWindow: 16_000, percent: 25 });
  await f.context("projection apply");
  assert.equal(await f.request(), f.input, "catalog prices gate before any evidence");
  const uncached = { role: "assistant", content: [],
    usage: { input: 9_000, cacheRead: 0, cacheWrite: 0, output: 100, totalTokens: 9_100 } };
  await f.emit("message_end", { message: uncached });
  await f.emit("message_end", { message: uncached });
  await f.context();
  assert.doesNotMatch(f.previews.at(-1), /gate relaxed/);
  assert.equal(await f.request(), f.input, "uncached observations do not relax the catalog gate");

  const warm = await fixture();
  warm.ctx.model.cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  warm.ctx.getContextUsage = () => ({ tokens: 4_000, contextWindow: 16_000, percent: 25 });
  await warm.context("projection apply");
  await warm.request();
  const cached = { role: "assistant", content: [],
    usage: { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 } };
  await warm.emit("message_end", { message: cached });
  await warm.emit("message_end", { message: cached });
  assert.equal(await warm.request(), warm.input, "a warm cache keeps the catalog gate");
});

test("projection pins protect a target until unpinned or the session changes", async () => {
  const f = await fixture();
  const original = structuredClone(f.input);
  const saved = structuredClone(f.sm.getEntries());
  const resultFor = (output, id) => output.find((message) => message.role === "toolResult" && message.toolCallId === id);

  await f.context("projection pin fixture3");
  await f.context();
  assert.match(f.previews.at(-1), /Pinned targets: fixture3/);
  await f.context("projection apply");
  const pinned = await f.request();
  assert.equal(resultFor(pinned, "c3").content[0].text, f.oldOutput, "pinned result stays verbatim");
  assert.match(resultFor(pinned, "c0").content[0].text, /context projection/, "other old results still elide");

  await f.context("projection unpin fixture3");
  const unpinned = await f.request();
  assert.match(resultFor(unpinned, "c3").content[0].text, /context projection/, "unpinning stops the protection");

  await f.context("projection pin fixture3");
  await f.emit("session_start", { reason: "resume" });
  await f.context("projection apply");
  const resumed = await f.request();
  assert.match(resultFor(resumed, "c3").content[0].text, /context projection/, "session changes clear pins");
  assert.deepEqual(f.input, original);
  assert.deepEqual(f.sm.getEntries(), saved);
});

test("projection preview reports what apply would omit without changing the request", async () => {
  const f = await fixture();
  await f.context("projection preview");
  assert.match(f.notices.at(-1), /needs a measured request/);

  assert.equal(await f.request(), f.input);
  await f.context("projection preview");
  assert.match(f.notices.at(-1), /would omit ~[\d,]+ estimated tokens \([\d]+ tool arguments/);
  assert.match(f.notices.at(-1), /Largest: read fixture0 ~/);

  await f.context();
  assert.match(f.previews.at(-1), /Largest: read fixture0 ~/);

  await f.context("projection apply");
  assert.notEqual(await f.request(), f.input);
});

test("the inspector reports session counters and observed cache reads without writing anything", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  await f.context("projection apply");
  assert.notEqual(await f.request(), f.input);
  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 2_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 10_100 } } });

  await f.context();
  const inspector = f.previews.at(-1);
  assert.match(inspector, /Session: ~[\d,]+ estimated tokens trimmed/);
  assert.match(inspector, /cache read 80% of prompt tokens over 1 response/);
  assert.deepEqual(f.sm.getEntries(), saved, "counters never reach the session record");

  await f.emit("session_start", { reason: "resume" });
  await f.context();
  assert.doesNotMatch(f.previews.at(-1), /Session: /, "a new session starts the counters over");
});

test("apply mode keeps an already-applied prefix when tail growth fails the cache-cost gate", async () => {
  const f = await fixture();
  f.ctx.getContextUsage = () => ({ tokens: 4_000, contextWindow: 16_000, percent: 25 });
  await f.context("projection apply");
  const head = f.input[0];
  const base = [
    head,
    ...Array.from({ length: 24 }, (_, i) => ({
      role: "toolResult", toolName: "bash", toolCallId: `g${i}`,
      content: [{ type: "text", text: "b".repeat(2500) }], isError: false, timestamp: 0,
    })),
    ...Array.from({ length: 24 }, () => ({
      role: "user", content: [{ type: "text", text: "t".repeat(250) }], timestamp: 0,
    })),
  ];
  const first = await f.request(base);
  assert.notEqual(first, base);
  const grown = [...base, { role: "user", content: [{ type: "text", text: "z".repeat(40_000) }], timestamp: 0 }];
  const second = await f.request(grown);
  assert.notEqual(second, grown);
  assert.deepEqual(second.slice(1, 25), first.slice(1, 25));
});

// ── model-side recovery ───────────────────────────────────────────────────

test("an omitted result is restorable by label instead of re-running the tool", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  await f.context("projection apply");
  assert.notEqual(await f.request(), f.input);

  const state = await f.callTool("projection_state", {});
  assert.match(state, /Request projection: apply; retained history ~12,000 of 16,000 tokens \(75%\)/);
  assert.match(state, /Last request: omitted ~[\d,]+ estimated tokens/);
  assert.match(state, /restorable verbatim \(\d+\): #\d+ read fixture/);
  assert.match(state, /projection_unfold/);

  const restored = await f.callTool("projection_unfold", { target: "#1" });
  assert.match(restored, /\[projection unfold\] #1 read fixture0 ~[\d,]+/);
  assert.ok(restored.includes(f.oldOutput), "recovery returns the original, not the shortened stub");

  assert.deepEqual(f.sm.getEntries(), saved, "inspection and recovery never reach the session record");
});

test("state distinguishes measured-only, gated, and off sessions", async () => {
  const f = await fixture();
  await f.request();
  const measured = await f.callTool("projection_state", {});
  assert.match(measured, /would omit/);
  assert.match(measured, /would be restorable once projection applies/);
  assert.match(await f.callTool("projection_unfold", { target: "#1" }), /Nothing has been omitted/);

  await f.context("projection off");
  const off = await f.callTool("projection_state", {});
  assert.match(off, /Request projection: off/);
  assert.match(off, /Nothing is omitted from requests/);
  assert.doesNotMatch(off, /restorable/);
});

test("an ambiguous unfold lists candidates and a miss lists what is available", async () => {
  const f = await fixture();
  await f.context("projection apply");
  await f.request();

  const ambiguous = await f.callTool("projection_unfold", { target: "read fixture" });
  assert.match(ambiguous, /matches \d+ omitted results/);
  assert.match(ambiguous, /#\d+ read fixture/);
  assert.match(ambiguous, /Repeat the call with one label/);

  const byPath = await f.callTool("projection_unfold", { target: "  `read`  fixture2 " });
  assert.match(byPath, /\[projection unfold\] #3 read fixture2/);

  const miss = await f.callTool("projection_unfold", { target: "no such target" });
  assert.match(miss, /No omitted result matches "no such target"/);
  assert.match(miss, /Restorable: #\d+ read fixture/);
});

test("a large original unfolds in bounded pages", async () => {
  const f = await fixture({ outputChars: 60_000 });
  await f.context("projection apply");
  await f.request();

  const first = await f.callTool("projection_unfold", { target: "#1" });
  assert.match(first, /chars 0-24000 of \d+/);
  assert.ok(first.length < 26_000, "one call never returns an unbounded original");
  const second = await f.callTool("projection_unfold", { target: "#1", cursor: "24000" });
  assert.match(second, /\[projection unfold\] #1 read fixture0/);
  assert.match(second, /chars 24000-48000 of \d+/);
});

test("recovery state and originals are cleared with the session", async () => {
  const f = await fixture();
  await f.context("projection apply");
  await f.request();
  assert.match(await f.callTool("projection_state", {}), /restorable verbatim \(\d+\)/);

  await f.emit("session_start", { reason: "resume" });
  assert.match(await f.callTool("projection_unfold", { target: "#1" }), /Nothing has been omitted/);
});

// ── live gauge ────────────────────────────────────────────────────────────

test("the gauge appends the remaining window behind the cached prefix", async () => {
  const f = await fixture();
  await f.context("gauge on");
  const out = await f.request();
  assert.equal(out.length, f.input.length + 1);
  assert.deepEqual(out.slice(0, -1), f.input, "nothing before the gauge may change");
  const gauge = out.at(-1);
  assert.equal(gauge.role, "user");
  const text = gauge.content[0].text;
  assert.match(text, /^<context-gauge> 75% of the window in use \(Pi estimate/);
  assert.match(text, /Near the limit: restore or pin evidence/);
  assert.match(text, /<\/context-gauge>$/);
  assert.doesNotMatch(text, /Old results are shortened/, "the report-mode line must not claim omission");

  const model = { api: "openai-completions", provider: "test", id: "gauge-fixture", input: ["text"], contextWindow: 16_000 };
  const wire = convertCompletionsMessages(model, { messages: out }, { requiresReasoningContentOnAssistantMessages: true });
  assert.match(JSON.stringify(wire.at(-1)), /context-gauge/, "the gauge survives provider conversion");
  const responses = { api: "openai-responses", provider: "openai", id: "gauge-responses", input: ["text"], reasoning: true, contextWindow: 16_000 };
  const replay = convertResponsesMessages(responses, { messages: out }, new Set([responses.provider]));
  assert.match(JSON.stringify(replay.at(-1)), /context-gauge/, "and does not disturb Responses item pairing");
});

test("the gauge stays silent below half the window and reframes in between", async () => {
  const f = await fixture();
  await f.context("gauge on");
  f.ctx.getContextUsage = () => ({ tokens: 5_000, contextWindow: 16_000, percent: 31 });
  assert.equal(await f.request(), f.input, "no line while there is plenty of room");

  f.ctx.getContextUsage = () => ({ tokens: 9_600, contextWindow: 16_000, percent: 60 });
  const room = (await f.request()).at(-1).content[0].text;
  assert.match(room, /60% of the window in use/);
  assert.match(room, /Room remains: work at full depth/);

  f.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 16_000, percent: null });
  assert.equal(await f.request(), f.input, "unknown usage adds no line");
});

test("the gauge describes a projected request and works with projection off", async () => {
  const f = await fixture();
  await f.context("gauge on");
  await f.context("projection apply");
  const applied = await f.request();
  assert.match(applied.at(-1).content[0].text, /projection_unfold restores one verbatim/);

  await f.context("projection off");
  const off = await f.request();
  assert.equal(off.length, f.input.length + 1);
  assert.doesNotMatch(off.at(-1).content[0].text, /projection_unfold/);

  await f.emit("session_start", { reason: "resume" });
  assert.equal(await f.request(), f.input, "a new session turns the gauge off");
});

// ── model-driven fold ─────────────────────────────────────────────────────

test("a folded result becomes the model's own note and stays restorable", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  await f.request();
  const folded = await f.callTool("projection_fold", { target: "read fixture31", note: "counts ended at 31" });
  assert.match(folded, /Folded #\d+ read fixture31 to: "counts ended at 31"/);

  const out = await f.request();
  assert.equal(out.length, f.input.length);
  const target = out.at(-1);
  assert.equal(target.role, "toolResult", "the newest result is foldable even though projection keeps it verbatim");
  assert.match(target.content[0].text, /folded to note: "counts ended at 31"/);
  assert.ok(target.content[0].text.length < 400, "the whole result is replaced, not shortened");
  assert.deepEqual(f.sm.getEntries(), saved, "a fold never reaches the session record");

  const restored = await f.callTool("projection_unfold", { target: "#1" });
  assert.match(restored, /\[projection unfold\] #1 read fixture31/);
  assert.ok(restored.includes(f.oldOutput), "the original is intact");
  const after = await f.request();
  assert.doesNotMatch(after.at(-1).content[0].text, /folded to note/);
  assert.ok(after.at(-1).content[0].text.includes("Old output"), "unfolding removes the fold");
});

test("folds refuse pinned targets and bound their notes", async () => {
  const f = await fixture();
  await f.request();
  assert.match(await f.callTool("projection_fold", { target: "read fixture0", note: "   " }), /1 to 400 characters/);
  assert.match(await f.callTool("projection_fold", { target: "read fixture0", note: "x".repeat(401) }), /1 to 400 characters/);
  assert.match(await f.callTool("projection_fold", { target: "read nothing", note: "n" }), /No tool result matches/);
  assert.match(await f.callTool("projection_fold", { target: "read fixture", note: "n" }), /matches \d+ tool results/);

  await f.context("projection pin fixture31");
  assert.match(await f.callTool("projection_fold", { target: "read fixture31", note: "n" }), /is pinned by the user/);
  assert.doesNotMatch((await f.request()).at(-1).content[0].text, /folded to note/);
});

test("refolding replaces the note and a new session clears folds", async () => {
  const f = await fixture();
  await f.request();
  await f.callTool("projection_fold", { target: "read fixture30", note: "first note" });
  await f.callTool("projection_fold", { target: "#1", note: "second note" });

  const out = await f.request();
  const folded = out.find((message) => message.role === "toolResult" && message.toolCallId === "c30");
  assert.match(folded.content[0].text, /"second note"/);
  assert.doesNotMatch(folded.content[0].text, /first note/);
  assert.match(await f.callTool("projection_state", {}), /#1 read fixture30 .*\[folded\]/);

  await f.emit("session_start", { reason: "resume" });
  const fresh = await f.request();
  const rest = fresh.find((message) => message.role === "toolResult" && message.toolCallId === "c30");
  assert.ok(rest.content[0].text.includes("Old output"), "folds do not outlive the session");
});

test("a fold waits for a cold cache or explicit commit instead of rewriting a warm prefix", async () => {
  const f = await fixture();
  f.ctx.getContextUsage = () => ({ tokens: 6_400, contextWindow: 16_000, percent: 40 });
  await f.request();
  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 } } });

  await f.callTool("projection_fold", { target: "read fixture31", note: "counts ended at 31" });
  const warm = await f.request();
  assert.ok(warm.at(-1).content[0].text.includes("Old output"), "a warm cached prefix stays untouched");
  assert.match(await f.callTool("projection_state", {}), /\[fold pending\]/);

  await f.context("projection commit");
  assert.match(f.notices.at(-1), /Committed 1 pending fold/);
  const committed = await f.request();
  assert.match(committed.at(-1).content[0].text, /folded to note: "counts ended at 31"/);
  assert.match(await f.callTool("projection_state", {}), /\[folded\]/);
  assert.match((await f.request()).at(-1).content[0].text, /folded to note/, "a committed fold stays applied while warm");
});

test("a fold commits on the next cold-cache response and under window pressure", async () => {
  const f = await fixture();
  let percent = 40;
  f.ctx.getContextUsage = () => ({ tokens: 160 * percent, contextWindow: 16_000, percent });
  const warm = { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 };
  await f.request();
  await f.emit("message_end", { message: { role: "assistant", content: [], usage: warm } });

  await f.callTool("projection_fold", { target: "read fixture31", note: "cold commit" });
  assert.ok((await f.request()).at(-1).content[0].text.includes("Old output"));
  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 9_000, cacheRead: 0, cacheWrite: 0, output: 100, totalTokens: 9_100 } } });
  assert.match((await f.request()).at(-1).content[0].text, /folded to note: "cold commit"/);

  const g = await fixture();
  let gPercent = 40;
  g.ctx.getContextUsage = () => ({ tokens: 160 * gPercent, contextWindow: 16_000, percent: gPercent });
  await g.request();
  await g.emit("message_end", { message: { role: "assistant", content: [], usage: warm } });
  await g.callTool("projection_fold", { target: "read fixture31", note: "pressure commit" });
  assert.ok((await g.request()).at(-1).content[0].text.includes("Old output"));
  gPercent = 70;
  assert.match((await g.request()).at(-1).content[0].text, /folded to note: "pressure commit"/);
});

test("a refolded result keeps its active note until the update commits", async () => {
  const f = await fixture();
  f.ctx.getContextUsage = () => ({ tokens: 6_400, contextWindow: 16_000, percent: 40 });
  await f.request();
  await f.callTool("projection_fold", { target: "read fixture31", note: "first note" });
  assert.match((await f.request()).at(-1).content[0].text, /folded to note: "first note"/);

  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 } } });
  await f.callTool("projection_fold", { target: "read fixture31", note: "second note" });
  const warm = await f.request();
  assert.match(warm.at(-1).content[0].text, /folded to note: "first note"/, "the active note stays visible while the update is pending");
  assert.doesNotMatch(warm.at(-1).content[0].text, /"second note"|Old output/, "a warm prefix never reverts to the original or jumps ahead");
  assert.match(await f.callTool("projection_state", {}), /folded, update pending/);

  await f.context("projection commit");
  assert.match((await f.request()).at(-1).content[0].text, /folded to note: "second note"/);
});

test("a fold commits when projection advances the batch horizon anyway", async () => {
  const f = await fixture();
  f.ctx.getContextUsage = () => ({ tokens: 6_400, contextWindow: 16_000, percent: 40 });
  await f.context("projection apply");
  await f.request();
  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 } } });
  await f.callTool("projection_fold", { target: "read fixture31", note: "batch commit" });

  const grown = [...f.input, ...Array.from({ length: 24 }, (_, i) => ({
    role: "user", content: [{ type: "text", text: `extra ${i}` }], timestamp: 0,
  }))];
  const out = await f.request(grown);
  const folded = out.find((message) => message.role === "toolResult" && message.toolCallId === "c31");
  assert.match(folded.content[0].text, /folded to note: "batch commit"/);
});

// ── subtask scopes ────────────────────────────────────────────────────────

function scopeConversation(f, results = 3) {
  const readTurns = Array.from({ length: results }, (_, i) => ([
    { role: "assistant", content: [{ type: "toolCall", id: `scope-read-${i}`, name: "read", arguments: { path: `src/scope-${i}.ts` } }], timestamp: 0 },
    { role: "toolResult", toolCallId: `scope-read-${i}`, toolName: "read",
      content: [{ type: "text", text: `scope content ${i} ${"x".repeat(4000)}` }], isError: false, timestamp: 0 },
  ])).flat();
  return [
    f.input[0],
    { role: "user", content: [{ type: "text", text: "explore the fixture" }], timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "tool-call", name: "projection_scope", arguments: { action: "open", goal: "explore fixture" } }], timestamp: 0 },
    { role: "toolResult", toolCallId: "tool-call", toolName: "projection_scope",
      content: [{ type: "text", text: "Opened scope ..." }], isError: false, timestamp: 0 },
    ...readTurns,
    { role: "assistant", content: [{ type: "toolCall", id: "tool-call", name: "projection_scope", arguments: { action: "close", result: "found 3 entries" } }], timestamp: 0 },
  ];
}

test("a closed subtask scope collapses its tool results to notes and stays restorable", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  const span = scopeConversation(f);
  await f.request(span);
  assert.match(await f.callTool("projection_scope", { action: "open", goal: "explore fixture" }), /Opened scope "explore fixture"/);
  assert.match(await f.callTool("projection_state", {}), /Open scope: "explore fixture"/);

  const closed = await f.callTool("projection_scope", { action: "close", result: "found 3 entries" });
  assert.match(closed, /Closed scope "explore fixture": found 3 entries\. Collapsed 3 tool results to notes/);

  const out = await f.request(span);
  const first = out.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-0");
  assert.match(first.content[0].text, /folded to note: "scope "explore fixture": found 3 entries"/);
  assert.ok(first.content[0].text.length < 500, "the result is replaced by a one-line note");
  const second = out.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-1");
  assert.match(second.content[0].text, /folded to note: "scope "explore fixture" detail"/);
  assert.deepEqual(f.sm.getEntries(), saved, "scopes never edit the session record");

  const restored = await f.callTool("projection_unfold", { target: "read src/scope-1.ts" });
  assert.match(restored, /\[projection unfold\] #\d+ read src\/scope-1\.ts/);
  assert.ok(restored.includes("scope content 1 "), "the original is recovered verbatim");
  const after = await f.request(span);
  const secondAfter = after.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-1");
  assert.ok(secondAfter.content[0].text.includes("scope content 1 "), "unfolding one result removes its note");
  const firstAfter = after.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-0");
  assert.match(firstAfter.content[0].text, /folded to note/);
});

test("scopes respect pins and reject invalid or unmatched operations", async () => {
  const f = await fixture();
  assert.match(await f.callTool("projection_scope", { action: "close", result: "done" }), /No open scope to close/);
  assert.match(await f.callTool("projection_scope", { action: "open", goal: "  " }), /goal of 1 to 200 characters/);
  assert.match(await f.callTool("projection_scope", { action: "open", goal: "explore fixture" }), /Opened scope/);
  assert.match(await f.callTool("projection_scope", { action: "close", result: " " }), /result of 1 to 400 characters/);

  const span = scopeConversation(f);
  await f.request(span);
  await f.context("projection pin src/scope-0.ts");
  const closed = await f.callTool("projection_scope", { action: "close", result: "found 2 entries" });
  assert.match(closed, /Collapsed 2 tool results to notes/);
  assert.match(closed, /1 pinned result left verbatim/);
  const out = await f.request(span);
  const pinned = out.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-0");
  assert.ok(pinned.content[0].text.includes("scope content 0 "), "pinned result stays verbatim");
  const folded = out.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-2");
  assert.match(folded.content[0].text, /folded to note/);

  const g = await fixture();
  await g.callTool("projection_scope", { action: "open", goal: "gone" });
  await g.request();
  assert.match(await g.callTool("projection_scope", { action: "close", result: "done" }), /opening call is no longer in the conversation/);
});

// ── working notes ledger ──────────────────────────────────────────────────

test("working notes are injected at the tail only when non-empty and are session-scoped", async () => {
  const f = await fixture();
  const saved = structuredClone(f.sm.getEntries());
  assert.equal(await f.request(), f.input, "an empty ledger adds nothing");
  assert.match(await f.callTool("projection_note", { action: "list" }), /Working notes: none/);
  assert.match(await f.callTool("projection_note", { action: "add", kind: "nope", text: "x" }), /kind must be one of/);
  assert.match(await f.callTool("projection_note", { action: "add", kind: "decision", text: "  " }), /1 to 200 characters/);
  assert.match(await f.callTool("projection_note", { action: "add", kind: "dead_end", text: "Rerunning -x hid the flaky test." }), /Added note 1 \[dead_end\]/);
  assert.match(await f.callTool("projection_note", { action: "add", kind: "decision", text: "Keep projection report-only by default." }), /Added note 2 \[decision\]/);

  const out = await f.request();
  assert.equal(out.length, f.input.length + 1);
  assert.deepEqual(out.slice(0, -1), f.input, "the cached prefix is untouched");
  assert.equal(out.at(-1).content[0].text,
    "<working-notes>\n1. [dead_end] Rerunning -x hid the flaky test.\n2. [decision] Keep projection report-only by default.\n</working-notes>");
  assert.match(await f.callTool("projection_state", {}), /Working notes \(2\): 1\. \[dead_end\]/);
  assert.deepEqual(f.sm.getEntries(), saved, "the ledger never reaches the session record");

  assert.match(await f.callTool("projection_note", { action: "remove", index: 1 }), /Removed note 1 \[dead_end\]/);
  assert.match(await f.callTool("projection_note", { action: "list" }), /1\. \[decision\] Keep projection/);
  assert.match(await f.callTool("projection_note", { action: "remove", index: 9 }), /No working note at index 9/);

  await f.context("projection off");
  const off = await f.request();
  assert.equal(off.length, f.input.length + 1, "notes survive projection off");
  assert.match(off.at(-1).content[0].text, /<working-notes>/);

  await f.emit("session_start", { reason: "resume" });
  assert.equal(await f.request(), f.input, "a new session clears working notes");
});

test("working notes are capped and deduplicated", async () => {
  const f = await fixture();
  for (let i = 0; i < 10; i += 1) {
    assert.match(await f.callTool("projection_note", { action: "add", kind: "fact", text: `fact ${i}` }), /Added note/);
  }
  assert.match(await f.callTool("projection_note", { action: "add", kind: "fact", text: "fact 0" }), /Already noted/);
  assert.match(await f.callTool("projection_note", { action: "add", kind: "fact", text: "fact 10" }), /full \(10\)/);
});

test("folds and scopes refuse unsupported APIs, protected checkpoints, and off mode", async () => {
  const f = await fixture();
  await f.request();
  await f.callTool("projection_fold", { target: "read fixture31", note: "stays pending" });
  f.ctx.model.api = "anthropic-messages";
  assert.equal(await f.request(), f.input, "an unsupported API never rewrites an earlier result");
  assert.match(await f.callTool("projection_fold", { target: "read fixture31", note: "blocked" }), /Fold unavailable/);
  assert.match(await f.callTool("projection_scope", { action: "open", goal: "blocked" }), /Scope unavailable/);

  f.ctx.model.api = "openai-completions";
  await f.emit("session_start", { reason: "resume" });
  await f.request();
  f.sm.appendCompaction("checkpoint", f.sm.getLeafId(), 12_000, { fidelity: { a: "full" } });
  assert.match(await f.callTool("projection_fold", { target: "read fixture31", note: "blocked" }), /Fold unavailable/);
  assert.match(await f.callTool("projection_scope", { action: "open", goal: "blocked" }), /Scope unavailable/);

  const g = await fixture();
  await g.request();
  await g.callTool("projection_fold", { target: "read fixture31", note: "off pending" });
  await g.context("projection off");
  assert.equal(await g.request(), g.input, "off mode never applies a pending fold");
  assert.match(await g.callTool("projection_fold", { target: "read fixture31", note: "blocked" }), /Fold unavailable/);
});

test("a folded result survives recovery-archive eviction", async () => {
  const f = await fixture();
  const span = scopeConversation(f);
  const huge = span.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-0");
  huge.content = [{ type: "text", text: "scope content 0 " + "x".repeat(4_100_000) }];
  await f.request(span);
  await f.callTool("projection_scope", { action: "open", goal: "explore fixture" });
  assert.match(await f.callTool("projection_scope", { action: "close", result: "found 3 entries" }), /Collapsed 3 tool results/);
  const out = await f.request(span);
  const first = out.find((message) => message.role === "toolResult" && message.toolCallId === "scope-read-0");
  assert.match(first.content[0].text, /folded to note: "scope "explore fixture": found 3 entries"/);
  assert.ok(first.content[0].text.length < 500, "the oversized original cannot evict the active fold note");
});

test("a pending fold does not commit when the cache-cost gate blocks a batch advance", async () => {
  const f = await fixture();
  f.ctx.model.cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  f.ctx.getContextUsage = () => ({ tokens: 4_000, contextWindow: 16_000, percent: 25 });
  await f.context("projection apply");
  await f.request();
  await f.emit("message_end", { message: { role: "assistant", content: [],
    usage: { input: 1_000, cacheRead: 8_000, cacheWrite: 0, output: 100, totalTokens: 9_100 } } });
  await f.callTool("projection_fold", { target: "read fixture31", note: "must stay pending" });
  const grown = [...f.input,
    ...Array.from({ length: 24 }, (_, i) => ({ role: "user", content: [{ type: "text", text: `extra ${i}` }], timestamp: 0 })),
    { role: "user", content: [{ type: "text", text: "z".repeat(400_000) }], timestamp: 0 },
  ];
  const out = await f.request(grown);
  const folded = out.find((message) => message.role === "toolResult" && message.toolCallId === "c31");
  assert.ok(folded.content[0].text.includes("Old output"), "the gated request does not commit the fold");
  assert.match(await f.callTool("projection_state", {}), /\[fold pending\]/);
});

test("the inspector separates commands and reports gauge, fold, scope, and note state", async () => {
  const f = await fixture();
  await f.context("gauge on");
  await f.context();
  const inspector = f.previews.at(-1);
  assert.match(inspector, /\/context projection apply\|report\|off\|preview\|commit\|pin\|unpin/);
  assert.match(inspector, /\/context gauge on\|off/);
  assert.match(inspector, /Gauge: on\./);
  await f.request();
  await f.callTool("projection_note", { action: "add", kind: "fact", text: "note" });
  await f.callTool("projection_scope", { action: "open", goal: "explore" });
  await f.callTool("projection_fold", { target: "read fixture31", note: "pending" });
  await f.context();
  const next = f.previews.at(-1);
  assert.match(next, /Pending folds: 1/);
  assert.match(next, /Open scopes: "explore"/);
  assert.match(next, /Working notes: 1/);
});
