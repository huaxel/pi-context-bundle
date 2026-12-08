import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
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
