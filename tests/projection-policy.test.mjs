// Adapted from huaxel/pi-context-projection @ 190e0b1; MIT.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_POLICY, DROPPABLE_REASONING_APIS, ELISION_MARKER, estimateTokens,
  horizonCut, imageTokens, projectMessages, resolveReasoningMode, shouldAdvance,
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
  const { messages: out, report } = projectMessages(conversation(8), { ...apply, reasoning: "off" });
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

test("shouldAdvance compares reads saved against one rewrite", () => {
  const econ = { horizonTurns: 30, cacheReadRatio: 0.1, cacheWriteRatio: 1.25 };
  assert.equal(shouldAdvance(60_000, 140_000, econ), true);
  assert.equal(shouldAdvance(1_000, 140_000, econ), false);
  assert.equal(shouldAdvance(0, 140_000, econ), false);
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

test("toolKey identifies a target by tool and path or command", () => {
  assert.equal(toolKey("read", { path: "/a.ts" }), "read|/a.ts");
  assert.equal(toolKey("bash", { command: "ls" }), "bash|ls");
  assert.equal(toolKey("bash", undefined), "bash|");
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

// ── reasoning policy by wire protocol ─────────────────────────────────────

test("reasoning auto-follows the wire protocol", () => {
  assert.equal(resolveReasoningMode("auto", "openai-codex-responses"), "drop");
  assert.equal(resolveReasoningMode("auto", "openai-completions"), "drop");
  assert.equal(resolveReasoningMode("auto", "anthropic-messages"), "off");
  assert.equal(resolveReasoningMode("auto", "google-generative-ai"), "off");
  assert.equal(resolveReasoningMode("auto", undefined), "off");
  assert.equal(resolveReasoningMode("off", "openai-completions"), "off");
  assert.equal(resolveReasoningMode("drop", "anthropic-messages"), "drop");
  assert.ok(!DROPPABLE_REASONING_APIS.includes("anthropic-messages"));
});

