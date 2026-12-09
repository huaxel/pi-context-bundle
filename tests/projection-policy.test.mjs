// Adapted from huaxel/pi-context-projection @ 190e0b1; MIT.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_POLICY, ELISION_MARKER, estimateTokens,
  horizonCut, imageTokens, projectMessages, projectionEconomics, shouldAdvance,
  toolKey, truncateArgs, turnIndexByMessage,
} from "../projection-policy.ts";

// Small horizons so a handful of turns exercises every rule.
const small = { ...DEFAULT_POLICY, preserveMessages: 6, batchMessages: 3, argsExtraMessages: 0 };
const apply = { ...small, mode: "apply", maxSavingsFraction: 1, gate: false, reasoning: "drop" };

const big = (chars, seed = "x") => seed.repeat(chars);

/** One turn: user prompt, assistant with reasoning + tool call, tool result. */
function turn(index, { resultChars = 4000, argChars = 1200, reasoning = 3000 } = {}) {
  return [
    { role: "user", content: [{ type: "text", text: `request ${index}` }], timestamp: 0 },
    {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: `reasoning ${index} ${big(reasoning)}`,
          thinkingSignature: big(reasoning, "s"),
        },
        {
          type: "toolCall",
          id: `call-${index}`,
          name: "bash",
          arguments: { command: `echo ${big(argChars)}`, reasoning: "goal" },
        },
      ],
      timestamp: 0,
    },
    {
      role: "toolResult",
      toolCallId: `call-${index}`,
      toolName: "bash",
      content: [{ type: "text", text: `${big(resultChars, "o")}\nEXIT 0` }],
      isError: false,
      timestamp: 0,
    },
  ];
}

const conversation = (count) => Array.from({ length: count }, (_, index) => turn(index)).flat();
const blocks = (message) => (Array.isArray(message.content) ? message.content : []);
const totalChars = (messages) => JSON.stringify(messages).length;

// ── structure ─────────────────────────────────────────────────────────────

test("turns are delimited by user messages", () => {
  const turns = turnIndexByMessage(conversation(2));
  assert.equal(turns.length, 6);
  assert.equal(turns[0], 0);
  assert.equal(turns[2], 0);
  assert.equal(turns[3], 1);
  assert.equal(turns[5], 1);
});

test("the horizon quantizes to whole batches", () => {
  const policy = { ...DEFAULT_POLICY, preserveMessages: 24, batchMessages: 24 };
  assert.equal(horizonCut(84, policy), 48);
  assert.equal(horizonCut(90, policy), 48);
  assert.equal(horizonCut(96, policy), 72);
  assert.equal(horizonCut(23, policy), 0, "a session shorter than the horizon never projects");
});

// ── modes ─────────────────────────────────────────────────────────────────

test("report mode measures but returns the original list", () => {
  const messages = conversation(6);
  const { messages: out, report } = projectMessages(messages, { ...small, mode: "report", gate: false });
  assert.equal(out, messages);
  assert.equal(report.changed, true);
  assert.ok(report.savedFraction > 0);
});

test("off mode skips entirely", () => {
  const { report } = projectMessages(conversation(6), { ...small, mode: "off" });
  assert.equal(report.skipped, "off");
});

test("small conversations are left alone", () => {
  const { report } = projectMessages(conversation(1), apply);
  assert.equal(report.skipped, "too-small");
});

// ── fidelity ──────────────────────────────────────────────────────────────

test("nothing inside the preserve horizon is touched", () => {
  const messages = conversation(12);
  const { messages: out } = projectMessages(messages, apply);
  const cut = horizonCut(messages.length, small);
  assert.ok(cut > 0 && cut < messages.length, "the fixture exercises both sides of the cut");
  assert.equal(JSON.stringify(out.slice(cut)), JSON.stringify(messages.slice(cut)));
});

test("user and assistant text are never rewritten", () => {
  const { messages: out } = projectMessages(conversation(8), apply);
  for (const message of out) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    for (const block of blocks(message)) {
      if (block.type !== "text") continue;
      assert.equal(typeof block.text, "string");
      assert.ok(!block.text.includes(ELISION_MARKER), "prose is never elided");
    }
  }
});

test("reasoning is kept unless the policy opts in", () => {
  const { messages: out, report } = projectMessages(conversation(8), { ...apply, reasoning: DEFAULT_POLICY.reasoning });
  assert.equal(report.reasoningDropped, 0);
  assert.ok(blocks(out[1]).some((block) => block.type === "thinking"));
});

