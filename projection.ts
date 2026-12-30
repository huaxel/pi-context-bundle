import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_POLICY, ELISION_MARKER, PROJECTABLE_APIS, describeTarget, estimateTokens,
  isPinnedTarget, projectMessages, projectionEconomics, PROJECTION_NOTICE, toolKey,
  type ArchivedResult, type ElidedItem, type ProjectionMode, type ProjectionReport,
} from "./projection-policy.ts";
import { activeCompaction, hasExplicitFidelity, isNativeCodexCheckpoint } from "./transparent-compact.ts";

/** Old results kept verbatim for model-side recovery. In memory, per session. */
interface ArchivedOriginal extends ArchivedResult {
  /** Stable label shown by `projection_state`; never appears in the request. */
  serial: number;
  text: string;
  /** True when this entry exists only because of a model fold or scope. */
  foldOnly?: boolean;
}

/** Authoritative model fold state, independent of the bounded recovery archive. */
interface FoldState {
  id: string;
  serial: number;
  tool: string;
  target: string;
  tokens: number;
  textLength: number;
  /**
   * The model's own one-line finding that is active in requests, whatever the
   * result's age.
   */
  note?: string;
  /**
   * A replacement note waiting for a cheap moment to enter the request. A new
   * fold starts here while `note` is unset; a refold of a committed fold keeps
   * its active `note` until this commits, so a warm cached prefix never grows
   * back to the original result. Rewriting a warm prefix costs more than
   * leaving it cached, so pending notes wait for a cold turn, window pressure,
   * or a batch boundary (ReFold, arXiv 2610.07863; Contexture, arXiv 2611.26980).
   */
  pendingNote?: string;
}
const ARCHIVE_ENTRIES = 48;
const ARCHIVE_CHARS = 4_000_000;
/** Bounded slice size: one unfold call returns at most this many characters. */
const UNFOLD_CHARS = 24_000;

/**
 * Bands for the optional request gauge. A model cannot read its own headroom
 * from the prompt, and without a stated budget it economizes far too early:
 * arXiv 2611.34147 §6 measures first compaction at 29-40% of budget for models
 * given no timing guidance, against ~84% with it, and about 8 accuracy points
 * lost at 128K and above. Below the silent band a line every turn is noise.
 */
const GAUGE_SILENT_BELOW = 50;
const GAUGE_PRESSURE_AT = 75;

/** Bounded model-managed working notes carried in every request and handoff. */
const NOTE_KINDS = ["fact", "dead_end", "decision", "open"] as const;
const MAX_NOTES = 10;
const MAX_NOTE_CHARS = 200;
interface WorkingNote { kind: string; text: string; }

