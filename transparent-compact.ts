import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const NATIVE_COMPACTION_KIND = "openai-codex-native-compaction";
const FILTER_REVISION = "transparent-compact:filter-revision";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export interface ActiveCompaction {
  checkpoint: SessionEntry & { type: "compaction" };
  details: Record<string, unknown>;
  revision: Record<string, unknown> | undefined;
  effective: Record<string, unknown>;
}

/** Whether a compaction entry holds opaque provider state that text paths cannot read. */
export function isNativeCodexCheckpoint(entry: { type?: unknown; details?: unknown }): boolean {
  return entry.type === "compaction" && asRecord(entry.details)?.kind === NATIVE_COMPACTION_KIND;
}

/** The active checkpoint and its latest matching Transparent Compact filter revision. */
export function activeCompaction(branch: readonly SessionEntry[]): ActiveCompaction | undefined {
  const index = branch.findLastIndex((entry) => entry.type === "compaction");
  const checkpoint = branch[index];
  if (checkpoint?.type !== "compaction") return undefined;
  const details = asRecord(checkpoint.details) ?? {};
  const revisionEntry = branch.slice(index + 1).findLast((entry) => entry.type === "custom"
    && entry.customType === FILTER_REVISION
    && asRecord(entry.data)?.compactionId === checkpoint.id);
  const revision = revisionEntry?.type === "custom" ? asRecord(revisionEntry.data) : undefined;
  return { checkpoint, details, revision, effective: revision ?? details };
}

/**
 * Explicit fidelity on the effective revision or checkpoint blocks prefix
 * rewrites. A malformed fidelity value fails closed; an empty object means no
 * explicit retention choice.
 */
export function hasExplicitFidelity(compaction: ActiveCompaction): boolean {
  const fidelity = compaction.effective.fidelity;
  if (fidelity === undefined) return false;
  const record = asRecord(fidelity);
  return record === undefined || Object.keys(record).length > 0;
}

/** The effective revision summary, or an unreadable marker when it is missing. */
export function revisionSummary(compaction: ActiveCompaction): { summary: string | undefined; unreadable: boolean } {
  if (!compaction.revision) return { summary: undefined, unreadable: false };
  const summary = compaction.revision.summary;
  return typeof summary === "string"
    ? { summary, unreadable: false }
    : { summary: undefined, unreadable: true };
}