test("reasoning outside the horizon is dropped whole", () => {
  const { messages: out, report } = projectMessages(conversation(8), apply);
  assert.ok(report.reasoningDropped > 0);
  assert.ok(blocks(out.at(-2)).some((block) => block.type === "thinking"), "the newest turn keeps reasoning");
  assert.ok(!blocks(out[1]).some((block) => block.type === "thinking"), "old reasoning is removed, not stripped");
});

test("old tool arguments are truncated without changing type", () => {
  const { messages: out } = projectMessages(conversation(8), apply);
  const call = blocks(out[1]).find((block) => block.type === "toolCall");
  assert.equal(typeof call.arguments.command, "string");
  assert.ok(call.arguments.command.length < 1200);
  assert.equal(call.arguments.reasoning, "goal", "short scalars survive");
});

test("edit arguments are preserved", () => {
  const messages = conversation(8);
  messages[4].content.find((block) => block.type === "toolCall").name = "edit";
  const { messages: out } = projectMessages(messages, apply);
  const call = blocks(out[4]).find((block) => block.type === "toolCall");
  assert.ok(call.arguments.command.length > 1200, "edit payloads record what changed");
});

test("old tool results are elided with a restore hint", () => {
  const { messages: out, report } = projectMessages(conversation(8), apply);
  assert.ok(report.resultsElided > 0);
  const text = blocks(out[2])[0].text;
  assert.ok(text.includes(ELISION_MARKER));
  assert.ok(text.includes("original result of `bash") && text.includes("remains in the session"), "the elision points to the original without asking to replay the call");
  assert.ok(text.startsWith("oooo"), "the head is kept");
  assert.ok(text.trimEnd().endsWith("EXIT 0"), "the tail is kept");
});

test("ask_user and memory_write results are never elided", () => {
  const messages = conversation(8);
  messages[2].toolName = "memory_write";
  messages[5].toolName = "ask_user";
  const { messages: out } = projectMessages(messages, apply);
  assert.ok(!blocks(out[2])[0].text.includes(ELISION_MARKER));
  assert.ok(!blocks(out[5])[0].text.includes(ELISION_MARKER));
});

test("direct lookup results are kept verbatim outside the recent horizon", () => {
  const messages = conversation(8);
  const names = ["context_list_entries", "context_search", "context_show_entry"];
  for (const [index, name] of names.entries()) messages[index * 3 + 2].toolName = name;
  const { messages: out, report } = projectMessages(messages, apply);
  assert.ok(report.resultsElided > 0, "ordinary old results still get elided");
  for (const [index, name] of names.entries()) {
    const result = index * 3 + 2;
    assert.ok(result < horizonCut(messages.length, apply));
    assert.equal(out[result], messages[result], `${name} output stays intact`);
  }
});

test("input messages are never mutated", () => {
  const messages = conversation(8);
  const snapshot = JSON.stringify(messages);
  projectMessages(messages, apply);
  assert.equal(JSON.stringify(messages), snapshot);
});

test("projection is idempotent", () => {
  const once = projectMessages(conversation(8), apply);
  const twice = projectMessages(once.messages, apply);
  assert.equal(twice.report.changed, false);
  assert.equal(totalChars(once.messages), totalChars(twice.messages));
});

test("truncateArgs preserves every own JSON key when rebuilding nested arguments", () => {
  const args = { options: { ["__proto__"]: { label: "keep" }, body: big(1_200) } };
  const { value, changed } = truncateArgs(args, 400);
  assert.equal(changed, true);
  assert.deepEqual(Object.keys(value.options), ["__proto__", "body"]);
  assert.equal(Object.getPrototypeOf(value.options), Object.prototype);
  assert.deepEqual(JSON.parse(JSON.stringify(value)).options["__proto__"], { label: "keep" });
  assert.match(value.options.body, /context projection/);
  assert.equal(args.options.body.length, 1_200);
});

test("truncateArgs leaves an existing marker alone", () => {
  assert.equal(truncateArgs(`${big(900)}… ${ELISION_MARKER}`, 400).changed, false);
});

// ── budget and gate ───────────────────────────────────────────────────────

test("savings respect the per-request cap", () => {
  const messages = conversation(20);
  const capped = projectMessages(messages, { ...apply, maxSavingsFraction: 0.1 });
  assert.ok(capped.report.savedFraction <= 0.1001, `cap breached: ${capped.report.savedFraction}`);
  const uncapped = projectMessages(messages, apply);
  assert.ok(uncapped.report.savedFraction > capped.report.savedFraction);
});