/** Match labels the way a model would retype them: no quoting, single spaces. */
function normalizeQuery(text: string): string {
  return text.replace(/[`"'\\]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

// Pinned Transparent Compact 0.13.5 stores explicit fidelity in a checkpoint
// or a later filter revision. Those user choices take precedence over elision.
function protectedCheckpoint(ctx: ExtensionContext): boolean {
  const compaction = activeCompaction(ctx.sessionManager.getBranch());
  return compaction !== undefined
    && (isNativeCodexCheckpoint(compaction.checkpoint) || hasExplicitFidelity(compaction));
}

export default function projection(pi: ExtensionAPI) {
  let mode: ProjectionMode = "report";
  let last: { report: ProjectionReport; applied: boolean; netSavings: number } | undefined;
  let blocked: string | undefined;
  let appliedCut = 0;
  const elided = new Set<string>();
  const refetched = new Set<string>();
  const seenCalls = new Set<string>();
  const pins = new Set<string>();
  // Originals of results that left the request. In memory only and bounded: the
  // session keeps every result, so this is a recovery cache, not a second record.
  const archive = new Map<string, ArchivedOriginal>();
  let archiveChars = 0;
  // Authoritative fold notes survive archive eviction: a warm cached prefix
  // must never revert to an original result because its recovery cache aged out.
  const folds = new Map<string, FoldState>();
  let nextSerial = 0;
  // Open subtask scopes, innermost last. A scope remembers the tool-call id
  // that opened it so closing can find the span it covers in the conversation.
  const scopes: { openCallId: string; goal: string }[] = [];
  // Short flat ledger of findings, dead ends, decisions, and open questions.
  // Appended at the end of the request, so the cached prefix stays untouched.
  const notes: WorkingNote[] = [];
  // The last request as Pi built it, before folds or projection. Folds resolve
  // targets against this view, which always holds the session's full originals.
  let lastConversation: readonly Record<string, unknown>[] = [];
  // Off by default like the rest of the request-shaping features. When on, the
  // request ends with one line stating the remaining budget and how to work at
  // that pressure; it appends at the end, so it leaves the cached prefix alone.
  let gaugeOn = false;
  // What the provider actually billed while this mode was active. In memory
  // only: nothing about usage is written to the session or to disk.
  const observed = { responses: 0, input: 0, cacheRead: 0, cacheWrite: 0, lastCacheRead: 0, trimmed: 0, gated: 0, refetched: 0 };
  function clearReport() {
    last = undefined;
    blocked = undefined;
  }
  function resetHistory() {
    clearReport();
    appliedCut = 0;
    elided.clear();
    refetched.clear();
    seenCalls.clear();
    archive.clear();
    archiveChars = 0;
    folds.clear();
    nextSerial = 0;
    scopes.length = 0;
    lastConversation = [];
    Object.assign(observed, { responses: 0, input: 0, cacheRead: 0, cacheWrite: 0, lastCacheRead: 0, trimmed: 0, gated: 0, refetched: 0 });
  }
  pi.on("session_start", () => { mode = "report"; resetHistory(); pins.clear(); gaugeOn = false; notes.length = 0; });
  pi.on("session_tree", () => { resetHistory(); pins.clear(); notes.length = 0; });
  pi.on("session_compact", resetHistory);
  pi.on("model_select", resetHistory);

  // The provider's own usage report for the response to the last measured
  // request. Cache reads are the only ground truth about whether the gate's
  // predicted savings survive a rewrite, so keep counting them in memory.
  pi.on("message_end", ({ message }) => {
    if (!last || message.role !== "assistant") return;
    const usage = message.usage;
    if (!usage) return;
    observed.responses += 1;
    observed.input += usage.input ?? 0;
    observed.cacheRead += usage.cacheRead ?? 0;
    observed.cacheWrite += usage.cacheWrite ?? 0;
    observed.lastCacheRead = usage.cacheRead ?? 0;
  });

  function describeOffenders(items: readonly ElidedItem[], limit = 4): string {
    return items.slice(0, limit).map((item) => {
      const target = item.target ? ` ${item.target}` : "";
      const superseded = item.superseded ? " (superseded)" : "";
      return `${item.tool}${target}${superseded} ~${item.tokens.toLocaleString("en-US")}`;
    }).join("; ");
  }

  /**
   * One line of local counters. A response count without a cache share says
   * nothing (the provider reported no usage), so the line stays hidden then.
   */
  function observedLine(): string[] {
    const prompt = observed.input + observed.cacheRead + observed.cacheWrite;
    const share = observed.responses > 0 && prompt > 0 ? Math.round((observed.cacheRead / prompt) * 100) : undefined;
    const parts: string[] = [];
    if (observed.trimmed > 0) parts.push(`~${observed.trimmed.toLocaleString("en-US")} estimated tokens trimmed`);
    if (observed.gated > 0) parts.push(`${observed.gated} gated`);
    if (observed.refetched > 0) parts.push(`${observed.refetched} refetched`);
    if (share !== undefined) parts.push(`cache read ${share}% of prompt tokens over ${observed.responses} responses`);
    if (cachingObserved() === "none") parts.push("no cache observed, gate relaxed");
    return parts.length ? [`Session: ${parts.join(" · ")}.`] : [];
  }

  /** Plain text of a stored result message, without its images. */
  function resultText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
        parts.push(String((block as { text?: unknown }).text ?? ""));
      }
    }
    return parts.join("\n");
  }

  function serialFor(id: string): number {
    const existing = archive.get(id)?.serial ?? folds.get(id)?.serial;
    if (existing !== undefined) return existing;
    nextSerial += 1;
    return nextSerial;
  }

  function evictArchive() {
    while (archive.size > ARCHIVE_ENTRIES || archiveChars > ARCHIVE_CHARS) {
      const oldest = archive.keys().next();
      if (oldest.done) break;
      const dropped = archive.get(oldest.value);
      archive.delete(oldest.value);
      archiveChars -= dropped?.text.length ?? 0;
    }
  }

  function label(item: ArchivedOriginal | FoldState): string {
    const fold = folds.get(item.id);
    const target = item.target ? ` ${item.target}` : "";
    const superseded = "superseded" in item && item.superseded ? " (superseded)" : "";
    const pending = fold?.pendingNote !== undefined;
    const folded = fold?.note ? (pending ? " [folded, update pending]" : " [folded]") : (pending ? " [fold pending]" : "");
    return `#${item.serial} ${item.tool}${target} ~${item.tokens.toLocaleString("en-US")}${superseded}${folded}`;
  }

  /**
   * Keep the originals of the results this request left out, so the model can
   * restore one verbatim instead of re-running a tool whose output it had.
   */
  function recordArchive(archived: readonly ArchivedResult[], conversation: readonly Record<string, unknown>[]) {
    if (archived.length === 0) return;
    const results = new Map<string, unknown>();
    for (const message of conversation) {
      if (message.role === "toolResult" && typeof message.toolCallId === "string") {
        results.set(message.toolCallId, message.content);
      }
    }
    for (const item of archived) {
      const text = resultText(results.get(item.id));
      if (text.length === 0) continue;
      const previous = archive.get(item.id);
      const serial = serialFor(item.id);
      if (previous) archiveChars -= previous.text.length;
      archive.delete(item.id);
      archive.set(item.id, { ...item, serial, text, foldOnly: previous?.foldOnly ?? false });
      archiveChars += text.length;
    }
    evictArchive();
  }

  /**
   * The model's own view of its context. A model cannot read block sizes,
   * recency, or remaining budget from the prompt, so it cannot judge whether to
   * re-read, pin, or hand off; this reports exactly that, and nothing else.
   */
  function stateText(ctx: ExtensionContext): string {
    const lines: string[] = [];
    const usage = ctx.getContextUsage();
    const window = usage && typeof usage.tokens === "number" && typeof usage.contextWindow === "number" && usage.contextWindow > 0
      ? `; retained history ~${usage.tokens.toLocaleString("en-US")} of ${usage.contextWindow.toLocaleString("en-US")} tokens `
        + `(${Math.round(usage.percent ?? 0)}%), system prompt and tool definitions excluded`
      : "";
    lines.push(`Request projection: ${mode}${window}.`);
    if (mode === "off") {
      lines.push("Nothing is omitted from requests, and the saved session is never edited.");
      return lines.join("\n");
    }
    if (blocked) {
      lines.push(`Last request: kept whole (${blocked}).`);
    } else if (!last) {
      lines.push("No request measured in this mode yet.");
    } else {
      const { report, applied, netSavings } = last;
      const counts = `${report.argsTruncated} arguments, ${report.resultsElided} results, `
        + `${report.resultsSuperseded} superseded results, ${report.resultsStale} stale reads, ${report.imagesElided} images`;
      if (report.skipped === "gated") {
        lines.push("Last request: kept whole; rewriting the prefix would cost more cache than it saves at this window pressure.");
      } else if (report.skipped === "too-small") {
        lines.push("Last request: kept whole; the conversation is too short to project.");
      } else if (netSavings <= 0) {
        lines.push("Last request: nothing eligible was omitted.");
      } else {
        lines.push(`Last request: ${applied ? "omitted" : "would omit"} `
          + `~${netSavings.toLocaleString("en-US")} estimated tokens (${counts}).`);
      }
    }
    if (archive.size > 0) {
      const entries = [...archive.values()];
      const shown = entries.slice(-6).map(label).join("; ");
      const more = entries.length > 6 ? ` and ${entries.length - 6} older` : "";
      lines.push(`Omitted results, from projection or your own folds, restorable verbatim (${archive.size}): ${shown}${more}. `
        + "Call projection_unfold with one label.");
    } else if ((last?.report.archived.length ?? 0) > 0) {
      lines.push(`${last?.report.archived.length} old results would be restorable once projection applies; none is omitted yet.`);
    }
    const uncached = [...folds.values()].filter((fold) => !archive.has(fold.id));
    if (uncached.length > 0) {
      const shown = uncached.slice(-6).map(label).join("; ");
      const more = uncached.length > 6 ? ` and ${uncached.length - 6} older` : "";
      lines.push(`Folded results whose originals are no longer cached (${uncached.length}): ${shown}${more}; re-read the source if needed.`);
    }
    if (pins.size > 0) lines.push(`Pinned targets, never omitted: ${[...pins].join(", ")}.`);
    if (scopes.length > 0) {
      lines.push(`Open scope: ${scopes.map((scope) => `"${scope.goal}"`).join(" > ")}; `
        + "close it with projection_scope action \"close\" and a one-line result.");
    }
    if (notes.length > 0) {
      lines.push(`Working notes (${notes.length}): ${notes.map((note, index) => `${index + 1}. [${note.kind}] ${note.text}`).join(" ")}`);
    }
    lines.push(...observedLine());
    lines.push("Kept verbatim regardless: the newest messages, edits and writes, pinned targets, and any target this session re-called after it was shortened.");
    const text = lines.join("\n");
    return text.length <= 1800 ? text : `${text.slice(0, 1800)}…`;
  }

  function foldStub(fold: FoldState): string {
    const restore = archive.has(fold.id)
      ? `projection_unfold #${fold.serial} restores it`
      : "original is no longer cached; re-read it if needed";
    return `${ELISION_MARKER} folded to note: "${fold.note}" `
      + `(original ${fold.textLength} chars; ${restore})`;
  }

  /**
   * Provider caching evidence from this session's observed responses. Catalog
   * price ratios are only meaningful when the provider actually serves cached
   * prefixes; two responses with no cache reads or writes mean this session is
   * billed at flat input, where rewriting the prefix carries no cache penalty.
   */
  function cachingObserved(): "unknown" | "none" | "warm" {
    if (observed.responses < 2) return "unknown";
    const prompt = observed.input + observed.cacheRead + observed.cacheWrite;
    if (prompt <= 0) return "unknown";
    if (observed.cacheRead > 0) return "warm";
    if (observed.cacheWrite > 0) return "unknown";
    return "none";
  }

  function pendingFoldCount(): number {
    let count = 0;
    for (const fold of folds.values()) if (fold.pendingNote !== undefined) count += 1;
    return count;
  }

  /** Let pending folds rewrite the prefix now. Returns how many were committed. */
  function commitPendingFolds(): number {
    let count = 0;
    for (const fold of folds.values()) {
      if (fold.pendingNote !== undefined) {
        fold.note = fold.pendingNote;
        fold.pendingNote = undefined;
        count += 1;
      }
    }
    return count;
  }

  /**
   * A fold invalidates the cached prefix from its result onward, so it waits
   * unless rewriting the prefix costs nothing: the provider reported no cache
   * read for the last response, or high window pressure commits regardless.
   * Batch-boundary commits are decided after projection, only when projection
   * actually advanced the applied cut.
   */
  function shouldCommitFolds(usage: ReturnType<ExtensionContext["getContextUsage"]>): boolean {
    if (pendingFoldCount() === 0) return false;
    if (observed.responses === 0 || observed.lastCacheRead === 0) return true;
    return typeof usage?.percent === "number" && usage.percent >= DEFAULT_POLICY.pressureBypassPercent;
  }

  /**
   * Replace folded results with the model's own note. This runs before
   * projection, so a note is never re-elided and the projection report counts
   * only what projection itself removes.
   */
  function applyFolds(input: readonly Record<string, unknown>[]): { messages: Record<string, unknown>[]; changed: boolean } {
    if (folds.size === 0) return { messages: input as Record<string, unknown>[], changed: false };
    let changed = false;
    const output = input.map((message) => {
      if (message.role !== "toolResult" || typeof message.toolCallId !== "string") return message;
      const fold = folds.get(message.toolCallId);
      if (!fold?.note) return message;
      changed = true;
      return { ...message, content: [{ type: "text", text: foldStub(fold) }] };
    });
    return changed ? { messages: output, changed } : { messages: input as Record<string, unknown>[], changed };
  }

  interface ResultRef {
    id: string;
    tool: string;
    args: Record<string, unknown> | undefined;
    /** Target as recorded in the call, trimmed; empty when the call had none. */
    target: string;
    text: string;
  }

  /** Every tool result in a request, with the arguments of the call that made it. */
  function resultRefs(conversation: readonly Record<string, unknown>[]): ResultRef[] {
    const argsById = new Map<string, Record<string, unknown> | undefined>();
    for (const message of conversation) {
      const blocks = Array.isArray(message.content) ? message.content as Record<string, unknown>[] : [];
      for (const block of blocks) {
        if (block.type === "toolCall" && typeof block.id === "string") {
          argsById.set(block.id, (block.arguments ?? undefined) as Record<string, unknown> | undefined);
        }
      }
    }
    const refs: ResultRef[] = [];
    for (const message of conversation) {
      if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
      const args = argsById.get(message.toolCallId);
      refs.push({
        id: message.toolCallId,
        tool: typeof message.toolName === "string" ? message.toolName : "unknown",
        args,
        target: describeTarget(args).trim(),
        text: resultText(message.content),
      });
    }
    return refs;
  }

  type ResultLookup =
    | { kind: "one"; ref: ResultRef }
    | { kind: "many"; refs: ResultRef[] }
    | { kind: "none" };

  function resolveResult(target: string, refs: readonly ResultRef[]): ResultLookup {
    const query = target.trim();
    if (query.length === 0) return { kind: "none" };
    const serial = /^#?(\d+)$/.exec(query);
    if (serial) {
      const entry = [...archive.values()].find((item) => item.serial === Number(serial[1]));
      const ref = entry === undefined ? undefined : refs.find((item) => item.id === entry.id);
      return ref ? { kind: "one", ref } : { kind: "none" };
    }
    const exact = refs.find((item) => item.id === query);
    if (exact) return { kind: "one", ref: exact };
    const needle = normalizeQuery(query);
    if (needle.length === 0) return { kind: "none" };
    const matches = refs.filter((item) => normalizeQuery(`${item.tool} ${item.target}`).includes(needle));
    if (matches.length === 1) return { kind: "one", ref: matches[0] };
    if (matches.length > 1) return { kind: "many", refs: matches };
    return { kind: "none" };
  }

  /**
   * One line about the remaining window, appended at the end of the request.
   * Pi's estimate excludes the system prompt and tool definitions, so the line
   * says so; it states how to work at this pressure rather than telling the
   * model to compact, because compaction stays owned by Transparent Compact.
   */
  function gaugeLine(usage: ReturnType<ExtensionContext["getContextUsage"]>, applying: boolean): string | undefined {
    if (!gaugeOn || !usage || typeof usage.percent !== "number") return undefined;
    if (usage.percent < GAUGE_SILENT_BELOW) return undefined;
    const source = "Pi estimate; system prompt and tool definitions excluded";
    if (usage.percent >= GAUGE_PRESSURE_AT) {
      const recovering = applying ? " Old results are shortened here; projection_unfold restores one verbatim." : "";
      return `<context-gauge> ${Math.round(usage.percent)}% of the window in use (${source}). `
        + "Near the limit: restore or pin evidence instead of re-reading it, keep verification steps, and "
        + `expect a compaction or restart if usage keeps rising.${recovering}</context-gauge>`;
    }
    return `<context-gauge> ${Math.round(usage.percent)}% of the window in use (${source}). `
      + "Room remains: work at full depth rather than shortening your reasoning, verification, or output "
      + "to save context.</context-gauge>";
  }

  type ArchivedLookup =
    | { kind: "one"; entry: ArchivedOriginal }
    | { kind: "many"; entries: ArchivedOriginal[] }
    | { kind: "none" };

  function findArchived(target: string): ArchivedLookup {
    const query = target.trim();
    if (query.length === 0) return { kind: "none" };
    const serial = /^#?(\d+)$/.exec(query);
    if (serial) {
      const wanted = Number(serial[1]);
      const entry = [...archive.values()].find((item) => item.serial === wanted);
      return entry ? { kind: "one", entry } : { kind: "none" };
    }
    const exact = archive.get(query);
    if (exact) return { kind: "one", entry: exact };
    // Labels render targets in backticks; strip quoting so a query typed from
    // memory ("bash npm test") matches a label copied with punctuation.
    const needle = normalizeQuery(query);
    if (needle.length === 0) return { kind: "none" };
    const matches = [...archive.values()].filter((item) => {
      return normalizeQuery(`${item.tool} ${item.target}`).includes(needle);
    });
    if (matches.length === 1) return { kind: "one", entry: matches[0] };
    if (matches.length > 1) return { kind: "many", entries: matches };
    return { kind: "none" };
  }

  function inspect(): string[] {
    const heading = `Request projection: ${mode === "report" ? "report only" : mode}.`;
    const controls = [
      "/context projection apply|report|off|preview|commit|pin|unpin · /context gauge on|off",
    ];
    const pinLines = pins.size ? [`Pinned targets: ${[...pins].join(", ")}`] : [];
    const statusLines: string[] = [];
    if (gaugeOn) statusLines.push("Gauge: on.");
    const pending = pendingFoldCount();
    if (pending > 0) statusLines.push(`Pending folds: ${pending} (commit with /context projection commit).`);
    if (scopes.length > 0) statusLines.push(`Open scopes: ${scopes.map((scope) => `"${scope.goal}"`).join(" > ")}.`);
    if (notes.length > 0) statusLines.push(`Working notes: ${notes.length}.`);
    const header = [heading, ...pinLines, ...statusLines];
    if (mode === "off") return [...header, ...observedLine(), ...controls];
    if (blocked) return [...header, ...observedLine(), `Last request: skipped (${blocked}).`, ...controls];
    if (!last) return [...header, ...observedLine(), "No request measured in this mode yet.", ...controls];
    const { report, applied, netSavings } = last;
    const summary = report.skipped === "gated" ? "below the cache-cost threshold"
      : report.skipped === "too-small" ? "conversation too short to project"
      : netSavings <= 0 ? "no eligible savings after the recent-message and savings limits"
      : `${applied ? "removed" : "could omit"} ~${netSavings.toLocaleString("en-US")} estimated message tokens (including the notice cost)`;
    const counts = netSavings > 0
      ? [`${report.reasoningDropped} reasoning blocks, ${report.argsTruncated} tool arguments, `
        + `${report.resultsElided} tool results, ${report.resultsSuperseded} superseded results, `
        + `${report.resultsStale} stale reads, ${report.imagesElided} images.`]
      : [];
    const largest = netSavings > 0 && report.offenders.length
      ? [`Largest: ${describeOffenders(report.offenders)}.`] : [];
    return [...header, `Last request: ${summary}.`, ...counts, ...largest,
      ...observedLine(), "Projection does not change the saved session.", ...controls];
  }

  /**
   * A one-line account of what the last measured request would omit. Report mode
   * measures without trimming, so this describes the next apply-mode request.
   */
  function preview(): string | undefined {
    if (!last) return undefined;
    const { report, applied, netSavings } = last;
    if (report.skipped === "gated") return "Projection preview: the next request stays whole (below the cache-cost threshold).";
    if (report.skipped === "too-small") return "Projection preview: the conversation is too short to project.";
    if (netSavings <= 0 || !report.offenders.length) return "Projection preview: nothing eligible would be omitted.";
    const counts = `${report.argsTruncated} tool arguments, ${report.resultsElided} tool results, `
      + `${report.resultsSuperseded} superseded results, ${report.resultsStale} stale reads, ${report.imagesElided} images`;
    return `Projection preview: would omit ~${netSavings.toLocaleString("en-US")} estimated tokens `
      + `(${counts}). Largest: ${describeOffenders(report.offenders, 3)}.`
      + (applied ? " Apply mode already omitted these on the last request." : "");
  }

  function notesText(): string | undefined {
    if (notes.length === 0) return undefined;
    return `<working-notes>\n${notes.map((note, index) => `${index + 1}. [${note.kind}] ${note.text}`).join("\n")}\n</working-notes>`;
  }

  /** Markdown section appended to a reviewed restart handoff draft. */
  function ledgerSection(): string | undefined {
    if (notes.length === 0) return undefined;
    return ["## Working notes", ...notes.map((note) => `- [${note.kind}] ${note.text}`)].join("\n");
  }

  function foldBlockReason(ctx: ExtensionContext): string | undefined {
    if (mode === "off") return "Request projection is off for this session; use /context projection report or apply before folding.";
    const api = ctx.model?.api;
    if (api === undefined || !PROJECTABLE_APIS.includes(api)) {
      return "This request format cannot safely rewrite an earlier tool result, so folds and scopes are unavailable.";
    }
    if (protectedCheckpoint(ctx)) {
      return "The active checkpoint has explicit retention choices or opaque provider state, so folds and scopes are unavailable.";
    }
    return undefined;
  }

  pi.on("context_with_system", (event, ctx) => {
    // Folds resolve against the view Pi built from the session, which always
    // holds originals; the folded view is what projection and the model see.
    lastConversation = event.messages as unknown as Record<string, unknown>[];
    const usage = ctx.getContextUsage();
    const api = ctx.model?.api;
    const projectableApi = api !== undefined && PROJECTABLE_APIS.includes(api);
    const checkpointProtected = protectedCheckpoint(ctx);
    const foldsAllowed = mode !== "off" && projectableApi && !checkpointProtected;
    if (foldsAllowed && shouldCommitFolds(usage)) commitPendingFolds();
    let folded = foldsAllowed
      ? applyFolds(lastConversation)
      : { messages: lastConversation as Record<string, unknown>[], changed: false };
    let messages = folded.messages as unknown as typeof event.messages;
    const gauge = gaugeLine(usage, mode === "apply");
    const workingNotes = notesText();
    // The gauge and working notes are independent of projection: they survive
    // off, blocked, and gated requests. Both append, so the cached prefix is
    // untouched.
    const trailing = [gauge, workingNotes]
      .filter((text): text is string => text !== undefined)
      .map((text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }));
    const finish = <T>(list: T[]): T[] => trailing.length === 0 ? list
      : [...list, ...trailing as unknown as T[]];
    const untouched = () => !folded.changed && trailing.length === 0;
    if (mode === "off") return untouched() ? undefined : { messages: finish(messages) };
    clearReport();
    // Run after Transparent Compact so the estimate describes the same view
    // projection can edit. Preserve every prompt/tool patch in its position.
    // A resumed transcript can start with conversation and only acquire a
    // system patch later. Add the notice to the first existing system message
    // in place, rather than moving its prompt or tool declarations earlier.
    const noticeIndex = messages.findIndex((message) => message.role === "system");
    const noticeHost = messages[noticeIndex];
    // Conservative allowlist: retaining thinking blocks alone does not make
    // rewriting their preceding context safe on signed protocols. Anthropic
    // Messages stays out: models with preserved thinking bind each thinking
    // block signature to the exact system prompt, tools, and earlier messages,
    // so rewriting old content or adding the notice trips a 400 prefix check.
    if (!projectableApi) {
      blocked = "no supported request format";
      return untouched() ? undefined : { messages: finish(messages) };
    }
    if (noticeHost?.role !== "system") {
      blocked = "no system prompt to carry the required projection notice";
      return untouched() ? undefined : { messages: finish(messages) };
    }
    if (checkpointProtected) {
      blocked = "checkpoint has explicit retention choices or opaque provider state";
      return untouched() ? undefined : { messages: finish(messages) };
    }
    const policy = {
      ...DEFAULT_POLICY, mode,
      economics: projectionEconomics(ctx.model?.cost),
      gate: cachingObserved() !== "none"
        && !(typeof usage?.percent === "number" && usage.percent >= DEFAULT_POLICY.pressureBypassPercent),
    };
    const conversation = messages.filter((message) => message.role !== "system");
    // A repeat already present in an earlier request cannot be a reaction to
    // elision. Observe IDs before recording this request's newly elided keys.
    if (mode === "apply") {
      for (const message of conversation) {
        if (message.role !== "assistant") continue;
        for (const block of message.content) {
          if (block.type !== "toolCall" || seenCalls.has(block.id)) continue;
          seenCalls.add(block.id);
          const key = toolKey(block.name, block.arguments);
          if (key === undefined || !elided.has(key) || refetched.has(key)) continue;
          refetched.add(key);
          observed.refetched += 1;
        }
      }
    }
    const project = () => projectMessages(
      messages.filter((message) => message.role !== "system") as unknown as Parameters<typeof projectMessages>[0],
      policy,
      refetched,
      appliedCut,
      [...pins],
    );
    let { messages: projected, report } = project();
    const wouldApply = (result: typeof report) =>
      mode === "apply" && result.changed && Math.max(0, result.savedTokens - estimateTokens(PROJECTION_NOTICE)) > 0;
    // A pending fold may ride a batch-boundary rewrite only when projection
    // actually advanced the applied cut; a gated request must not commit it.
    if (foldsAllowed && pendingFoldCount() > 0 && wouldApply(report) && report.appliedCut > appliedCut) {
      commitPendingFolds();
      folded = applyFolds(lastConversation);
      messages = folded.messages as unknown as typeof event.messages;
      ({ messages: projected, report } = project());
    }
    const netSavings = Math.max(0, report.savedTokens - estimateTokens(PROJECTION_NOTICE));
    const applied = mode === "apply" && report.changed && netSavings > 0;
    last = { report, applied, netSavings };
    if (report.skipped === "gated") observed.gated += 1;
    if (applied) observed.trimmed += netSavings;
    if (!applied) return untouched() ? undefined : { messages: finish(messages) };
    appliedCut = Math.max(appliedCut, report.appliedCut);
    for (const key of report.elidedKeys) elided.add(key);
    recordArchive(report.archived, conversation as unknown as Record<string, unknown>[]);
    let next = 0;
    const output = messages.map((message, index) => {
      if (index === noticeIndex) return {
        ...noticeHost,
        sections: { ...noticeHost.sections, "context-bundle-projection": PROJECTION_NOTICE },
      };
      return message.role === "system" ? message : projected[next++] as unknown as (typeof messages)[number];
    });
    return { messages: finish(output) };
  });

  function normalizePin(text: string) {
    return text.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  }

  pi.registerTool({
    name: "projection_state",
    label: "Context state",
    description: "Report this session's projection state: window use, what the last request omitted, restorable results, pins, and working notes. Call before re-reading or re-running something that may already be in context. Read-only.",
    promptSnippet: "Inspect what projection omits and which omitted results are restorable",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return { content: [{ type: "text", text: stateText(ctx) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "projection_unfold",
    label: "Restore omitted result",
    description: "Return one shortened or omitted tool result verbatim, addressed by its projection_state label (#3), call id, or tool/target substring. Prefer it to re-running slow or side-effecting commands; long results paginate with a cursor. Never edits the session.",
    promptSnippet: "Restore an omitted tool result verbatim by label, call id, or tool/target substring",
    parameters: Type.Object({
      target: Type.String({
        minLength: 1,
        maxLength: 200,
        description: "A `projection_state` label (#3), a tool-call id, or a substring of the tool name and target, such as `read src/app.ts`.",
      }),
      cursor: Type.Optional(Type.String({
        description: "Continuation cursor returned by a paginated response.",
      })),
    }),
    async execute(_toolCallId, params) {
      if (archive.size === 0) {
        return { content: [{ type: "text", text: "Nothing has been omitted in this session yet, so no original is stored. A fresh read-only check gives current contents." }], details: undefined };
      }
      const found = findArchived(params.target);
      if (found.kind === "none") {
        const available = [...archive.values()].slice(-8).map(label).join("; ");
        return { content: [{ type: "text", text: `No omitted result matches "${params.target}". Restorable: ${available}.` }], details: undefined };
      }
      if (found.kind === "many") {
        const candidates = found.entries.slice(0, 6).map(label).join("; ");
        return { content: [{ type: "text", text: `"${params.target}" matches ${found.entries.length} omitted results: ${candidates}. Repeat the call with one label.` }], details: undefined };
      }
      const entry = found.entry;
      const fold = folds.get(entry.id);
      const hadNote = fold?.note !== undefined || fold?.pendingNote !== undefined;
      folds.delete(entry.id);
      if (entry.foldOnly) {
        archiveChars -= entry.text.length;
        archive.delete(entry.id);
      }
      const body = entry.text;
      const cursor = Number(params.cursor ?? "");
      const start = Number.isInteger(cursor) && cursor > 0 && cursor < body.length ? cursor : 0;
      const end = Math.min(body.length, start + UNFOLD_CHARS);
      const header = `[projection unfold] ${label(entry)}: original ${body.length} chars, `
        + `${entry.tokens.toLocaleString("en-US")} estimated tokens`
        + (hadNote ? " (fold removed)" : "");
      const footer = end < body.length
        ? `\n\n[chars ${start}-${end} of ${body.length}; repeat with cursor "${end}" for the rest]`
        : "";
      return { content: [{ type: "text", text: `${header}\n${body.slice(start, end)}${footer}` }], details: undefined };
    },
  });

  pi.registerTool({
    name: "projection_note",
    label: "Manage working notes",
    description: "Manage a bounded session ledger (up to 10 notes of 200 chars) appended to each request and the next reviewed /restart draft. action add (kind: fact, dead_end, decision, open; text), remove (1-based index), or list. For findings, decisions, dead ends, and open questions. Never edits the session.",
    promptSnippet: "Record, remove, or list short working notes carried into requests and restarts",
    parameters: Type.Object({
      action: Type.String({ minLength: 1, maxLength: 6, description: "Either \"add\", \"remove\", or \"list\"." }),
      kind: Type.Optional(Type.String({
        minLength: 1,
        maxLength: 20,
        description: "Note kind for add: fact, dead_end, decision, or open.",
      })),
      text: Type.Optional(Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Note text for add, at most 200 characters.",
      })),
      index: Type.Optional(Type.Number({ description: "1-based note index for remove." })),
    }),
    async execute(_toolCallId, params) {
      const action = params.action.trim().toLowerCase();
      if (action === "list") {
        const text = notes.length === 0 ? "Working notes: none."
          : `Working notes (${notes.length}):\n${notes.map((note, index) => `${index + 1}. [${note.kind}] ${note.text}`).join("\n")}`;
        return { content: [{ type: "text", text }], details: undefined };
      }
      if (action === "remove") {
        const index = params.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 1 || index > notes.length) {
          return { content: [{ type: "text", text: `No working note at index ${index ?? "missing"}. Use projection_note action "list" to see entries.` }], details: undefined };
        }
        const [removed] = notes.splice(index - 1, 1);
        return { content: [{ type: "text", text: `Removed note ${index} [${removed.kind}]: ${removed.text}. Remaining: ${notes.length}.` }], details: undefined };
      }
      if (action !== "add") {
        return { content: [{ type: "text", text: "projection_note action must be \"add\", \"remove\", or \"list\"." }], details: undefined };
      }
      const kind = (params.kind ?? "").trim().toLowerCase();
      if (!(NOTE_KINDS as readonly string[]).includes(kind)) {
        return { content: [{ type: "text", text: `projection_note kind must be one of: ${NOTE_KINDS.join(", ")}.` }], details: undefined };
      }
      const text = normalizePin(params.text ?? "");
      if (text.length === 0 || text.length > MAX_NOTE_CHARS) {
        return { content: [{ type: "text", text: `A working note must be 1 to ${MAX_NOTE_CHARS} characters.` }], details: undefined };
      }
      if (notes.some((note) => note.kind === kind && note.text === text)) {
        return { content: [{ type: "text", text: `Already noted [${kind}]: ${text}.` }], details: undefined };
      }
      if (notes.length >= MAX_NOTES) {
        return { content: [{ type: "text", text: `Working notes are full (${MAX_NOTES}). Remove one with projection_note action \"remove\" and its index first.` }], details: undefined };
      }
      notes.push({ kind, text });
      return { content: [{ type: "text", text: `Added note ${notes.length} [${kind}]: ${text}.` }], details: undefined };
    },
  });

  pi.registerTool({
    name: "projection_scope",
    label: "Open or close subtask scope",
    description: "Mark a subtask boundary. action open (goal) before multi-step work; action close (result) after it, collapsing unpinned tool results inside to notes restorable with projection_unfold. Never edits the session.",
    promptSnippet: "Open or close a subtask scope so finished tool results collapse to notes",
    parameters: Type.Object({
      action: Type.String({ minLength: 1, maxLength: 5, description: "Either \"open\" or \"close\"." }),
      goal: Type.Optional(Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Short goal of the subtask; required when action is \"open\".",
      })),
      result: Type.Optional(Type.String({
        minLength: 1,
        maxLength: 400,
        description: "One-line result of the subtask; required when action is \"close\".",
      })),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const blockedReason = foldBlockReason(ctx);
      if (blockedReason) {
        return { content: [{ type: "text", text: `Scope unavailable. ${blockedReason}` }], details: undefined };
      }
      const action = params.action.trim().toLowerCase();
      if (action === "open") {
        const goal = (params.goal ?? "").replace(/\s+/g, " ").trim();
        if (goal.length === 0 || goal.length > 200) {
          return { content: [{ type: "text", text: "Opening a scope requires a goal of 1 to 200 characters." }], details: undefined };
        }
        scopes.push({ openCallId: toolCallId, goal });
        return { content: [{ type: "text", text: `Opened scope "${goal}". Do the work, then call projection_scope with action "close" and a one-line result; `
          + "unpinned tool results produced inside the scope collapse to notes and stay restorable with projection_unfold." }], details: undefined };
      }
      if (action !== "close") {
        return { content: [{ type: "text", text: "projection_scope action must be \"open\" or \"close\"." }], details: undefined };
      }
      const result = (params.result ?? "").replace(/\s+/g, " ").trim();
      if (result.length === 0 || result.length > 400) {
        return { content: [{ type: "text", text: "Closing a scope requires a result of 1 to 400 characters." }], details: undefined };
      }
      const scope = scopes.pop();
      if (!scope) {
        return { content: [{ type: "text", text: "No open scope to close. Call projection_scope with action \"open\" and a goal first." }], details: undefined };
      }
      const messages = lastConversation;
      const hasCall = (message: Record<string, unknown>, id: string) => Array.isArray(message.content)
        && (message.content as Record<string, unknown>[]).some((block) => block.type === "toolCall" && block.id === id);
      const openIndex = messages.findIndex((message) => hasCall(message, scope.openCallId));
      if (openIndex < 0) {
        return { content: [{ type: "text", text: `Closed scope "${scope.goal}": ${result}. `
          + "Its opening call is no longer in the conversation, so nothing was collapsed." }], details: undefined };
      }
      const closeIndex = messages.findIndex((message, index) => index > openIndex && hasCall(message, toolCallId));
      const end = closeIndex > openIndex ? closeIndex : messages.length;
      const refs = new Map(resultRefs(messages).map((ref) => [ref.id, ref]));
      let folded = 0;
      let pinned = 0;
      for (let index = openIndex + 1; index < end; index += 1) {
        const message = messages[index];
        if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
        const ref = refs.get(message.toolCallId);
        if (!ref || ref.text.length === 0) continue;
        if (ref.tool.startsWith("projection_")) continue;
        if (isPinnedTarget(ref.tool, ref.args, [...pins])) {
          pinned += 1;
          continue;
        }
        const previous = archive.get(ref.id);
        const existingFold = folds.get(ref.id);
        const serial = serialFor(ref.id);
        const note = folded === 0 ? `scope "${scope.goal}": ${result}` : `scope "${scope.goal}" detail`;
        const boundedNote = note.length > 400 ? `${note.slice(0, 399)}…` : note;
        folds.set(ref.id, {
          id: ref.id, serial, tool: ref.tool, target: ref.target, tokens: estimateTokens(ref.text),
          textLength: ref.text.length, note: existingFold?.note, pendingNote: boundedNote,
        });
        if (previous) archiveChars -= previous.text.length;
        archive.delete(ref.id);
        archive.set(ref.id, {
          id: ref.id, tool: ref.tool, target: ref.target, tokens: estimateTokens(ref.text),
          superseded: previous?.superseded ?? false, serial, text: ref.text,
          foldOnly: previous?.foldOnly ?? true,
        });
        archiveChars += ref.text.length;
        folded += 1;
      }
      evictArchive();
      const skipped = pinned > 0 ? ` ${pinned} pinned result${pinned === 1 ? "" : "s"} left verbatim.` : "";
      return { content: [{ type: "text", text: folded === 0
        ? `Closed scope "${scope.goal}": ${result}. No unpinned tool results were found in the span to collapse.${skipped}`
        : `Closed scope "${scope.goal}": ${result}. Collapsed ${folded} tool result${folded === 1 ? "" : "s"} to notes; `
          + "they apply on the next cold-cache turn, window pressure, or `/context projection commit`, and projection_unfold restores any of them."
          + skipped }], details: undefined };
    },
  });

  pi.registerTool({
    name: "projection_fold",
    label: "Fold result to a note",
    description: "Replace one finished tool result with your one-line note (at most 400 chars), restorable with projection_unfold. Works on any result including the newest; targets pinned by the user are refused. Never edits the session.",
    promptSnippet: "Replace a finished tool result with a one-line note, restorable by label",
    parameters: Type.Object({
      target: Type.String({
        minLength: 1,
        maxLength: 200,
        description: "A label (#3), a tool-call id, or a substring of the tool name and target, such as `bash npm test`.",
      }),
      note: Type.String({
        minLength: 1,
        maxLength: 400,
        description: "What later work needs from this result: the finding, number, or failure reason. At most 400 characters.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const blockedReason = foldBlockReason(ctx);
      if (blockedReason) {
        return { content: [{ type: "text", text: `Fold unavailable. ${blockedReason}` }], details: undefined };
      }
      const note = params.note.replace(/\s+/g, " ").trim();
      if (note.length === 0 || note.length > 400) {
        return { content: [{ type: "text", text: "A fold note must be 1 to 400 characters after trimming." }], details: undefined };
      }
      const refs = resultRefs(lastConversation);
      if (refs.length === 0) {
        return { content: [{ type: "text", text: "No tool result is available to fold yet; fold one after a request has run." }], details: undefined };
      }
      const found = resolveResult(params.target, refs);
      if (found.kind === "none") {
        return { content: [{ type: "text", text: `No tool result matches "${params.target}".` }], details: undefined };
      }
      if (found.kind === "many") {
        const candidates = found.refs.slice(0, 6)
          .map((item) => `${item.id} ${item.tool}${item.target ? ` ${item.target}` : ""}`).join("; ");
        return { content: [{ type: "text", text: `"${params.target}" matches ${found.refs.length} tool results: ${candidates}. Repeat the call with one tool-call id.` }], details: undefined };
      }
      const ref = found.ref;
      if (isPinnedTarget(ref.tool, ref.args, [...pins])) {
        return { content: [{ type: "text", text: `${ref.tool}${ref.target ? ` ${ref.target}` : ""} is pinned by the user, so it stays verbatim; ask them to unpin it if that is wrong.` }], details: undefined };
      }
      const previous = archive.get(ref.id);
      const existingFold = folds.get(ref.id);
      const serial = serialFor(ref.id);
      const text = ref.text.length > 0 ? ref.text : previous?.text ?? "";
      folds.set(ref.id, {
        id: ref.id, serial, tool: ref.tool, target: ref.target, tokens: estimateTokens(text),
        textLength: text.length, note: existingFold?.note, pendingNote: note,
      });
      if (text.length > 0) {
        if (previous) archiveChars -= previous.text.length;
        archive.delete(ref.id);
        archive.set(ref.id, {
          id: ref.id, tool: ref.tool, target: ref.target, tokens: estimateTokens(text),
          superseded: previous?.superseded ?? false, serial, text,
          foldOnly: previous?.foldOnly ?? true,
        });
        archiveChars += text.length;
      }
      evictArchive();
      const restore = archive.has(ref.id)
        ? `projection_unfold #${serial} restores it`
        : "the original is too large for the recovery cache; re-read it if needed";
      return { content: [{ type: "text", text: `Folded #${serial} ${ref.tool}${ref.target ? ` ${ref.target}` : ""} to: "${note}". `
        + `The original stays in the session; ${restore}. `
        + "While the cached prefix is warm the fold applies at the next cold-cache turn, window pressure, or `/context projection commit`." }], details: undefined };
    },
  });

  return {
    inspect,
    preview,
    setMode(next: ProjectionMode) {
      if (mode !== next) { mode = next; resetHistory(); }
    },
    /** Turn the request gauge on or off for this session. */
    setGauge(next: boolean): boolean {
      if (gaugeOn === next) return false;
      gaugeOn = next;
      return true;
    },
    /** Commit folds that were waiting for a cheap prefix rewrite. */
    commitFolds(): number {
      return commitPendingFolds();
    },
    /** Markdown working-notes section for a reviewed restart handoff draft. */
    ledgerSection,
    pin(text: string): "added" | "duplicate" | "invalid" {
      const target = normalizePin(text);
      if (!target || target.length > 200) return "invalid";
      if (pins.has(target)) return "duplicate";
      pins.add(target);
      return "added";
    },
    unpin(text?: string): number {
      const target = text === undefined ? undefined : normalizePin(text);
      if (!target) {
        const count = pins.size;
        pins.clear();
        return count;
      }
      return pins.delete(target) ? 1 : 0;
    },
    listPins(): string[] {
      return [...pins];
    },
  };
}
