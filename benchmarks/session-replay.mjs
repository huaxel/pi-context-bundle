import { readFileSync } from "node:fs";
import { DEFAULT_POLICY, estimateTokens } from "../projection-policy.ts";

/** Parse a JSONL file, skipping blank or malformed trailing lines. */
export function readJsonl(path) {
  const entries = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* keep reading a damaged log */ }
  }
  return entries;
}

/** Entries on the active branch, oldest first. Abandoned branches are ignored. */
export function activeBranchEntries(entries) {
  const byId = new Map(entries.filter((entry) => typeof entry?.id === "string").map((entry) => [entry.id, entry]));
  const branch = [];
  const seen = new Set();
  let current = entries[entries.length - 1];
  while (current && !seen.has(current)) {
    seen.add(current);
    branch.push(current);
    current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
  }
  return branch.reverse();
}

function textBlocks(content) {
  if (typeof content === "string") return content.length > 0 ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") blocks.push({ type: "text", text: block.text });
    else if (block.type === "image") blocks.push({ type: "text", text: "[image]" });
  }
  return blocks;
}

/** Convert a stored Pi message into the request shape projection and Pi share. */
export function normalizeMessage(message) {
  if (!message || message.excludeFromContext) return null;
  if (message.role === "user") {
    const content = textBlocks(message.content);
    return content.length ? { role: "user", content, timestamp: 0 } : null;
  }
  if (message.role === "assistant") {
    const content = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
        content.push({
          type: "toolCall", id: block.id, name: block.name,
          arguments: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
        });
      }
      // Thinking blocks are dropped: they are not portable across providers and
      // can repeat tool values, which would confound evidence extraction.
    }
    if (content.length === 0) return null;
    const hasToolCall = content.some((block) => block.type === "toolCall");
    return {
      role: "assistant", content, timestamp: 0,
      api: message.api, provider: message.provider, model: message.model,
      stopReason: typeof message.stopReason === "string" ? message.stopReason : hasToolCall ? "toolUse" : "stop",
    };
  }
  if (message.role === "toolResult") {
    const content = textBlocks(message.content);
    if (content.length === 0) content.push({ type: "text", text: "(no tool output)" });
    return {
      role: "toolResult", toolCallId: String(message.toolCallId ?? ""),
      toolName: String(message.toolName ?? ""), content,
      isError: Boolean(message.isError), timestamp: 0,
    };
  }
  return null;
}

/** Ordered request messages from the active branch, ignoring compaction entries. */
export function sessionMessages(entries) {
  return activeBranchEntries(entries)
    .filter((entry) => entry?.type === "message")
    .map((entry) => normalizeMessage(entry.message))
    .filter((message) => message !== null);
}

/** Keep a bounded tail, aligned to a user turn so tool call/result pairs stay valid. */
export function trimToBudget(messages, { maxMessages = 80, maxTokens = 16_000 } = {}) {
  let tail = messages.slice(-maxMessages);
  let total = tail.reduce((sum, message) => sum + estimateTokens(message) + 8, 0);
  let start = 0;
  while (start < tail.length && total > maxTokens) {
    total -= estimateTokens(tail[start]) + 8;
    start += 1;
  }
  if (start >= tail.length) return [];
  let aligned = tail.findIndex((message, index) => index >= start && message.role === "user");
  if (aligned === -1) aligned = start;
  while (aligned < tail.length && tail[aligned].role === "toolResult") aligned += 1;
  return aligned >= tail.length ? [] : tail.slice(aligned);
}

/** Text used only to test whether a candidate answer token is unique in the trace. */
export function traceText(messages) {
  const parts = [];
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (block.type === "text") parts.push(block.text);
      else if (block.type === "toolCall") parts.push(`${block.name} ${JSON.stringify(block.arguments)}`);
    }
    if (message.role === "toolResult") parts.push(message.toolName);
  }
  return parts.join("\n");
}

const TOKEN = "[A-Za-z0-9_./:@%+=?&#~!-]{10,200}";
const JSON_PAIR = new RegExp(`"([A-Za-z_][\\w.-]{1,40})"\\s*:\\s*"(${TOKEN})"`, "g");
const ASSIGN_PAIR = new RegExp(`\\b([A-Za-z_][\\w.-]{1,40})\\s*[:=]\\s*["']?(${TOKEN})["']?`, "g");

function candidatePairs(line) {
  const found = [];
  for (const pattern of [JSON_PAIR, ASSIGN_PAIR]) {
    pattern.lastIndex = 0;
    for (const match of line.matchAll(pattern)) {
      const [whole, key, value] = match;
      const offset = whole.indexOf(value);
      if (offset === -1) continue;
      const start = match.index + offset;
      const end = start + value.length;
      if (found.some((pair) => start < pair.end && end > pair.start)) continue;
      found.push({ key, value, start, end });
    }
  }
  return found;
}

function maskedLine(line, start, end) {
  const keepBefore = 120;
  const keepAfter = 80;
  const before = line.slice(0, start);
  const after = line.slice(end);
  const prefix = before.length > keepBefore ? `...${before.slice(-keepBefore)}` : before;
  const suffix = after.length > keepAfter ? `${after.slice(0, keepAfter)}...` : after;
  return `${prefix}[VALUE]${suffix}`;
}