test("a dominant old text result is shortened within the cap under window pressure", () => {
  const result = { role: "toolResult", toolName: "read", content: [{ type: "text", text: `HEAD${big(200_000)}TAIL` }] };
  const user = (content) => ({ role: "user", content });
  const head = [result, ...Array.from({ length: 23 }, () => user("hi"))];
  const input = [...head, ...Array.from({ length: 24 }, () => user(big(17_000)))];
  const policy = { ...DEFAULT_POLICY, mode: "apply", gate: false };
  const { messages, report } = projectMessages(input, policy);
  assert.equal(report.resultsElided, 1);
  assert.ok(report.savedTokens > 10_000);
  const eligibleTokens = projectMessages(head, policy).report.tokensBefore;
  assert.ok(report.savedTokens <= Math.floor(eligibleTokens * policy.maxSavingsFraction));
  assert.match(messages[0].content[0].text, /^HEAD[\s\S]+context projection[\s\S]+TAIL$/);
  assert.deepEqual(messages.slice(24), input.slice(24));
  assert.deepEqual(projectMessages([...input, user("another tail message")], policy).messages[0], messages[0]);
});

test("text-result projection respects the prefix cap and preserves Unicode across boundary cases", () => {
  const user = (content) => ({ role: "user", content });
  const result = (text) => ({ role: "toolResult", toolName: "read", content: [{ type: "text", text }] });
  const recent = [user("one"), user("two"), user("three")];
  let partialCases = 0;
  for (const fragment of ["abc", "🦋", "café\n文🦋"]) {
    for (const keep of [0, 1, 2, 5]) {
      for (const fraction of [0, 0.015, 0.35, 1]) {
        const label = JSON.stringify({ fragment, keep, fraction });
        const original = [result(fragment.repeat(701)), user("checkpoint"), result(fragment.repeat(173)), user("next")];
        const input = [...original, ...recent];
        const policy = { ...DEFAULT_POLICY, mode: "apply", gate: false, preserveMessages: 3,
          batchMessages: 4, minMessages: 0, resultHeadChars: keep, resultTailChars: keep,
          maxSavingsFraction: fraction };
        const output = projectMessages(input, policy);
        assert.equal(horizonCut(input.length, policy), 4, label);
        const tokens = (messages) => messages.reduce((total, message) => total + estimateTokens(
          message.role === "toolResult" ? message.content[0] : message.content), 0);
        const cap = Math.floor(tokens(original) * fraction);
        const saved = tokens(original) - tokens(output.messages.slice(0, 4));
        assert.equal(output.report.savedTokens, saved, label);
        assert.ok(saved >= 0 && saved <= cap, label);
        assert.deepEqual(output.messages.slice(4), recent, label);
        const extended = projectMessages([...input, user("four")], policy);
        assert.deepEqual(extended.messages.slice(0, 4), output.messages.slice(0, 4), label);
        if (saved > 0 && saved < output.report.uncappedFreed) partialCases++;
        for (const index of [0, 2]) {
          const before = original[index].content[0].text;
          const after = output.messages[index].content[0].text;
          assert.ok(after.isWellFormed(), label);
          if (before === after) continue;
          const lines = after.split("\n");
          const marker = lines.findIndex((line) => line.startsWith(ELISION_MARKER));
          assert.notEqual(marker, -1, label);
          assert.ok(before.startsWith(lines.slice(0, marker).join("\n")), label);
          assert.ok(before.endsWith(lines.slice(marker + 1).join("\n")), label);
          assert.ok(after.length < before.length, label);
        }
      }
    }
  }
  assert.ok(partialCases >= 12, "the matrix must exercise partial shortening, not just no-op and full cases");
});

test("shouldAdvance compares reads saved against one rewrite", () => {
  const econ = { horizonTurns: 30, cacheReadRatio: 0.1, cacheWriteRatio: 1.25 };
  assert.equal(shouldAdvance(60_000, 140_000, econ), true);
  assert.equal(shouldAdvance(1_000, 140_000, econ), false);
  assert.equal(shouldAdvance(0, 140_000, econ), false);
});

