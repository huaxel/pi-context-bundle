import projection from "../projection.ts";

export const BUILTIN_ARMS = ["full", "report", "apply", "apply-legacy", "pressure", "paging", "paging-once", "paging-append"];
export const OFFLINE_ARMS = ["full", "report", "apply", "apply-legacy", "pressure", "paging", "paging-once", "paging-append"];
export const PAGING_MARKER = "[paged result]";
const PAGE_PRESERVE_MESSAGES = 8;
const PAGE_MIN_CHARS = 200;
const PAGE_MAX_TERMS = 256;
const GENERIC_KEYS = new Set(["id", "name", "type", "value", "path", "file", "line", "text", "content", "status", "error", "message", "data", "key", "in", "ok", "true", "false", "null"]);
export const PAID_ARMS = ["full", "apply", "pressure"];

/**
 * One arm around the real projection hook. `apply` uses the model's catalog
 * cost metadata (the production-shaped gate); `apply-legacy` omits cost
 * metadata to reproduce the default-ratio gate; `pressure` raises synthetic
 * usage above the bypass threshold.
 */
function messageText(message) {
  return (message?.content ?? []).map((block) => block.type === "text" ? block.text ?? "" : "").join("\n");
}

function resultKeys(text, { includeGeneric = false } = {}) {
  const keys = [];
  for (const pattern of [/"([A-Za-z_][\w.-]{1,40})"\s*:/g, /\b([A-Za-z_][\w.-]{1,40})\s*[:=]/g]) {
    for (const match of text.matchAll(pattern)) {
      const key = match[1];
      if (!includeGeneric && GENERIC_KEYS.has(key.toLowerCase())) continue;
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function callFor(history, callId) {
  for (const message of history) {
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type === "toolCall" && block.id === callId) return block;
    }
  }
  return undefined;
}

export function pageTerms(message, call, text) {
  const terms = new Set();
  const add = (value) => {
    const term = String(value ?? "").trim();
    if (term.length < 3 || term.length > 120) return;
    if (GENERIC_KEYS.has(term.toLowerCase())) return;
    terms.add(term);
  };
  add(message.toolCallId);
  for (const key of resultKeys(text, { includeGeneric: true })) {
    if (!GENERIC_KEYS.has(key.toLowerCase())) {
      if (key.length >= 3) add(key);
      continue;
    }
    for (const pattern of [`"${key}":`, `${key}:`, `${key}=`, `${key} =`]) {
      if (pattern.length >= 3) terms.add(pattern);
    }
  }
  const args = call?.arguments;
  if (args && typeof args === "object") {
    for (const value of Object.values(args)) {
      if (typeof value !== "string") continue;
      add(value);
      for (const part of value.split(/[\s/\\]+/)) {
        if (part.length >= 5 && /[A-Za-z]/.test(part)) add(part);
      }
    }
  }
  return [...terms].slice(0, PAGE_MAX_TERMS);
}

function matchesQuery(terms, query) {
  const haystack = query.toLowerCase();
  return terms.some((term) => haystack.includes(term.toLowerCase()));
}

function createPagingArm(name, { sticky = false, appendRestores = false } = {}) {
  const faulted = new Set();
  const basePaged = new Set();
  let initialized = false;
  return {
    name,
    observe() {},
    transform(messages) {
      const latest = messages.at(-1);
      const query = latest?.role === "user" ? messageText(latest) : "";
      const cutoff = messages.length - PAGE_PRESERVE_MESSAGES;
      let paged = 0;
      let faults = 0;
      const restores = [];
      const restoredThisRequest = new Set();
      const output = messages.map((message, index) => {
        if (message.role !== "toolResult" || index >= cutoff) return message;
        const text = messageText(message);
        if (text.length < PAGE_MIN_CHARS) return message;
        const callId = String(message.toolCallId ?? `page-${index}`);
        if (sticky && initialized && !basePaged.has(callId)) return message;
        const call = callFor(messages, callId);
        const terms = pageTerms({ ...message, toolCallId: callId }, call, text);
        if (appendRestores) {
          if (!restoredThisRequest.has(callId) && matchesQuery(terms, query)) {
            restoredThisRequest.add(callId);
            faults += 1;
            restores.push({
              role: "user", timestamp: 0,
              content: [{ type: "text", text: `[restored page] ${message.toolName} ${callId}\n${text}` }],
            });
          }
        } else if (!faulted.has(callId) && matchesQuery(terms, query)) {
          faulted.add(callId);
          faults += 1;
        }
        if (!appendRestores && faulted.has(callId)) return message;
        if (sticky && !initialized) basePaged.add(callId);
        const keys = resultKeys(text).slice(0, 8);
        const args = call?.arguments && typeof call.arguments === "object" ? JSON.stringify(call.arguments).slice(0, 120) : "";
        const placeholder = `${PAGING_MARKER} ${callId}: ${message.toolName}${args ? ` ${args}` : ""}${keys.length ? ` keys=${keys.join(",")}` : ""}`;
        paged += 1;
        return { ...message, content: [{ type: "text", text: placeholder }] };
      });
      if (sticky) initialized = true;
      return {
        messages: restores.length ? [...output, ...restores] : output,
        changed: paged > 0 || restores.length > 0, paged, faults,
        ...(appendRestores && { appended: restores }),
      };
    },
  };
}

export function createArm(name, model, catalogCost, { baselinePercent = 40, pressurePercent = 80 } = {}) {
  if (!BUILTIN_ARMS.includes(name)) throw new Error(`unknown arm: ${name}`);
  if (name === "full") {
    return { name, transform: (messages) => ({ messages, changed: false }), observe() {} };
  }
  if (name === "paging") return createPagingArm(name);
  if (name === "paging-once") return createPagingArm(name, { sticky: true });
  if (name === "paging-append") return createPagingArm(name, { sticky: true, appendRestores: true });
  const handlers = new Map();
  const runtime = projection({
    on: (event, handler) => handlers.set(event, handler),
    registerTool() {},
  }, name === "pressure" ? { policy: { gate: false } } : undefined);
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
