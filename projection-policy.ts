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
   * Replace an old result whose exact target was called again later with a
   * one-line stub.
   *
   * A newer call on the same (tool, target) pair is usually inside the retained
   * tail, so its result carries the evidence the older one holds; dropping the
   * stale duplicate is the cheapest saving available. An older read of a file
   * that was re-read, or a previous run of the command that was re-run, is
   * superseded by definition.
   */
  elideSuperseded: boolean;
  /**
   * Replace an old read result with a stub when a later edit or write changed
   * the same path. The snapshot was current when read and is stale now; a
   * one-line stub that names the later change is truthful and cheaper than
   * sending the old file again (CORVUS, arXiv 2607.22711).
   */
  elideStaleReads: boolean;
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
   * Above this % of the window, pending explicit model folds and scopes commit
   * even when the cache is warm. Automatic projection does not bypass the gate.
   */
  foldPressureCommitPercent: number;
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
    "projection_state", "projection_fold",
  ],
  elideResultImages: true,
  reasoning: "off",
  refetchBackoff: true,
  elideSuperseded: true,
  elideStaleReads: true,
  gate: true,
  foldPressureCommitPercent: 65,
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
  "`projection_state` lists what this request omits, and `projection_unfold` returns an omitted " +
  "result verbatim; use a fresh read-only check when current evidence matters.";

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
  /** Old results replaced by a stub because the same target was called again. */
  resultsSuperseded: number;
  /** Old read results replaced by a stub because a later write changed the file. */
  resultsStale: number;
}

/** One old item projection shortened, for the local inspector. */
export interface ElidedItem {
  tool: string;
  /** Target as recorded in the call, trimmed; empty when the call had none. */
  target: string;
  /** Estimated tokens this item stops sending. */
  tokens: number;
  superseded: boolean;
}

/**
 * One old result whose original text left the request, so the model can ask for
 * it back instead of re-running the tool. `id` is the tool-call id, which the
 * session keeps: the record is not edited, only this request is.
 */
