import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  blocksOf, DEFAULT_POLICY, DROPPABLE_REASONING_APIS, estimateTokens, horizonCut,
  projectMessages, PROJECTION_NOTICE, resolveReasoningMode, toolKey,
  type ProjectionMode, type ProjectionReport,
} from "./projection-policy.ts";

// Pinned Transparent Compact 0.13.5 stores explicit fidelity in a checkpoint
// or a later filter revision. Those user choices take precedence over elision.
function protectedCheckpoint(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager.getBranch();
  const index = branch.findLastIndex((entry) => entry.type === "compaction");
  const checkpoint = branch[index];
  if (checkpoint?.type !== "compaction") return false;
  const details = checkpoint.details as { kind?: string; fidelity?: object } | undefined;
  if (details?.kind === "openai-codex-native-compaction") return true;
  type Revision = { compactionId?: string; fidelity?: object };
  const revision = branch.slice(index + 1).findLast((entry) => entry.type === "custom"
    && entry.customType === "transparent-compact:filter-revision"
    && (entry.data as Revision | undefined)?.compactionId === checkpoint.id);
  const fidelity = revision?.type === "custom" ? (revision.data as Revision).fidelity : details?.fidelity;
  return Object.keys(fidelity ?? {}).length > 0;
}

export default function projection(pi: ExtensionAPI) {
  let mode: ProjectionMode = "report";
  let last: { report: ProjectionReport; applied: boolean; netSavings: number } | undefined;
  let blocked: string | undefined;
  const elided = new Set<string>();
  let refetched = new Set<string>();
  function clearReport() {
    last = undefined;
    blocked = undefined;
  }
  function resetHistory() {
    clearReport();
    elided.clear();
    refetched.clear();
  }
  pi.on("session_start", () => { mode = "report"; resetHistory(); });
  pi.on("session_tree", resetHistory);
  pi.on("session_compact", resetHistory);
  pi.on("model_select", clearReport);

  function inspect(): string[] {
    const heading = `Request projection: ${mode === "report" ? "report only" : mode}.`;
    const controls = "/context projection apply | report | off (this session only)";
    if (mode === "off") return [heading, controls];
    if (blocked) return [heading, `Last request: skipped (${blocked}).`, controls];
    if (!last) return [heading, "No request measured in this mode yet.", controls];
    const { report, applied, netSavings } = last;
    const summary = report.skipped === "gated" ? "below the cache-cost threshold"
      : report.skipped === "too-small" ? "conversation too short to project"
      : netSavings <= 0 ? "no eligible savings after the recent-message and savings limits"
      : `${applied ? "removed" : "could omit"} ~${netSavings.toLocaleString("en-US")} estimated message tokens (including the notice cost)`;
    const counts = netSavings > 0
      ? [`${report.reasoningDropped} reasoning blocks, ${report.argsTruncated} tool arguments, ${report.resultsElided} tool results, ${report.imagesElided} images.`]
      : [];
    return [heading, `Last request: ${summary}.`, ...counts, "Projection does not change the saved session.", controls];
  }

  pi.on("context_with_system", (event, ctx) => {
    if (mode === "off") return;
    clearReport();
    // Run after Transparent Compact so the estimate describes the same view
    // projection can edit. Preserve every prompt/tool patch in its position.
    const messages = event.messages;
    // A resumed transcript can start with conversation and only acquire a
    // system patch later. Add the notice to the first existing system message
    // in place, rather than moving its prompt or tool declarations earlier.
    const noticeIndex = messages.findIndex((message) => message.role === "system");
    const noticeHost = messages[noticeIndex];
    const api = ctx.model?.api;
    // Conservative initial allowlist: retaining thinking blocks alone does
    // not make rewriting their preceding context safe on signed protocols.
    if (api === undefined || !DROPPABLE_REASONING_APIS.includes(api)) {
      blocked = "no supported request format";
      return;
    }
    if (noticeHost?.role !== "system") {
      blocked = "no system prompt to carry the required projection notice";
      return;
    }
    if (protectedCheckpoint(ctx)) {
      blocked = "checkpoint has explicit retention choices or opaque provider state";
      return;
    }
    const usage = ctx.getContextUsage();
    const policy = {
      ...DEFAULT_POLICY, mode, reasoning: resolveReasoningMode(DEFAULT_POLICY.reasoning, api),
      gate: !(typeof usage?.percent === "number" && usage.percent >= DEFAULT_POLICY.pressureBypassPercent),
    };
    const conversation = messages.filter((message) => message.role !== "system");
    const backoff = new Set(refetched);
    for (const message of conversation.slice(horizonCut(conversation.length, policy))) {
      for (const block of blocksOf(message as unknown as Parameters<typeof blocksOf>[0])) {
        if (block.type !== "toolCall" || typeof block.name !== "string") continue;
        const key = toolKey(block.name, block.arguments as Record<string, unknown> | undefined);
        if (elided.has(key)) backoff.add(key);
      }
    }
    if (mode === "apply") refetched = backoff;
    const { messages: projected, report } = projectMessages(
      conversation as unknown as Parameters<typeof projectMessages>[0], policy, backoff,
    );
    const netSavings = Math.max(0, report.savedTokens - estimateTokens(PROJECTION_NOTICE));
    const applied = mode === "apply" && report.changed && netSavings > 0;
    last = { report, applied, netSavings };
    if (!applied) return;
    for (const key of report.elidedKeys) elided.add(key);
    let next = 0;
    const output = messages.map((message, index) => {
      if (index === noticeIndex) return {
        ...noticeHost,
        sections: { ...noticeHost.sections, "context-bundle-projection": PROJECTION_NOTICE },
      };
      return message.role === "system" ? message : projected[next++] as unknown as (typeof messages)[number];
    });
    return { messages: output };
  });

  return {
    inspect,
    setMode(next: ProjectionMode) {
      if (mode !== next) { mode = next; clearReport(); }
    },
  };
}
