import assert from "node:assert/strict";
import test from "node:test";
import { activeBranchEntries, addUsage, normalizeMessage, normalizeTarget, probeQuestion, recoverableResults, resolveRecovery, selectProbes, sessionMessages, trimToBudget } from "./session-replay.mjs";
import { createArm, PAGING_MARKER } from "./session-replay-arms.mjs";
import { ELISION_MARKER } from "../projection-policy.ts";

const text = (value) => ({ type: "text", text: value });
const user = (value) => ({ role: "user", content: [text(value)], timestamp: 0 });
const assistant = (value) => ({ role: "assistant", content: [text(value)], timestamp: 0, api: "openai-responses",
  provider: "openai", model: "gpt-6.2-sol", stopReason: "stop" });
const toolResult = (value, id = "call_1") => ({ role: "toolResult", toolCallId: id, toolName: "bash",
  content: [text(value)], isError: false, timestamp: 0 });

test("active branch follows parent links and ignores abandoned entries", () => {
  const entries = [
    { type: "session" },
    { type: "message", id: "a", parentId: null, message: user("root") },
    { type: "message", id: "b", parentId: "a", message: assistant("chosen") },
    { type: "message", id: "c", parentId: "a", message: assistant("abandoned") },
    { type: "message", id: "d", parentId: "b", message: user("latest") },
  ];
  assert.deepEqual(sessionMessages(entries).map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal(sessionMessages(entries)[1].content[0].text, "chosen");
  assert.equal(activeBranchEntries(entries).at(-1).id, "d");
});

test("normalize drops thinking blocks and keeps text and tool calls", () => {
  const normalized = normalizeMessage({ role: "assistant", api: "openai-responses", provider: "openai",
    model: "gpt-6.2-sol", stopReason: "toolUse", content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "checking" },
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
    ] });
  assert.deepEqual(normalized.content.map((block) => block.type), ["text", "toolCall"]);
  assert.deepEqual(normalized.content[1].arguments, { path: "a.txt" });
  assert.equal(normalizeMessage({ role: "assistant", content: [{ type: "thinking", thinking: "only" }] }), null);
  const image = normalizeMessage({ role: "user", content: [{ type: "image", data: "abc" }] });
  assert.deepEqual(image.content, [text("[image]")]);
});

test("selectProbes returns old unique values and masks them from the question", () => {
  const messages = [
    toolResult("build=build-2026-123\nhash=abc123def4567890\ncopy=abc123def4567890"),
    toolResult("\"sessionId\": \"sess-9f8e7d6c5b4a\"\ntiny=123"),
    toolResult("id=dup-12345678abcd"),
    assistant("seen dup-12345678abcd"),
    user("recent question"),
    assistant("recent answer"),
    toolResult("tailval=tail-9876abcd"),
  ];
  const probes = selectProbes(messages, { preserveMessages: 5, count: 3 });
  assert.deepEqual(probes.map((probe) => probe.value), ["build-2026-123", "sess-9f8e7d6c5b4a"]);
  for (const probe of probes) {
    assert.ok(!probe.masked.includes(probe.value));
    assert.ok(!probeQuestion(probe).includes(probe.value));
    assert.ok(probeQuestion(probe).includes("[VALUE]"));
  }
  assert.ok(probes.every((probe) => probe.targetIndex < messages.length - 5));
});

test("trimToBudget starts on a user boundary and drops oversized prefixes", () => {
  const messages = [
    assistant("old"), user("u1"), assistant("a1"), toolResult("x".repeat(4000)),
    user("u2"), assistant("a2"),
  ];
  const trimmed = trimToBudget(messages, { maxMessages: 5, maxTokens: 600 });
  assert.equal(trimmed[0].role, "user");
  assert.equal(trimmed[0].content[0].text, "u2");
  assert.equal(trimmed.at(-1).role, "assistant");
});