export interface ArchivedResult {
  id: string;
  tool: string;
  /** Target as recorded in the call, trimmed; empty when the call had none. */
  target: string;
  /** Estimated tokens of the original result. */
  tokens: number;
  superseded: boolean;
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
  /** Old results that left the request, for bounded model-side recovery. */
  archived: ArchivedResult[];
  /** Largest individual savings, largest first, for the local inspector. */
  offenders: ElidedItem[];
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

/** Canonical file path identity shared by stale-read, superseded, and refetch keys. */
function normalizePathTarget(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/** Identity of a tool call target, used for elision and re-fetch backoff. */
/** File path a tool call reads or mutates, when it names one. */
export function pathTarget(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const path = args.path ?? args.file_path;
  if (typeof path !== "string" || !path.length) return undefined;
  return normalizePathTarget(path);
}

export function toolKey(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!name || !args) return undefined;
  for (const field of ["path", "file_path", "url", "command", "query", "pattern"]) {
    const target = args[field];
    if (typeof target !== "string" || !target.length) continue;
    const normalized = field === "path" || field === "file_path" ? normalizePathTarget(target) : target;
    if (normalized.length <= 200) return JSON.stringify([name, field, normalized]);
    // A separate tuple shape distinguishes a hashed long value from a short
    // literal. Hash JS code units so even unpaired surrogates stay distinct.
    return JSON.stringify([name, field, "sha256", createHash("sha256").update(normalized, "utf16le").digest("hex")]);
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

/**
 * Lines that mark the informative end of a shell or test run. A tail of fixed
 * characters usually starts in the middle of that block, which is exactly the
 * material a head-only shortening is meant to preserve.
 */
const FAILURE_TAIL = /(\berror\b|\bfailed\b|\bfailure\b|✖|✗|\bFAIL(?:ED|ING)?\b|panic:|Traceback|\bassertion\b)/i;

/**
 * Where the retained tail starts. The final line stays whole, and when the
 * closing paragraph reports a failure the paragraph is kept from its start,
 * bounded by the head so the two never overlap.
 */
function tailStartIndex(text: string, tail: number, head: number): number {
  if (tail <= 0) return text.length;
  const raw = Math.max(0, text.length - tail);
  // Align to the enclosing line only when that line is short enough to matter;
  // minified or single-line logs keep the plain character tail.
  const lineStart = text.lastIndexOf("\n", raw - 1) + 1;
  const start = Math.max(head, lineStart >= raw - 200 ? lineStart : raw);
  let paragraph = start;
  const cap = 2000;
  const floor = Math.max(head, start - cap);
  while (paragraph > floor) {
    const end = paragraph - 1;
    const begin = text.lastIndexOf("\n", end - 1) + 1;
    if (text.slice(begin, end).trim() === "") break;
    paragraph = begin;
  }
  // A single long line folds straight past the cap. Keeping it would return the
  // whole result plus the notice, which is a request that grows, so reject it.
  const withinCap = start - paragraph <= cap;
  return paragraph < start && withinCap && FAILURE_TAIL.test(text.slice(paragraph)) ? paragraph : start;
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
  const tailStart = tailStartIndex(text, tail, head);
  const suffixStart = tailStart - Number(lowSurrogateAt(tailStart));
  const suffix = text.slice(suffixStart);
  // The kept prefix never runs into the kept suffix, so no character appears twice.
  const render = (end: number) => {
    const stop = Math.min(suffixStart, end + Number(lowSurrogateAt(end)));
    return [text.slice(0, stop), notice, suffix].filter((part) => part.length > 0).join("\n");
  };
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

/** True when a call's identifiable target matches a user-pinned source. */
export function isPinnedTarget(
  name: string,
  args: Record<string, unknown> | undefined,
  pins: readonly string[],
): boolean {
  if (!pins.length || !args) return false;
  const key = toolKey(name, args);
  for (const pin of pins) {
    if (!pin) continue;
    if (pin === key) return true;
    for (const field of ["path", "file_path", "url", "command", "query", "pattern"]) {
      const target = args[field];
      if (typeof target === "string" && target.includes(pin)) return true;
    }
  }
  return false;
}

/** Pure projection: new objects only where something changed; input untouched. */
export function projectMessages(
  input: readonly AnyMessage[],
  policy: ProjectionPolicy = DEFAULT_POLICY,
  disabled: ReadonlySet<string> = new Set(),
  previousCut = 0,
  pinnedTargets: readonly string[] = [],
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
    resultsSuperseded: 0,
    resultsStale: 0,
    changed: false,
    messageCount: input.length,
    tokensBefore: total,
    tokensAfter: total,
    savedTokens: 0,
    savedFraction: 0,
    byKind,
    elidedKeys: [],
    archived: [],
    offenders: [],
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
  // (tool, target) -> index of the newest call, so an older result on the same
  // target can be recognized as superseded by one inside the retained tail.
  const lastCallIndex = new Map<string, number>();
  // path -> latest call that changed the file, so an older read is recognized
  // as a stale snapshot. The newer contents may not be in the request at all.
  const lastWriteByPath = new Map<string, { index: number; tool: string }>();
  for (const [index, message] of input.entries()) {
    for (const block of blocksOf(message)) {
      if (block.type !== "toolCall") continue;
      const name = typeof block.name === "string" ? block.name : "";
      const args = (block.arguments ?? {}) as Record<string, unknown>;
      if (typeof block.id === "string") callArgs.set(block.id, args);
      const key = toolKey(name, args);
      if (key !== undefined) lastCallIndex.set(key, index);
      if (policy.preserveArgTools.includes(name)) {
        const path = pathTarget(args);
        if (path !== undefined) lastWriteByPath.set(path, { index, tool: name });
      }
    }
  }

  const floorCut = Math.max(0, Math.min(previousCut, cut));
  const atCut = (boundary: number) => {
    // Use only eligible prefix tokens so tail growth does not change the cap.
    let prefixTokens = 0;
    for (let index = 0; index < boundary; index += 1) prefixTokens += messageTokens[index];
    return degrade(
      input, policy, boundary, callArgs, policy.maxSavingsFraction * prefixTokens,
      disabled, pinnedTargets, lastCallIndex, lastWriteByPath,
    );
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
  report.archived = applied.archived;
  report.offenders = [...applied.offenders].sort((a, b) => b.tokens - a.tokens).slice(0, 8);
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
  archived: ArchivedResult[];
  offenders: ElidedItem[];
}

/** The degradation pass. Pure: reads `input`, never mutates it. */
function degrade(
  input: readonly AnyMessage[],
  policy: ProjectionPolicy,
  cut: number,
  callArgs: Map<string, Record<string, unknown>>,
  budget: number,
  disabled: ReadonlySet<string>,
  pinnedTargets: readonly string[],
  lastCallIndex: ReadonlyMap<string, number>,
  lastWriteByPath: ReadonlyMap<string, { index: number; tool: string }>,
): DegradeResult {
  const stats: ProjectionStats = {
    reasoningDropped: 0, imagesElided: 0, argsTruncated: 0, resultsElided: 0, resultsSuperseded: 0, resultsStale: 0,
  };
  const freedByKind: Record<string, number> = {};
  const elidedKeys: string[] = [];
  const offenders: ElidedItem[] = [];
  const backedOff = (key: string | undefined) => policy.refetchBackoff && key !== undefined && disabled.has(key);
  const remember = (key: string | undefined) => { if (key !== undefined) elidedKeys.push(key); };
  const note = (name: string, args: Record<string, unknown> | undefined, tokens: number, superseded: boolean) => {
    if (tokens > 0) offenders.push({ tool: name || "unknown", target: describeTarget(args).trim(), tokens, superseded });
  };
  // One handle per result, so a result shortened in two blocks stays one entry.
  const archivedById = new Map<string, ArchivedResult>();
  const archive = (message: AnyMessage, name: string, args: Record<string, unknown> | undefined, tokens: number, superseded: boolean) => {
    const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
    if (id.length === 0 || tokens <= 0) return;
    const previous = archivedById.get(id);
    archivedById.set(id, {
      id,
      tool: name || "unknown",
      target: describeTarget(args).trim(),
      tokens: tokens + (previous?.tokens ?? 0),
      superseded: superseded || (previous?.superseded ?? false),
    });
  };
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
        const skip = policy.preserveArgTools.includes(name) || backedOff(key)
          || isPinnedTarget(name, args, pinnedTargets);
        if (!skip) {
          const before = blockTokens(message, block);
          const truncated = truncateArgs(args, policy.argsMaxStringChars);
          if (truncated.changed) {
            const candidate = { ...block, arguments: truncated.value };
            const gain = charge("toolArgs", before, estimateTokens(candidate));
            if (gain > 0) {
              stats.argsTruncated += 1;
              note(name, args, gain, false);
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
        const skip = policy.preserveResultTools.includes(name) || backedOff(key)
          || isPinnedTarget(name, args, pinnedTargets);
        if (text !== null && !skip) {
          // A newer call on the same target already carries the evidence this
          // result holds, and that newer result stays in the retained tail.
          const newestCall = key === undefined || !policy.elideSuperseded ? undefined : lastCallIndex.get(key);
          if (newestCall !== undefined && newestCall > index && !text.includes(ELISION_MARKER)) {
            const before = blockTokens(message, block);
            const lines = text.split("\n").length;
            const candidate = {
              ...block,
              text: `${ELISION_MARKER} superseded (${lines} lines / ${text.length} chars): `
                + `\`${name}${describeTarget(args)}\` was called again later in this session`
                + " and that newer result is kept verbatim; the original remains in the session.",
            };
            const supersededGain = before - estimateTokens(candidate);
            // Pre-check the cap so a stub that does not fit leaves the possible
            // head/tail saving as the item measured against the budget.
            if (supersededGain > 0 && freed + supersededGain <= budget) {
              charge("toolOutput", before, estimateTokens(candidate));
              stats.resultsSuperseded += 1;
              note(name, args, supersededGain, true);
              archive(message, name, args, supersededGain, true);
              remember(key);
              messageChanged = true;
              nextBlocks.push(candidate);
              continue;
            }
          }
          // A read taken before a later edit or write of the same path is a
          // stale snapshot: the file changed after this result was produced.
          const stalePath = policy.elideStaleReads && name === "read" ? pathTarget(args) : undefined;
          const mutation = stalePath === undefined ? undefined : lastWriteByPath.get(stalePath);
          if (mutation !== undefined && mutation.index > index && !text.includes(ELISION_MARKER)) {
            const before = blockTokens(message, block);
            const lines = text.split("\n").length;
            const candidate = {
              ...block,
              text: `${ELISION_MARKER} stale read (${lines} lines / ${text.length} chars): `
                + `\`${name}${describeTarget(args)}\` was read before \`${mutation.tool}${describeTarget({ path: stalePath })}\` `
                + "changed that file later in this session; read it again for current contents. "
                + "The original remains in the session.",
            };
            const staleGain = before - estimateTokens(candidate);
            if (staleGain > 0 && freed + staleGain <= budget) {
              charge("toolOutput", before, estimateTokens(candidate));
              stats.resultsStale += 1;
              note(name, args, staleGain, true);
              archive(message, name, args, staleGain, true);
              remember(key);
              messageChanged = true;
              nextBlocks.push(candidate);
              continue;
            }
          }
          // chars/4 is the same estimate used by blockTokens and estimateTokens.
          const elided = elideResult(text, name, args, policy, 4 * Math.floor(budget - freed));
          if (elided !== null) {
            const before = blockTokens(message, block);
            const candidate = { ...block, text: elided.text };
            const uncappedAfter = estimateTokens({ ...block, text: elided.uncappedText });
            const gain = charge("toolOutput", before, estimateTokens(candidate), uncappedAfter);
            if (gain > 0) {
              stats.resultsElided += 1;
              note(name, args, gain, false);
              archive(message, name, args, gain, false);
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
        const resultArgs = callArgs.get(message.toolCallId as string);
        if (policy.preserveResultTools.includes(name) || backedOff(key)
          || isPinnedTarget(name, resultArgs, pinnedTargets)) {
          nextBlocks.push(block);
          continue;
        }
        const before = blockTokens(message, block);
        const mime = typeof block.mimeType === "string" ? block.mimeType : "image";
        const candidate = {
          type: "text",
          text: `${ELISION_MARKER} screenshot elided (${mime}, ~${before} tokens); original remains in the session.`,
        };
        const gain = charge("image", before, estimateTokens(candidate));
        if (gain > 0) {
          stats.imagesElided += 1;
          remember(key);
          note(name, resultArgs, gain, key !== undefined && (lastCallIndex.get(key) ?? -1) > index);
          archive(message, name, resultArgs, gain, false);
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

  return { messages: out, changed, freed, uncappedFreed, freedByKind, stats, elidedKeys, archived: [...archivedById.values()], offenders };
}