test("catalog pricing accounts for cache writes, cheap reads and tier uncertainty", () => {
  const sol = { input: 2, cacheRead: 0.1, cacheWrite: 2.5,
    tiers: [{ input: 4, cacheRead: 0.2, cacheWrite: 5 }] };
  const rates = projectionEconomics(sol);
  assert.deepEqual(rates, { horizonTurns: 30, cacheReadRatio: 0.05, cacheWriteRatio: 1.25 });
  // Even the maximum eligible fraction of the *whole request* is not
  // economical here. The real cap only counts the old prefix and adds a notice.
  const mostSaved = 100_000 * DEFAULT_POLICY.maxSavingsFraction;
  assert.ok(shouldAdvance(mostSaved, 100_000 - mostSaved, DEFAULT_POLICY.economics));
  assert.equal(shouldAdvance(mostSaved, 100_000 - mostSaved, rates), false);
  assert.deepEqual(projectionEconomics({ ...sol, tiers: [{ input: 4, cacheRead: 0.04, cacheWrite: 8 }] }),
    { horizonTurns: 30, cacheReadRatio: 0.01, cacheWriteRatio: 2 });
  assert.deepEqual(projectionEconomics({ input: 2, cacheRead: 0.5, cacheWrite: 0 }),
    { horizonTurns: 30, cacheReadRatio: 0.25, cacheWriteRatio: 1 });
  assert.equal(projectionEconomics({ input: 2, cacheRead: 0, cacheWrite: 0 }).cacheReadRatio, 0);
});

test("missing or malformed catalog prices preserve the legacy heuristic", () => {
  const valid = { input: 2, cacheRead: 0.1, cacheWrite: 2.5 };
  for (const cost of [undefined, { ...valid, input: 0 }, { ...valid, cacheRead: NaN },
    { ...valid, cacheWrite: -1 }, { ...valid, tiers: [{ ...valid, cacheWrite: Infinity }] }]) {
    assert.deepEqual(projectionEconomics(cost), DEFAULT_POLICY.economics);
  }
});

test("the horizon does not advance without an economic reason", () => {
  const messages = conversation(8);
  const narrow = { ...apply, gate: true, preserveMessages: 22, batchMessages: 2 };
  const gated = projectMessages(messages, narrow);
  assert.equal(gated.report.skipped, "gated");
  assert.equal(gated.messages, messages, "a gated projection changes nothing");
  assert.ok(gated.report.uncappedFreed > 0, "it still reports what it would free");

  const patient = projectMessages(messages, {
    ...narrow,
    economics: { horizonTurns: 400, cacheReadRatio: 0.1, cacheWriteRatio: 1.25 },
  });
  assert.equal(patient.report.changed, true);
});

test("the cache gate does not count savings the cap prevents", () => {
  const messages = conversation(20);
  const policy = { ...apply, maxSavingsFraction: 0.1 };
  const withoutGate = projectMessages(messages, policy);
  assert.ok(withoutGate.report.savedTokens > 0);
  assert.ok(shouldAdvance(withoutGate.report.uncappedFreed, withoutGate.report.tokensBefore - withoutGate.report.uncappedFreed, policy.economics));
  const gated = projectMessages(messages, { ...policy, gate: true });
  assert.equal(gated.report.skipped, "gated");
  assert.equal(gated.messages, messages);
});

test("an advancing batch does not get credit for already-applied savings", () => {
  const policy = { ...DEFAULT_POLICY, mode: "apply" };
  const result = () => ({ role: "toolResult", toolName: "bash", content: [{ type: "text", text: big(4000) }] });
  const user = () => ({ role: "user", content: [{ type: "text", text: "continue" }] });
  const base = [...Array.from({ length: 24 }, result), ...Array.from({ length: 24 }, user)];
  const first = projectMessages(base, policy);
  assert.equal(first.report.appliedCut, 24);
  const grown = [...base, ...Array.from({ length: 24 }, user)];
  assert.equal(horizonCut(grown.length, policy), 48);
  const second = projectMessages(grown, policy, new Set(), first.report.appliedCut);
  assert.equal(second.report.appliedCut, 24);
  assert.equal(second.report.savedTokens, first.report.savedTokens);
  assert.deepEqual(second.messages.slice(0, 24), first.messages.slice(0, 24));
});

// ── re-fetch backoff ──────────────────────────────────────────────────────

test("a re-fetched target stops being elided", () => {
  const messages = conversation(8);
  const first = projectMessages(messages, apply);
  assert.ok(first.report.elidedKeys.length > 0);
  const disabled = new Set(first.report.elidedKeys);
  const second = projectMessages(messages, { ...apply, reasoning: "off" }, disabled);
  assert.equal(second.report.resultsElided, 0);
  assert.equal(second.report.argsTruncated, 0);
});

test("refetch keys distinguish full targets and omit calls with no identifiable target", () => {
  const prefix = "echo " + big(900);
  const args = { command: `${prefix} first` };
  const key = toolKey("bash", args);
  assert.ok(key);
  assert.equal(toolKey("bash", { ...args, reasoning: "different description" }), key);
  assert.notEqual(toolKey("bash", { command: `${prefix} second` }), key);
  assert.notEqual(toolKey("other", args), key);
  assert.notEqual(toolKey("bash", { query: args.command }), key);
  assert.ok(key.length < 120, "retaining the identity does not retain the full command");
  assert.equal(toolKey("bash", undefined), undefined);
  assert.equal(toolKey("bash", { command: "" }), undefined);
});

