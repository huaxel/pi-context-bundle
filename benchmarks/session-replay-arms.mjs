import projection from "../projection.ts";

export const BUILTIN_ARMS = ["full", "report", "apply", "apply-relaxed", "apply-legacy", "pressure"];
export const OFFLINE_ARMS = ["full", "report", "apply", "apply-relaxed", "apply-legacy", "pressure"];
export const PAID_ARMS = ["full", "apply", "pressure"];

/**
 * One arm around the real projection hook. `apply` uses the model's catalog
 * cost metadata (the production-shaped gate); `apply-relaxed` primes the gate
 * with two uncached responses, the state where it stops throttling horizon
 * moves; `apply-legacy` omits cost metadata to reproduce the default-ratio
 * gate; `pressure` raises synthetic usage above the bypass threshold.
 */
export function createArm(name, model, catalogCost, { baselinePercent = 40, pressurePercent = 80 } = {}) {
  if (!BUILTIN_ARMS.includes(name)) throw new Error(`unknown arm: ${name}`);
  if (name === "full") {
    return { name, transform: (messages) => ({ messages, changed: false }), observe() {} };
  }
  const handlers = new Map();
  const runtime = projection({
    on: (event, handler) => handlers.set(event, handler),
    registerTool() {},
  });
  runtime.setMode(name === "report" ? "report" : "apply");
  const hook = handlers.get("context_with_system");
  const messageEnd = handlers.get("message_end");
  if (typeof hook !== "function") throw new Error("projection did not register context_with_system");
  const withCost = name !== "apply-legacy" && catalogCost !== undefined;
  const armModel = withCost ? { ...model, cost: catalogCost } : model;
  const percent = name === "pressure" ? pressurePercent : baselinePercent;
  const usage = { tokens: percent, contextWindow: 100, percent };
  const ctx = {
    model: armModel,
    getContextUsage: () => usage,
    sessionManager: { getBranch: () => [] },
  };
  function observe(raw) {
    if (typeof messageEnd !== "function" || !raw) return;
    const total = raw.input_tokens ?? raw.input ?? 0;
    const read = raw.input_tokens_details?.cached_tokens ?? raw.cacheRead ?? 0;
    const write = raw.input_tokens_details?.cache_write_tokens ?? raw.cacheWrite ?? 0;
    messageEnd({ message: {
      role: "assistant",
      usage: { input: Math.max(0, total - read - write), cacheRead: read, cacheWrite: write },
    } });
  }
  if (name === "apply-relaxed") {
    hook({ messages: [
      { role: "system", content: "prime" },
      { role: "user", content: [{ type: "text", text: "prime" }] },
    ] }, ctx);
    observe({ input_tokens: 1000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } });
    observe({ input_tokens: 1000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } });
  }
  return {
    name,
    transform(messages) {
      const output = hook({ messages }, ctx);
      return output && Array.isArray(output.messages)
        ? { messages: output.messages, changed: true }
        : { messages, changed: false };
    },
    observe,
  };
}
