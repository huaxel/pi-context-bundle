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

async function fixture() {
  const { extensions: [bundle], errors, runtime } = await loadExtensions([path], process.cwd());
  assert.deepEqual(errors, []);
  const sm = SessionManager.inMemory(process.cwd());
  runtime.getSettings = () => ({ transparentCompact: { capMode: "off" } });
  const previews = [];
  const ctx = {
    mode: "tui", model: { api: "openai-completions", contextWindow: 16_000 }, sessionManager: sm,
    getContextUsage: () => ({ tokens: 12_000, contextWindow: 16_000, percent: 75 }),
    ui: { notify() {}, setStatus() {}, async editor(_title, draft) { previews.push(draft); } },
  };
  const head = { role: "system", content: "Keep the prompt", sections: { original: "Keep this section" }, timestamp: 0 };
  const patch = { role: "system", content: "Keep the patch", toolsAdded: [{ name: "read", description: "Read", parameters: {} }], timestamp: 1 };
  const oldOutput = `Old output ${"x".repeat(8000)}`;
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
  await emit("session_start", { reason: "startup" });
  return { ctx, sm, previews, input, patch, request, context, emit, oldOutput };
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
    input: ["text"], reasoning: true, contextWindow: 16_000 };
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
    input: ["text"], reasoning: true, contextWindow: 16_000 };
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
});

test("the request gate follows active model pricing without changing pressure or report semantics", async () => {
  const f = await fixture();
  let percent = 40;
  f.ctx.getContextUsage = () => ({ tokens: 160 * percent, contextWindow: 16_000, percent });
  f.ctx.model.cost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  assert.equal(await f.request(), f.input);
  await f.context();
  assert.match(f.previews.at(-1), /below the cache-cost threshold/);

  await f.context("projection apply");
  assert.equal(await f.request(), f.input);
  percent = 65;
  assert.notEqual(await f.request(), f.input, "window pressure still bypasses the price gate");

  percent = 40;
  f.ctx.model.cost = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 };
  await f.emit("model_select", { model: f.ctx.model });
  assert.notEqual(await f.request(), f.input, "the same history is economical at the newly selected rates");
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
