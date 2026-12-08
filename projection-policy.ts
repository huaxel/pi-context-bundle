// Adapted from huaxel/pi-context-projection @ 190e0b19d8d36f4b1ab6a9cc0e1375a081e4ebe3.
// Copyright (c) 2026 Juan Benjumea, MIT (see LICENSE).
import { Buffer } from "node:buffer";

export type ProjectionMode = "off" | "report" | "apply";

export interface ProjectionPolicy {
  mode: ProjectionMode;
  /**
   * Messages, counted from the end, left completely untouched.
   *
   * Horizons are measured in messages, not turns: a single agentic turn can run
   * for hundreds of messages, so turn-based horizons degrade nothing at all in
   * exactly the sessions that need this most.
   */
  preserveMessages: number;
  /**
   * Grain of the horizon, in messages from the end.
   *
   * The cut is rounded down to a multiple of this, so consecutive requests reuse
   * the same horizon and the prompt prefix stays byte-identical until the cut
   * moves by a whole batch. This is the cache-stability knob: the projection
   * changes at most once every `batchMessages` requests.
   */
  batchMessages: number;
  /** Extra messages beyond the cut that must age before arguments are truncated. */
  argsExtraMessages: number;
  /** Longest string kept inside a tool-call argument. */
  argsMaxStringChars: number;
  /** Head/tail characters kept when a tool result is elided. */
  resultHeadChars: number;
  resultTailChars: number;
  /** Tool names whose arguments are never truncated (they record edits). */
  preserveArgTools: string[];
  /** Tool names whose results are never elided. */
  preserveResultTools: string[];
  /** Replace stale tool-result screenshots with a text placeholder. */
  elideResultImages: boolean;
  /**
   * Whether reasoning blocks may be removed. `auto` decides per wire protocol.
   *
   * The evidence is not symmetric with tool output: dropping earlier reasoning
   * lost 9-23pp of fully correct answers on HotpotQA across four models
   * (arXiv 2611.10982) and costs 1.7-1.9x more when the server reuses generated
   * state. On Claude models with preserved thinking, a client-side edit to an
   * earlier turn can invalidate the thinking blocks of every later turn (400, or
   * a silent server-side drop). On Gemini, thought signatures are required for
   * function calling. So `auto` removes reasoning only where the wire protocol
   * treats it as optional replay data.
   */
  reasoning: "auto" | "off" | "drop";
  /**
   * Stop eliding a (tool, target) pair once the agent re-calls it: a re-fetch is
   * how the agent pays for a mask it needed, and repeating one is a signal to
   * leave that target alone.
   */
  refetchBackoff: boolean;
  /**
   * Require an economic reason to move the horizon, not just elapsed messages.
   *
   * Every horizon move rewrites the prompt prefix, and cache reads are ~10x
   * cheaper than cache writes. Removing old observations saved 19-36% at flat
   * pricing and *cost* 38-116% more with a 10x cache discount (arXiv 2611.22238);
   * with 9,400 runs, 0 of 42 masking configurations was cheaper cache-aware
   * (arXiv 2610.35496). So the cut advances only when the reads saved on the
   * stale tail over the remaining horizon exceed one rewrite of the prefix.
   */
  gate: boolean;
  /**
   * Window pressure overrides the gate: above this % of the window, trimming
   * happens regardless of economics, because the alternative is compaction.
   */
  pressureBypassPercent: number;
  economics: { horizonTurns: number; cacheReadRatio: number; cacheWriteRatio: number };
  /** Cap on the share of the request one projection step may remove. */
  maxSavingsFraction: number;
  /** Skip projection entirely below this many messages. */
  minMessages: number;
}

export const DEFAULT_POLICY: ProjectionPolicy = {
  mode: "report",
  preserveMessages: 24,
  batchMessages: 24,
  argsExtraMessages: 12,
  argsMaxStringChars: 400,
  resultHeadChars: 600,
  resultTailChars: 200,
  preserveArgTools: ["edit", "write", "patch", "apply_patch"],
  preserveResultTools: ["edit", "write", "patch", "apply_patch", "context_lookup", "context_expand", "context_show_entry", "parent_lookup", "ask_user", "memory_write"],
  elideResultImages: true,
  reasoning: "auto",
  refetchBackoff: true,
  gate: true,
  pressureBypassPercent: 65,
  economics: { horizonTurns: 30, cacheReadRatio: 0.1, cacheWriteRatio: 1.25 },
  maxSavingsFraction: 0.35,
  minMessages: 8,
};

