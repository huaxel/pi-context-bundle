// Adapted from huaxel/pi-context-projection @ 190e0b19d8d36f4b1ab6a9cc0e1375a081e4ebe3.
// Copyright (c) 2026 Juan Benjumea, MIT (see LICENSE).
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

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
  /** Keep replay unless a caller has explicitly verified that dropping it is safe. */
  reasoning: "off" | "drop";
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
  /** Cap on the share of the eligible prefix that projection may remove. */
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
  preserveResultTools: [
    "edit", "write", "patch", "apply_patch", "ask_user", "memory_write",
    "context_lookup", "context_expand", "context_list_entries", "context_search", "context_show_entry", "parent_lookup",
  ],
  elideResultImages: true,
  reasoning: "off",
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
export const PROJECTION_NOTICE = `${ELISION_MARKER} Older tool arguments or tool results ` +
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
  /** Potential savings at the candidate horizon before applying the cap. */
  uncappedFreed: number;
  /** Effective horizon cut used when projecting (0 when skipped). */
  appliedCut: number;
}

/** Request formats where tool output projection is supported. */
export const PROJECTABLE_APIS: readonly string[] = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
];

/** Identity of a tool call target, used for elision and re-fetch backoff. */
export function toolKey(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!name || !args) return undefined;
  for (const field of ["path", "file_path", "url", "command", "query", "pattern"]) {
    const target = args[field];
    if (typeof target !== "string" || !target.length) continue;
    if (target.length <= 200) return JSON.stringify([name, field, target]);
    // A separate tuple shape distinguishes a hashed long value from a short
    // literal. Hash JS code units so even unpaired surrogates stay distinct.
    return JSON.stringify([name, field, "sha256", createHash("sha256").update(target, "utf16le").digest("hex")]);
  }
  return undefined;
}

type CachePrices = { input: number; cacheRead: number; cacheWrite: number };

/**
 * Normalize catalog prices to ordinary input within each tier. The request's
 * billed tier is not known here, so favor the cheapest relative reads and the
 * most expensive relative writes across tiers. A zero write price does not
 * make rewriting free: the replacement still costs ordinary input to ingest.
 */
