import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { SessionManager } = await import(host);
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
const { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } = await import(new URL("./core/compaction/compaction.js", host));
const path = fileURLToPath(new URL("../index.ts", import.meta.url));

// Pin only this process's trial configuration; nothing is written to settings.
delete process.env.PI_CTX_PROJECTION;
delete process.env.PI_CONTEXT_PROJECTION;
delete process.env.MECH_COMPACT_LOOKUP_SESSION_FILE;

async function run(direct) {
  process.env.MECH_COMPACT_MAIN_AGENT_LOOKUP = direct ? "1" : "0";
  const { extensions, errors, runtime } = await loadExtensions([path], process.cwd());
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  const [extension] = extensions;
  const handlers = (name) => extension.handlers.get(name) ?? [];
  const emit = async (name, data, ctx) => {
    const results = [];
    for (const handler of handlers(name)) results.push(await handler({ type: name, ...data }, ctx));
    return results;
  };
  const tool = (name) => extension.tools.get(name)?.definition;
  const call = (name, args, ctx) => tool(name).execute("fixture-tool", args, undefined, undefined, ctx);

  assert.equal(handlers("session_before_compact").length, 1, "one extension owns compaction");
  assert.equal(extension.tools.has("vcc_recall"), false);
  assert.equal(extension.commands.has("ctxproj"), false, "projection controls live under /context");
  assert.equal(extension.tools.has("projection_state"), false, "request projection is opt-in");
  assert.equal(handlers("context_with_system").length, 1, "only the compactor shapes requests by default");
  const sessionManager = SessionManager.inMemory(process.cwd());
  runtime.getSettings = () => ({ transparentCompact: { capMode: "off" } });
  runtime.appendEntry = (...args) => sessionManager.appendCustomEntry(...args);
  const status = new Map();
  const replacement = [];
  const child = SessionManager.inMemory(process.cwd());
  const parentSession = "/fixture/old-session.jsonl";
  sessionManager.getSessionFile = () => parentSession;
  const ctx = {
    cwd: process.cwd(), mode: "tui", model: { contextWindow: 200_000 }, sessionManager,
    ui: { notify() {}, setStatus(id, value) { status.set(id, value); }, async editor(_title, draft) { return `${draft}\nReviewed.`; } },
    isIdle: () => true,
    newSession: async (options) => {
      assert.equal(options.parentSession, parentSession);
      assert.equal(extension.commands.has("context-parent"), true);
      await options.setup(child);
      assert.deepEqual(child.getBranch().at(-1)?.data, {
        sessionId: sessionManager.getSessionId(), leaf: sessionManager.getLeafId(), childId: child.getSessionId(),
      });
      assert.equal(child.getBranch().at(-1)?.customType, "pi-context-bundle:restart-parent");
      await options.withSession({ async sendUserMessage(text) { replacement.push(text); } });
      return { cancelled: false };
    },
  };
  await emit("session_start", { reason: "startup" }, ctx);
  const [resources] = await emit("resources_discover", { reason: "startup" }, ctx);
  assert.match(readFileSync(resources.skillPaths[0], "utf8"), /name: context-retrieval/);
  const timestamp = Date.now();
  const exactOutput = "Archived result: bundle-marker-4268\nFull second line: café & ✓";
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "Run the test fixture" }], timestamp });
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "fixture-bash", name: "bash", arguments: { command: "printf fixture" } }], timestamp });
  sessionManager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "fixture-bash", content: [{ type: "text", text: exactOutput }], isError: false, timestamp });
  sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "Next phase" }], timestamp });
  const branchEntries = sessionManager.getBranch();
  const preparation = prepareCompaction(branchEntries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
  assert.ok(preparation?.messagesToSummarize.length);
  const [answer] = await emit("session_before_compact", { preparation, branchEntries, reason: "manual", signal: new AbortController().signal }, ctx);
  assert.equal(answer?.compaction?.details?.kind, "mech-compact");
  const { summary, firstKeptEntryId, tokensBefore, details } = answer.compaction;
  sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true);

  if (direct) {
    assert.equal(tool("context_lookup").exposure, "hidden");
    assert.equal(tool("context_expand").exposure, "hidden");
    const listing = (await call("context_list_entries", {}, ctx)).content[0].text;
    assert.match(listing, /ENTRY/);
    const found = (await call("context_search", { pattern: "bundle-marker-4268", before: 0, after: 0 }, ctx)).content[0].text;
    const id = found.match(/<<\s+ENTRY\s+(\S+)/)?.[1];
    assert.ok(id, "keyword search found the archived result's entry");
    const shown = (await call("context_show_entry", { id }, ctx)).content[0].text;
    assert.ok(shown.includes(exactOutput), "direct entry lookup preserves both lines exactly");
  } else {
    const stub = details.expansionTargets.find(({ source }) => source.callId === "fixture-bash");
    assert.ok(stub && summary.includes(stub.text));
    const result = await call("context_expand", { text: stub.text }, ctx);
    assert.ok(result.content[0].text.includes(JSON.stringify(exactOutput)), "quote expansion returns exact archived text");
  }
  await call("propose_restart", { handoff: "Continue with the next phase." }, ctx);
  assert.deepEqual(replacement, [], "the model cannot start the replacement");
  await extension.commands.get("restart").handler("--staged", ctx);
  assert.deepEqual(replacement, ["Continue with the next phase.\nReviewed."]);
}

await run(false);
await run(true);

process.env.PI_CONTEXT_PROJECTION = "1";
try {
  const { extensions, errors } = await loadExtensions([path], process.cwd());
  assert.deepEqual(errors, []);
  const [extension] = extensions;
  assert.ok(extension.tools.has("projection_state") && extension.tools.has("projection_unfold"));
  assert.equal(extension.handlers.get("context_with_system")?.length, 2, "opt-in projection adds its request hook");
} finally {
  delete process.env.PI_CONTEXT_PROJECTION;
}
console.log("context bundle: single compactor, exact recovery in both modes, reviewed restart, opt-in projection passed");