/** Marker shared by every elision. Its presence makes projection idempotent. */
export const ELISION_MARKER = "[context projection]";

/** Stable across calls so that counts do not invalidate the request prefix. */
export const PROJECTION_NOTICE = `${ELISION_MARKER} Older reasoning, tool arguments, or tool results ` +
  "may be shortened or omitted in this request, not in the session record. " +
  "Do not infer missing details or repeat an action just to recover its output. " +
  "Use session recovery or a fresh read-only check when exact evidence matters.";

// ── estimation ────────────────────────────────────────────────────────────

/** Text token estimate used throughout this analysis: chars/4. */
export function estimateTokens(value: unknown): number {
  return Math.ceil(estimateChars(value) / 4);
}

function estimateChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + estimateChars(item), 0);
  if (value && typeof value === "object") {
    let sum = 0;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      sum += key.length + estimateChars((value as Record<string, unknown>)[key]);
    }
    return sum;
  }
  if (value === null || value === undefined) return 0;
  return String(value).length;
}

/**
 * Screenshots are billed by pixel geometry, not by base64 length, so length/4 is
 * off by two orders of magnitude. Read the dimensions from the header instead.
 * `w*h/750` is Anthropic's resized-pixel approximation and a fair common
 * denominator; unreadable headers fall back to a mid-size image.
 */
export function imageTokens(base64: string): number {
  let width = 0;
  let height = 0;
  try {
    const head = Buffer.from(base64.slice(0, 8192), "base64");
    if (head.length >= 24 && head[0] === 0x89 && head[1] === 0x50) {
      width = head.readUInt32BE(16);
      height = head.readUInt32BE(20);
    } else if (head.length > 4 && head[0] === 0xff && head[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < head.length) {
        if (head[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = head[offset + 1];
        const length = head.readUInt16BE(offset + 2);
        const isFrameHeader =
          marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isFrameHeader) {
          height = head.readUInt16BE(offset + 5);
          width = head.readUInt16BE(offset + 7);
          break;
        }
        offset += 2 + length;
      }
    }
  } catch {
    return DEFAULT_IMAGE_TOKENS;
  }
  if (width <= 0 || height <= 0) return DEFAULT_IMAGE_TOKENS;
  return Math.ceil((width * height) / 750);
}

const DEFAULT_IMAGE_TOKENS = 1500;

// ── structure ─────────────────────────────────────────────────────────────

type AnyMessage = Record<string, unknown> & { role?: string; content?: unknown };

export function blocksOf(message: AnyMessage): Record<string, unknown>[] {
  return Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
}

function isUserBoundary(message: AnyMessage): boolean {
  const role = message.role;
  return role === "user" || role === "compactionSummary" || role === "branchSummary";
}

/**
 * Turn numbers per message. A turn starts at a user/summary message; tool
 * results and assistant blocks belong to the turn that produced them. Reported
 * for diagnostics only: horizons are measured in messages (see `preserveMessages`).
 */
export function turnIndexByMessage(messages: readonly AnyMessage[]): number[] {
  let turn = -1;
  return messages.map((message) => {
    if (isUserBoundary(message)) turn += 1;
    return turn < 0 ? 0 : turn;
  });
}

export function kindOf(message: AnyMessage, block: Record<string, unknown>): string {
  const type = block.type;
  if (type === "image") return "image";
  if (message.role === "toolResult") return "toolOutput";
  if (type === "thinking") return "reasoning";
  if (type === "toolCall") return "toolArgs";
  if (type === "text") return message.role === "user" ? "userText" : "assistantText";
  return "other";
}

export function blockTokens(message: AnyMessage, block: Record<string, unknown>): number {
  if (block.type === "image" && typeof block.data === "string") return imageTokens(block.data);
  if (message.role === "toolResult" && block.type !== "text") return 0;
  return estimateTokens(block);
}

export interface ProjectionStats {
  reasoningDropped: number;
  imagesElided: number;
  argsTruncated: number;
  resultsElided: number;
}

export interface ProjectionReport extends ProjectionStats {
  changed: boolean;
  messageCount: number;
  tokensBefore: number;
  tokensAfter: number;
  savedTokens: number;
  savedFraction: number;
  byKind: Record<string, { before: number; after: number }>;
  /** (tool, target) pairs this projection elided, for re-fetch backoff. */
  elidedKeys: string[];
  skipped: "off" | "too-small" | "gated" | null;
  /** Present in report/off modes: what an unlimited projection would free. */
  uncappedFreed: number;
}

/**
 * Wire protocols where earlier reasoning is optional replay data rather than
 * required state, with the reason:
 *
 * - `openai-completions`: `reasoning_content` from previous turns is not part of
 *   the conversation contract (DeepSeek's own guidance is not to send it back);
 *   local OpenAI-compatible servers ignore it.
 * - `openai-responses` / `-codex-` / `azure-`: reasoning items are optional input
 *   items; omitting an older one only drops that chain of thought.
 *
 * Everything else keeps its reasoning: `anthropic-messages` binds a thinking
 * block to the prefix that preceded it (edit an earlier turn and every later
 * signature fails the check), `google-*` requires thought signatures to carry
 * function calls, and `mistral-`/`bedrock-` have no documented rule.
 */
export const DROPPABLE_REASONING_APIS: readonly string[] = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
];