function acceptableValue(value) {
  return value.length >= 10 && value.length <= 200
    && /\d/.test(value) && /[A-Za-z]/.test(value)
    && !["undefined", "null", "true", "false"].includes(value);
}

/**
 * Find old tool-result values an exact-answer probe can ask about without
 * disclosing the value, and that only occur once in the trimmed transcript.
 */
export function selectProbes(messages, {
  preserveMessages = DEFAULT_POLICY.preserveMessages,
  count = 3,
} = {}) {
  const uniqueText = traceText(messages);
  const oldEnd = messages.length - preserveMessages;
  const candidates = [];
  const seenValues = new Set();
  for (let targetIndex = 0; targetIndex < oldEnd; targetIndex++) {
    const message = messages[targetIndex];
    if (message.role !== "toolResult") continue;
    const text = message.content.map((block) => block.text ?? "").join("\n");
    let chosen;
    for (const line of text.split("\n")) {
      if (line.length > 2000) continue;
      for (const pair of candidatePairs(line)) {
        const { key, value, start, end } = pair;
        if (!acceptableValue(value)) continue;
        if (line.split(value).length - 1 !== 1) continue;
        if (uniqueText.split(value).length - 1 !== 1) continue;
        if (seenValues.has(value)) continue;
        chosen = { targetIndex, toolName: message.toolName, key, value, masked: maskedLine(line, start, end) };
        break;
      }
      if (chosen) break;
    }
    if (chosen) {
      seenValues.add(chosen.value);
      candidates.push(chosen);
    }
  }
  if (candidates.length <= count) return candidates;
  const picked = [];
  for (let i = 0; i < count; i++) {
    picked.push(candidates[Math.round((i * (candidates.length - 1)) / Math.max(1, count - 1))]);
  }
  return picked;
}

/** Probe text never contains the answer value; it shows the masked line only. */
export function probeQuestion(probe) {
  return "Earlier in this conversation, a tool result contained this line, with one value masked as [VALUE]:\n"
    + `${probe.masked}\n`
    + "Reply with only the exact value that replaces [VALUE], or UNKNOWN if it is not available.";
}

export const RECOVERY_CHARS = 24_000;

export function normalizeTarget(text) {
  return String(text).replace(/[`"'\\]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Collect tool results whose full text is absent from the projected wire. */
export function recoverableResults(history, serializedInput) {
  const recoverable = [];
  for (const message of history) {
    if (message.role !== "toolResult") continue;
    const text = (message.content ?? []).map((block) => block.text ?? "").join("\n");
    if (text.length === 0) continue;
    const escaped = JSON.stringify(text).slice(1, -1);
    if (serializedInput.includes(escaped)) continue;
    const call = history.find((candidate) => candidate.role === "assistant"
      && (candidate.content ?? []).some((block) => block.type === "toolCall" && block.id === message.toolCallId));
    const block = call?.content.find((item) => item.type === "toolCall" && item.id === message.toolCallId);
    recoverable.push({
      callId: String(message.toolCallId ?? ""),
      toolName: String(message.toolName ?? ""),
      argsText: block ? JSON.stringify(block.arguments ?? {}) : "",
      text,
    });
  }
  return recoverable;
}

export function resolveRecovery(recoverable, rawTarget) {
  const target = normalizeTarget(rawTarget);
  if (!target) return { text: "Missing recovery target.", matched: false };
  const matches = recoverable.filter((item) => {
    const tool = normalizeTarget(item.toolName ?? "");
    if (item.callId && normalizeTarget(item.callId) === target) return true;
    if (tool && tool === target) return true;
    if (tool && target.startsWith(`${tool} `) && normalizeTarget(item.argsText ?? "").includes(target.slice(tool.length + 1))) return true;
    if (item.argsText && normalizeTarget(item.argsText).includes(target)) return true;
    if (item.text && normalizeTarget(item.text).includes(target)) return true;
    return false;
  });
  if (matches.length === 0) {
    const available = recoverable.slice(-8).map((item) => `${item.toolName} ${item.callId}`).join("; ");
    return { text: `No omitted result matches "${rawTarget}". Restorable: ${available}`, matched: false };
  }
  const match = matches[0];
  const clipped = match.text.length > RECOVERY_CHARS ? match.text.slice(0, RECOVERY_CHARS) : match.text;
  const suffix = match.text.length > RECOVERY_CHARS ? `\n[truncated: ${match.text.length} chars total]` : "";
  return { text: clipped + suffix, matched: true, ambiguous: matches.length > 1 };
}

export function addUsage(total, usage) {
  if (!usage) return total;
  const input = (total?.input_tokens ?? 0) + (usage.input_tokens ?? 0);
  const output = (total?.output_tokens ?? 0) + (usage.output_tokens ?? 0);
  const details = total?.input_tokens_details ?? {};
  const incoming = usage.input_tokens_details ?? {};
  return {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: {
      cached_tokens: (details.cached_tokens ?? 0) + (incoming.cached_tokens ?? 0),
      cache_write_tokens: (details.cache_write_tokens ?? 0) + (incoming.cache_write_tokens ?? 0),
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