test("targetless results can be shortened without creating a refetch key", () => {
  const messages = conversation(8);
  for (const message of messages) {
    for (const block of blocks(message)) if (block.type === "toolCall") block.arguments = { reasoning: "no target" };
  }
  const { report } = projectMessages(messages, apply);
  assert.ok(report.resultsElided > 0);
  assert.deepEqual(report.elidedKeys, []);
});

// ── images ────────────────────────────────────────────────────────────────

test("image tokens come from geometry, not base64 length", () => {
  const png = (width, height) => {
    const head = Buffer.alloc(24);
    head.writeUInt32BE(width, 16);
    head.writeUInt32BE(height, 20);
    head[0] = 0x89;
    head[1] = 0x50;
    return head.toString("base64") + "A".repeat(200000);
  };
  assert.equal(imageTokens(png(600, 600)), 480);
  assert.equal(imageTokens(png(3840, 2160)), Math.ceil((3840 * 2160) / 750));
  assert.ok(imageTokens(png(3840, 2160)) / imageTokens(png(600, 600)) > 20);
  assert.equal(imageTokens("not-an-image"), 1500);
});

test("stale tool-result screenshots are elided, attached images are not", () => {
  const image = { type: "image", data: "x".repeat(4000), mimeType: "image/png" };
  const messages = conversation(8);
  messages[0].content.push({ ...image });
  messages[1].content.push({ ...image });
  messages[2].content.push({ ...image });
  const { messages: out, report } = projectMessages(messages, apply);
  assert.equal(report.imagesElided, 1);
  assert.ok(blocks(out[2]).some((block) => block.type === "text" && block.text.includes("screenshot elided")));
  assert.ok(blocks(out[0]).some((block) => block.type === "image"));
  assert.ok(blocks(out[1]).some((block) => block.type === "image"));
});

test("prefix stays byte-identical within a batch for toolArgs and maxSavingsFraction", () => {
  const policy = { ...DEFAULT_POLICY, mode: "apply", reasoning: "drop" };
  const base = Array.from({ length: 24 }, (_, i) => (
    i === 12
      ? { role: "assistant", content: [{ type: "toolCall", id: "c12", name: "bash", arguments: { command: big(1200) } }] }
      : { role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: big(4000, "a") }] }
  ));
  const tail24 = Array.from({ length: 24 }, (_, i) => ({ role: "user", content: [{ type: "text", text: `u${i}` }] }));
  const m48 = [...base, ...tail24];
  const m49 = [...m48, { role: "user", content: [{ type: "text", text: big(8000, "w") }] }];
  assert.equal(horizonCut(m48.length, policy), 24);
  assert.equal(horizonCut(m49.length, policy), 24);
  const r48 = projectMessages(m48, policy);
  const r49 = projectMessages(m49, policy, new Set(), r48.report.appliedCut);
  assert.equal(r48.report.changed, true);
  assert.equal(r49.report.changed, true);
  assert.equal(JSON.stringify(r48.messages.slice(0, 24)), JSON.stringify(r49.messages.slice(0, 24)));
});

test("an already-applied cut is preserved instead of reverting when tail growth fails the gate", () => {
  const policy = { ...DEFAULT_POLICY, mode: "apply", reasoning: "drop" };
  const m48 = [
    ...Array.from({ length: 24 }, (_, i) => ({ role: "toolResult", toolCallId: `g${i}`, toolName: "bash", content: [{ type: "text", text: big(2500, "b") }] })),
    ...Array.from({ length: 24 }, () => ({ role: "user", content: [{ type: "text", text: big(250, "t") }] })),
  ];
  const m49 = [...m48, { role: "user", content: [{ type: "text", text: big(40_000, "z") }] }];
  const first = projectMessages(m48, policy);
  assert.equal(first.report.changed, true);
  assert.equal(first.report.appliedCut, 24);
  assert.equal(projectMessages(m49, policy).report.skipped, "gated", "a fresh projection would now fail the gate");
  const second = projectMessages(m49, policy, new Set(), first.report.appliedCut);
  assert.equal(second.report.skipped, null);
  assert.equal(second.report.changed, true);
  assert.equal(JSON.stringify(first.messages.slice(0, 24)), JSON.stringify(second.messages.slice(0, 24)));
});