/** Effective reasoning rule for one request. */
export function resolveReasoningMode(
  policyReasoning: ProjectionPolicy["reasoning"],
  api: string | undefined,
): "drop" | "off" {
  if (policyReasoning === "off" || policyReasoning === "drop") return policyReasoning;
  return api !== undefined && DROPPABLE_REASONING_APIS.includes(api) ? "drop" : "off";
}

/** Identity of a tool call target, used for elision and re-fetch backoff. */
export function toolKey(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return `${name}|`;
  const target = args.path ?? args.file_path ?? args.url ?? args.command ?? args.query ?? args.pattern;
  return `${name}|${typeof target === "string" ? target.slice(0, 200) : ""}`;
}

/**
 * Nadir's batching rule, adapted: advance the cut only when the cache reads
 * saved on the stale tail over the remaining horizon beat one prefix rewrite.
 */
export function shouldAdvance(
  freedTokens: number,
  stableTokens: number,
  economics: { horizonTurns: number; cacheReadRatio: number; cacheWriteRatio: number },
): boolean {
  if (freedTokens <= 0) return false;
  const keepCost = freedTokens * economics.cacheReadRatio * economics.horizonTurns;
  const rewriteCost = stableTokens * economics.cacheWriteRatio;
  return keepCost > rewriteCost;
}

/** Oldest message index that stays untouched, quantized to whole batches. */
export function horizonCut(messageCount: number, policy: ProjectionPolicy): number {
  const boundary = messageCount - policy.preserveMessages;
  if (boundary <= 0) return 0;
  return Math.floor(boundary / policy.batchMessages) * policy.batchMessages;
}

// ── degradation ───────────────────────────────────────────────────────────

/** Truncate long strings inside an argument object without changing their type. */
export function truncateArgs(value: unknown, maxChars: number): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (value.length <= maxChars || value.includes(ELISION_MARKER)) return { value, changed: false };
    const elided = value.length - maxChars;
    return { value: `${value.slice(0, maxChars)}… ${ELISION_MARKER} ${elided} chars elided`, changed: true };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = truncateArgs(item, maxChars);
      changed ||= result.changed;
      return result.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const result = truncateArgs(item, maxChars);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { value: changed ? next : value, changed };
  }
  return { value, changed: false };
}

/** Human-readable target of a tool call, for the restore hint. */
export function describeTarget(callArgs: Record<string, unknown> | undefined): string {
  if (!callArgs) return "";
  const path = callArgs.path ?? callArgs.file_path ?? callArgs.url;
  if (typeof path === "string") return ` ${path}`;
  const command = callArgs.command ?? callArgs.query ?? callArgs.pattern;
  if (typeof command === "string") return ` \`${command.slice(0, 120)}${command.length > 120 ? "…" : ""}\``;
  return "";
}