test("full and report arms leave the projection wire unchanged", () => {
  const model = { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol", input: ["text"] };
  const cost = { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 };
  const messages = [user("hello"), assistant("hi")];
  assert.equal(createArm("full", model, cost).transform(messages).changed, false);
  const report = createArm("report", model, cost).transform(messages);
  assert.equal(report.changed, false);
  assert.deepEqual(report.messages, messages);
  assert.throws(() => createArm("missing", model, cost), /unknown arm/);
});

test("pressure arm can elide old tool results while catalog-gated apply keeps them", () => {
  const model = { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol", input: ["text"] };
  const cost = { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 };
  const messages = [];
  for (let i = 0; i < 40; i++) {
    messages.push(user(`Read file ${i}.`));
    messages.push({ role: "assistant", content: [{ type: "toolCall", id: `call_${i}`, name: "read",
      arguments: { path: `file-${i}.txt` } }], timestamp: 0, api: model.api, provider: model.provider,
      model: model.id, stopReason: "toolUse" });
    messages.push({ role: "toolResult", toolCallId: `call_${i}`, toolName: "read", isError: false,
      content: [text(Array.from({ length: 40 }, (_, j) => `line=${j} value=${i}-${j}-abcdefgh`).join("\n"))],
      timestamp: 0 });
  }
  const shaped = [{ role: "system", content: "Replay instructions." }, ...messages];
  const catalog = createArm("apply", model, cost).transform(shaped);
  assert.equal(catalog.changed, false);
  assert.throws(() => createArm("apply-relaxed", model, cost), /unknown arm/);
  const pressured = createArm("pressure", model, cost).transform(shaped);
  assert.equal(pressured.changed, true);
  assert.ok(JSON.stringify(pressured.messages).includes(ELISION_MARKER));
});

test("paging arm evicts old tool results and faults them back in on query terms", () => {
  const model = { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol", input: ["text"] };
  const cost = { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 };
  const value = "build-2026-abcdef";
  const filler = Array.from({ length: 8 }, (_, i) => [user(`filler ${i}`), assistant(`ok ${i}`)]).flat();
  const base = [
    user("read the build file"),
    { role: "assistant", content: [{ type: "toolCall", id: "call_build", name: "read",
      arguments: { path: "reports/build.txt" } }], timestamp: 0, api: model.api, provider: model.provider,
      model: model.id, stopReason: "toolUse" },
    toolResult(`"buildToken": "${value}"\n` + "x".repeat(300), "call_build"),
    ...filler,
  ];
  const cold = createArm("paging", model, cost);
  const evicted = cold.transform([...base, user("What is the weather today?")]);
  assert.equal(evicted.changed, true);
  assert.ok(evicted.paged > 0);
  assert.ok(JSON.stringify(evicted.messages).includes(PAGING_MARKER));
  assert.ok(!JSON.stringify(evicted.messages).includes(value));

  const warm = createArm("paging", model, cost);
  const faulted = warm.transform([...base, user("What was the buildToken value?")]);
  assert.equal(faulted.faults, 1);
  assert.ok(JSON.stringify(faulted.messages).includes(value), "query term faults the page back in");
  assert.ok(!JSON.stringify(faulted.messages).includes(PAGING_MARKER));
});

test("paging-once keeps the initial page set stable as the conversation grows", () => {
  const model = { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol", input: ["text"] };
  const cost = { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 };
  const filler = Array.from({ length: 8 }, (_, i) => [user(`filler ${i}`), assistant(`ok ${i}`)]).flat();
  const oldResult = toolResult(`"oldToken": "old-value"\n` + "x".repeat(300), "call_old");
  const base = [
    user("read the old file"),
    { role: "assistant", content: [{ type: "toolCall", id: "call_old", name: "read",
      arguments: { path: "old.txt" } }], timestamp: 0, api: model.api, provider: model.provider,
      model: model.id, stopReason: "toolUse" },
    oldResult,
    ...filler,
  ];
  const arm = createArm("paging-once", model, cost);
  const first = arm.transform([...base, user("What is the weather today?")]);
  assert.equal(first.paged, 1);
  assert.ok(!JSON.stringify(first.messages).includes("old-value"));
  const newResult = toolResult(`"newToken": "new-value"\n` + "y".repeat(300), "call_new");
  const grown = [
    ...base,
    user("What is the weather today?"),
    assistant("ok"),
    { role: "assistant", content: [{ type: "toolCall", id: "call_new", name: "read",
      arguments: { path: "new.txt" } }], timestamp: 0, api: model.api, provider: model.provider,
      model: model.id, stopReason: "toolUse" },
    newResult,
    ...Array.from({ length: 8 }, (_, i) => [user(`more ${i}`), assistant(`ok ${i}`)]).flat(),
    user("What is the weather today?"),
  ];
  const second = arm.transform(grown);
  const serialized = JSON.stringify(second.messages);
  assert.ok(!serialized.includes("old-value"), "the initial page stays paged");
  assert.ok(serialized.includes("new-value"), "newly old results are not paged after initialization");
});

test("paging-append keeps the placeholder and appends the restored page", () => {
  const model = { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol", input: ["text"] };
  const cost = { input: 2, cacheRead: 0.1, output: 10, cacheWrite: 2.5 };
  const value = "build-2026-abcdef";
  const filler = Array.from({ length: 8 }, (_, i) => [user(`filler ${i}`), assistant(`ok ${i}`)]).flat();
  const base = [
    user("read the build file"),
    { role: "assistant", content: [{ type: "toolCall", id: "call_build", name: "read",
      arguments: { path: "reports/build.txt" } }], timestamp: 0, api: model.api, provider: model.provider,
      model: model.id, stopReason: "toolUse" },
    toolResult(`"buildToken": "${value}"\n` + "x".repeat(300), "call_build"),
    ...filler,
  ];
  const arm = createArm("paging-append", model, cost);
  const shaped = arm.transform([...base, user("What was the buildToken value?")]);
  const serialized = JSON.stringify(shaped.messages);
  assert.equal(shaped.faults, 1);
  assert.ok(serialized.includes(PAGING_MARKER), "the original slot stays paged");
  assert.ok(serialized.includes(value), "the restored page is appended");
  assert.match(serialized, /restored page/);
});

test("recoverableResults collects only results missing from the projected wire", () => {
  const kept = "kept-result-" + "x".repeat(80);
  const elided = "elided-result-" + "y".repeat(400);
  const history = [
    { role: "user", content: [text("read files")] },
    { role: "assistant", content: [
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "kept.txt" } },
      { type: "toolCall", id: "call_2", name: "read", arguments: { path: "gone.txt" } },
    ] },
    toolResult(kept, "call_1"),
    toolResult(elided, "call_2"),
  ];
  const serialized = JSON.stringify([{ content: kept }, { content: "[context projection] middle shortened" }]);
  const recoverable = recoverableResults(history, serialized);
  assert.equal(recoverable.length, 1);
  assert.equal(recoverable[0].callId, "call_2");
  assert.equal(recoverable[0].argsText, JSON.stringify({ path: "gone.txt" }));
});

test("resolveRecovery matches by call id, tool/target, or result text and reports misses", () => {
  const recoverable = [
    { callId: "call_2", toolName: "read", argsText: JSON.stringify({ path: "gone.txt" }), text: "value=abc-123-def" },
    { callId: "call_3", toolName: "bash", argsText: JSON.stringify({ command: "git status" }), text: "clean" },
    { callId: "call_4", toolName: "read", argsText: JSON.stringify({ path: "other.txt" }), text: "other" },
  ];
  assert.equal(resolveRecovery(recoverable, "call_2").matched, true);
  assert.equal(resolveRecovery(recoverable, "read gone.txt").matched, true);
  assert.equal(resolveRecovery(recoverable, "abc-123-def").matched, true);
  assert.equal(resolveRecovery(recoverable, "read").ambiguous, true);
  assert.equal(resolveRecovery(recoverable, "read gone.txt").ambiguous, false);
  const miss = resolveRecovery(recoverable, "nonexistent");
  assert.equal(miss.matched, false);
  assert.match(miss.text, /No omitted result matches/);
  assert.equal(normalizeTarget(" `read  src/app.ts` "), "read src/app.ts");
});

test("resolveRecovery caps restored text and addUsage sums cache counters", () => {
  const huge = { callId: "c", toolName: "bash", argsText: "{}", text: "z".repeat(30_000) };
  const resolved = resolveRecovery([huge], "c");
  assert.ok(resolved.text.length <= 24_000 + 80);
  assert.match(resolved.text, /truncated/);
  const total = addUsage(
    { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 3, cache_write_tokens: 1 } },
    { input_tokens: 20, output_tokens: 4, input_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 } },
  );
  assert.deepEqual(total, {
    input_tokens: 30, output_tokens: 6,
    input_tokens_details: { cached_tokens: 8, cache_write_tokens: 3 },
  });
});