export function projectionEconomics(
  cost?: CachePrices & { tiers?: readonly CachePrices[] },
): ProjectionPolicy["economics"] {
  const fallback = DEFAULT_POLICY.economics;
  if (!cost) return fallback;
  let cacheReadRatio = 1;
  let cacheWriteRatio = 1;
  for (const { input, cacheRead, cacheWrite } of [cost, ...(cost.tiers ?? [])]) {
    if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(cacheRead) || cacheRead < 0
      || !Number.isFinite(cacheWrite) || cacheWrite < 0) return fallback;
    const readRatio = cacheRead / input;
    const writeRatio = cacheWrite / input;
    if (!Number.isFinite(readRatio) || !Number.isFinite(writeRatio)) return fallback;
    cacheReadRatio = Math.min(cacheReadRatio, readRatio);
    cacheWriteRatio = Math.max(cacheWriteRatio, writeRatio);
  }
  return { horizonTurns: fallback.horizonTurns, cacheReadRatio, cacheWriteRatio };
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
    const entries = Object.entries(value).map(([key, item]) => {
      const result = truncateArgs(item, maxChars);
      changed ||= result.changed;
      return [key, result.value] as const;
    });
    // Define own data properties instead of invoking setters on the prototype.
    return { value: changed ? Object.fromEntries(entries) : value, changed };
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
  maxRemovedChars: number,
): { text: string; uncappedText: string } | null {
  const head = Math.max(0, policy.resultHeadChars);
  const tail = Math.max(0, policy.resultTailChars);
  if (text.length <= head + tail || text.includes(ELISION_MARKER)) return null;
  const lines = text.split("\n").length;
  const restored = `original result of \`${toolName}${describeTarget(callArgs)}\` remains in the session`;
  const notice = `${ELISION_MARKER} middle shortened (original: ${lines} lines / ${text.length} chars); ${restored}.`;
  const lowSurrogateAt = (index: number) => {
    const code = text.charCodeAt(index);
    return code >= 0xdc00 && code <= 0xdfff;
  };
  const tailStart = text.length - tail;
  const suffix = text.slice(tailStart - Number(lowSurrogateAt(tailStart)));
  const render = (end: number) => [text.slice(0, end + Number(lowSurrogateAt(end))), notice, suffix]
    .filter((part) => part.length > 0).join("\n");
  const uncappedText = render(head);
  // Keep more of the prefix if the full shortening would exceed the budget.
  // Base the additional prefix on rendered length, including the marker.
  const extra = Math.max(0, text.length - uncappedText.length - maxRemovedChars);
  const shortened = !extra ? uncappedText : maxRemovedChars > 0 ? render(head + Number(lowSurrogateAt(head)) + extra) : text;
  return { text: shortened, uncappedText };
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
  previousCut = 0,
): ProjectedContext {
  const byKind: Record<string, { before: number; after: number }> = {};
  const messageTokens: number[] = [];
  let total = 0;
  for (const message of input) {
    const blocks = blocksOf(message);
    let msgTotal = 0;
    if (blocks.length === 0) {
      const tokens = estimateTokens(message.content);
      byKind.other = byKind.other ?? { before: 0, after: 0 };
      byKind.other.before += tokens;
      byKind.other.after += tokens;
      msgTotal += tokens;
    } else {
      for (const block of blocks) {
        const kind = kindOf(message, block);
        const tokens = blockTokens(message, block);
        byKind[kind] = byKind[kind] ?? { before: 0, after: 0 };
        byKind[kind].before += tokens;
        byKind[kind].after += tokens;
        msgTotal += tokens;
      }
    }
    messageTokens.push(msgTotal);
    total += msgTotal;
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
    appliedCut: 0,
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

  const floorCut = Math.max(0, Math.min(previousCut, cut));
  const atCut = (boundary: number) => {
    // Use only eligible prefix tokens so tail growth does not change the cap.
    let prefixTokens = 0;
    for (let index = 0; index < boundary; index += 1) prefixTokens += messageTokens[index];
    return degrade(input, policy, boundary, callArgs, policy.maxSavingsFraction * prefixTokens, disabled);
  };
  let effectiveCut = cut;
  let applied = atCut(cut);
  report.uncappedFreed = applied.uncappedFreed;
  if (policy.gate && cut > floorCut) {
    const previous = floorCut > 0 ? atCut(floorCut) : undefined;
    const noticeTokens = estimateTokens(PROJECTION_NOTICE);
    const net = Math.max(0, applied.freed - noticeTokens);
    const previousNet = Math.max(0, (previous?.freed ?? 0) - noticeTokens);
    if (!shouldAdvance(net - previousNet, total - net, policy.economics)) {
      if (!previous) {
        report.skipped = "gated";
        return { messages: input as AnyMessage[], report };
      }
      effectiveCut = floorCut;
      applied = previous;
    }
  }

  Object.assign(report, applied.stats);
  report.elidedKeys = applied.elidedKeys;
  report.changed = applied.changed;
  report.appliedCut = applied.changed ? effectiveCut : floorCut;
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
  uncappedFreed: number;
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
  const backedOff = (key: string | undefined) => policy.refetchBackoff && key !== undefined && disabled.has(key);
  const remember = (key: string | undefined) => { if (key !== undefined) elidedKeys.push(key); };
  const out: AnyMessage[] = [];
  let freed = 0;
  let uncappedFreed = 0;
  let changed = false;

  const charge = (kind: string, before: number, after: number, uncappedAfter = after): number => {
    uncappedFreed += Math.max(0, before - uncappedAfter);
    const gain = before - after;
    if (gain <= 0 || freed + gain > budget) return 0;
    freed += gain;
    freedByKind[kind] = (freedByKind[kind] ?? 0) + gain;
    return gain;
  };

  // Quantize argument truncation to the batch cut so consecutive requests in
  // the same batch keep a byte-identical prefix.
  const argsCut = Math.max(0, cut - policy.argsExtraMessages);
  for (let index = 0; index < input.length; index += 1) {
    const message = input[index];
    if (index >= cut) {
      out.push(message);
      continue;
    }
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
      if (kind === "toolArgs" && index < argsCut) {
        const name = typeof block.name === "string" ? block.name : "";
        const args = (block.arguments ?? {}) as Record<string, unknown>;
        const key = toolKey(name, args);
        const skip = policy.preserveArgTools.includes(name) || backedOff(key);
        if (!skip) {
          const before = blockTokens(message, block);
          const truncated = truncateArgs(args, policy.argsMaxStringChars);
          if (truncated.changed) {
            const candidate = { ...block, arguments: truncated.value };
            if (charge("toolArgs", before, estimateTokens(candidate)) > 0) {
              stats.argsTruncated += 1;
              remember(key);
              messageChanged = true;
              nextBlocks.push(candidate);
              continue;
            }
          }
        }
      }

      if (kind === "toolOutput") {
        const name = typeof message.toolName === "string" ? message.toolName : "";
        const args = callArgs.get(message.toolCallId as string);
        const key = toolKey(name, args);
        const text = typeof block.text === "string" ? block.text : null;
        const skip = policy.preserveResultTools.includes(name) || backedOff(key);
        if (text !== null && !skip) {
          // chars/4 is the same estimate used by blockTokens and estimateTokens.
          const elided = elideResult(text, name, args, policy, 4 * Math.floor(budget - freed));
          if (elided !== null) {
            const before = blockTokens(message, block);
            const candidate = { ...block, text: elided.text };
            const uncappedAfter = estimateTokens({ ...block, text: elided.uncappedText });
            if (charge("toolOutput", before, estimateTokens(candidate), uncappedAfter) > 0) {
              stats.resultsElided += 1;
              remember(key);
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
        if (policy.preserveResultTools.includes(name) || backedOff(key)) {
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
          remember(key);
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

  return { messages: out, changed, freed, uncappedFreed, freedByKind, stats, elidedKeys };
}