export function elideResult(
  text: string,
  toolName: string,
  callArgs: Record<string, unknown> | undefined,
  policy: ProjectionPolicy,
): string | null {
  const head = Math.max(0, policy.resultHeadChars);
  const tail = Math.max(0, policy.resultTailChars);
  if (text.length <= head + tail || text.includes(ELISION_MARKER)) return null;
  const lines = text.split("\n").length;
  const restored = `original result of \`${toolName}${describeTarget(callArgs)}\` remains in the session`;
  return [
    text.slice(0, head),
    `${ELISION_MARKER} ${lines} lines / ${text.length} chars elided mid-result; ${restored}.`,
    tail > 0 ? text.slice(-tail) : "",
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

export interface ProjectedContext {
  messages: AnyMessage[];
  report: ProjectionReport;
}

/** Pure projection: new objects only where something changed; input untouched. */
export function projectMessages(
  input: readonly AnyMessage[],
  policy: ProjectionPolicy = DEFAULT_POLICY,
  disabled: ReadonlySet<string> = new Set(),
): ProjectedContext {
  const byKind: Record<string, { before: number; after: number }> = {};
  let total = 0;
  for (const message of input) {
    const blocks = blocksOf(message);
    if (blocks.length === 0) {
      const tokens = estimateTokens(message.content);
      byKind.other = byKind.other ?? { before: 0, after: 0 };
      byKind.other.before += tokens;
      byKind.other.after += tokens;
      total += tokens;
      continue;
    }
    for (const block of blocks) {
      const kind = kindOf(message, block);
      const tokens = blockTokens(message, block);
      byKind[kind] = byKind[kind] ?? { before: 0, after: 0 };
      byKind[kind].before += tokens;
      byKind[kind].after += tokens;
      total += tokens;
    }
  }

  const report: ProjectionReport = {
    reasoningDropped: 0,
    imagesElided: 0,
    argsTruncated: 0,
    resultsElided: 0,
    changed: false,
    messageCount: input.length,
    tokensBefore: total,
    tokensAfter: total,
    savedTokens: 0,
    savedFraction: 0,
    byKind,
    elidedKeys: [],
    skipped: null,
    uncappedFreed: 0,
  };
  if (policy.mode === "off") {
    report.skipped = "off";
    return { messages: input as AnyMessage[], report };
  }
  if (input.length < policy.minMessages) {
    report.skipped = "too-small";
    return { messages: input as AnyMessage[], report };
  }

  // Coarse, monotone horizon: everything older than `cut` may be degraded. The
  // cut only moves when the message count crosses a whole batch, so a long
  // session rewrites its prefix once per batch instead of once per request.
  const cut = horizonCut(input.length, policy);
  if (cut <= 0) return { messages: input as AnyMessage[], report };

  // toolCallId -> arguments, so elided content can name its restoring call.
  const callArgs = new Map<string, Record<string, unknown>>();
  for (const message of input) {
    for (const block of blocksOf(message)) {
      if (block.type === "toolCall" && typeof block.id === "string") {
        callArgs.set(block.id, (block.arguments ?? {}) as Record<string, unknown>);
      }
    }
  }

  const dry = degrade(input, policy, cut, callArgs, Number.POSITIVE_INFINITY, disabled);
  report.uncappedFreed = dry.freed;
  const stable = Math.max(0, total - dry.freed);
  const gated = policy.gate && !shouldAdvance(dry.freed, stable, policy.economics);
  if (gated) {
    report.skipped = "gated";
    return { messages: input as AnyMessage[], report };
  }

  const applied =
    dry.freed <= policy.maxSavingsFraction * total
      ? dry
      : degrade(input, policy, cut, callArgs, policy.maxSavingsFraction * total, disabled);

  Object.assign(report, applied.stats);
  report.elidedKeys = applied.elidedKeys;
  report.changed = applied.changed;
  report.tokensAfter = total - applied.freed;
  report.savedTokens = report.tokensBefore - report.tokensAfter;
  report.savedFraction = total > 0 ? applied.freed / total : 0;
  for (const [kind, freed] of Object.entries(applied.freedByKind)) {
    byKind[kind] = byKind[kind] ?? { before: 0, after: 0 };
    byKind[kind].after -= freed;
  }
  // Report mode measures the same projection but hands back the original list:
  // the measurement is the product, the transform is not applied.
  return { messages: policy.mode === "report" ? (input as AnyMessage[]) : applied.messages, report };
}

interface DegradeResult {
  messages: AnyMessage[];
  changed: boolean;
  freed: number;
  freedByKind: Record<string, number>;
  stats: ProjectionStats;
  elidedKeys: string[];
}

/** The degradation pass. Pure: reads `input`, never mutates it. */
function degrade(
  input: readonly AnyMessage[],
  policy: ProjectionPolicy,
  cut: number,
  callArgs: Map<string, Record<string, unknown>>,
  budget: number,
  disabled: ReadonlySet<string>,
): DegradeResult {
  const stats: ProjectionStats = { reasoningDropped: 0, imagesElided: 0, argsTruncated: 0, resultsElided: 0 };
  const freedByKind: Record<string, number> = {};
  const elidedKeys: string[] = [];
  const out: AnyMessage[] = [];
  let freed = 0;
  let changed = false;

  const charge = (kind: string, before: number, after: number): number => {
    const gain = before - after;
    if (gain <= 0) return 0;
    if (freed + gain > budget) return 0;
    freed += gain;
    freedByKind[kind] = (freedByKind[kind] ?? 0) + gain;
    return gain;
  };

  const total = input.length;
  for (let index = 0; index < input.length; index += 1) {
    const message = input[index];
    if (index >= cut) {
      out.push(message);
      continue;
    }
    const age = total - 1 - index;
    const blocks = blocksOf(message);
    if (blocks.length === 0) {
      out.push(message);
      continue;
    }

    let messageChanged = false;
    const nextBlocks: Record<string, unknown>[] = [];

    for (const block of blocks) {
      const kind = kindOf(message, block);

      // Reasoning is removed whole, never signature-stripped: providers reject a
      // thinking block whose signature was altered. Off by default (see policy).
      if (kind === "reasoning" && policy.reasoning === "drop") {
        if (charge("reasoning", blockTokens(message, block), 0) > 0) {
          stats.reasoningDropped += 1;
          messageChanged = true;
          continue;
        }
      }

      // Arguments record what was run, so they age out later than observations.
      if (kind === "toolArgs" && age >= policy.preserveMessages + policy.argsExtraMessages) {
        const name = typeof block.name === "string" ? block.name : "";
        const args = (block.arguments ?? {}) as Record<string, unknown>;
        const skip = policy.preserveArgTools.includes(name) || (policy.refetchBackoff && disabled.has(toolKey(name, args)));
        if (!skip) {
          const before = blockTokens(message, block);
          const truncated = truncateArgs(args, policy.argsMaxStringChars);
          if (truncated.changed) {
            const candidate = { ...block, arguments: truncated.value };
            if (charge("toolArgs", before, estimateTokens(candidate)) > 0) {
              stats.argsTruncated += 1;
              elidedKeys.push(toolKey(name, args));
              messageChanged = true;
              nextBlocks.push(candidate);
              continue;
            }
          }
        }
      }

      if (kind === "toolOutput") {
        const name = typeof message.toolName === "string" ? message.toolName : "";
        const key = toolKey(name, callArgs.get(message.toolCallId as string));
        const text = typeof block.text === "string" ? block.text : null;
        const skip = policy.preserveResultTools.includes(name) || (policy.refetchBackoff && disabled.has(key));
        if (text !== null && !skip) {
          const elided = elideResult(text, name, callArgs.get(message.toolCallId as string), policy);
          if (elided !== null) {
            const before = blockTokens(message, block);
            const candidate = { ...block, text: elided };
            if (charge("toolOutput", before, estimateTokens(candidate)) > 0) {
              stats.resultsElided += 1;
              elidedKeys.push(key);
              messageChanged = true;
              nextBlocks.push(candidate);
              continue;
            }
          }
        }
      }

      // Stale screenshots inside tool results are re-readable with `read`.
      // Images attached by the user are left alone by policy.
      if (kind === "image" && policy.elideResultImages && message.role === "toolResult") {
        const name = typeof message.toolName === "string" ? message.toolName : "";
        const key = toolKey(name, callArgs.get(message.toolCallId as string));
        if (policy.preserveResultTools.includes(name) || (policy.refetchBackoff && disabled.has(key))) {
          nextBlocks.push(block);
          continue;
        }
        const before = blockTokens(message, block);
        const mime = typeof block.mimeType === "string" ? block.mimeType : "image";
        const candidate = {
          type: "text",
          text: `${ELISION_MARKER} screenshot elided (${mime}, ~${before} tokens); original remains in the session.`,
        };
        if (charge("image", before, estimateTokens(candidate)) > 0) {
          stats.imagesElided += 1;
          elidedKeys.push(key);
          messageChanged = true;
          nextBlocks.push(candidate);
          continue;
        }
      }

      nextBlocks.push(block);
    }

    if (messageChanged) changed = true;
    out.push(messageChanged ? { ...message, content: nextBlocks } : message);
  }

  return { messages: out, changed, freed, freedByKind, stats, elidedKeys };
}
