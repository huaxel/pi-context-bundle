import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import restartFactory, { handoffTokens } from "../restart.ts";

const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { SessionManager } = await import(host);
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
const { initTheme, theme } = await import(new URL("./modes/interactive/theme/theme.js", host));
initTheme();
const path = fileURLToPath(new URL("../restart.ts", import.meta.url));
const tokensOf = (text) => Math.ceil(Buffer.byteLength(text) / 3);
const reply = (stopReason = "stop") => ({ stopReason, content: [{ type: "text", text: "Generated draft" }] });

async function fixture(options = {}) {
  let extension;
  if (options.requestProjection) {
    const handlers = new Map(), tools = new Map(), commands = new Map(), shortcuts = new Map();
    const api = {
      on(type, handler) { handlers.set(type, [...(handlers.get(type) ?? []), handler]); },
      registerTool(tool) { tools.set(tool.name, { definition: tool }); },
      registerCommand(name, definition) { commands.set(name, definition); },
      registerShortcut(name, definition) { shortcuts.set(name, definition); },
    };
    restartFactory(api, options.requestProjection);
    extension = { handlers, tools, commands, shortcuts };
  } else {
    const { extensions: [loaded], errors } = await loadExtensions([path], process.cwd());
    assert.deepEqual(errors, []);
    extension = loaded;
  }
  const confirmations = [], notifications = [], requests = [], sent = [], reviews = [];
  const status = new Map();
  let editorText = "";
  const ctx = {
    mode: "tui",
    model: { provider: "fixture", id: "current", contextWindow: 4096, maxTokens: 512 },
    sessionManager: SessionManager.inMemory(),
    modelRegistry: { async complete(...args) { requests.push(args); return options.reply ? options.reply() : reply(); } },
    isIdle: () => true,
    async newSession({ parentSession, withSession }) {
      assert.equal(parentSession, "/fixture/parent.jsonl");
      await withSession({ async sendUserMessage(text, options) { sent.push({ text, options }); } });
      return { cancelled: false };
    },
    ui: {
      notify: (...args) => notifications.push(args),
      async confirm(...args) { confirmations.push(args); return options.confirm ? options.confirm() : true; },
      async editor(title, draft) { reviews.push(draft); return options.editor ? options.editor(title, draft) : `${draft} reviewed`; },
      async custom(factory) {
        let loader;
        try {
          return await new Promise((resolve) => {
            loader = factory({ requestRender() {} }, theme, undefined, resolve);
          });
        } finally {
          loader?.dispose();
        }
      },
      setStatus: (key, value) => status.set(key, value),
      getEditorText: () => editorText,
      setEditorText: (text) => { editorText = text; },
    },
  };
  ctx.sessionManager.getSessionFile = () => "/fixture/parent.jsonl";
  return {
    ctx, confirmations, notifications, requests, sent, reviews, status,
    user: (content = "Previous request") => ctx.sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() }),
    restart: (args = "") => extension.commands.get("restart").handler(args, ctx),
    inspect: (args = "") => extension.commands.get("context").handler(args, ctx),
    pin: (args = "") => extension.commands.get("pin").handler(args, ctx),
    stage: () => extension.tools.get("propose_restart").definition.execute("stage", { handoff: "Staged draft" }, undefined, undefined, ctx),
    emit: async (type, data) => {
      for (const handler of extension.handlers.get(type)) await handler({ type, ...data }, ctx);
    },
    shortcut: () => extension.shortcuts.get("ctrl+shift+r").handler(ctx),
  };
}

test("empty conversations and invalid staged arguments never ask for consent", async () => {
  const f = await fixture();
  await f.restart();
  assert.match(f.notifications.at(-1)[0], /No conversation/);
  f.user();
  await f.restart(" --staged\tunexpected ");
  assert.match(f.notifications.at(-1)[0], /Usage/);
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.requests, []);
});

test("generated handoff budgets history, omits reasoning, and sends only the reviewed draft", async () => {
  const f = await fixture();
  f.user("old marker " + "🦋".repeat(5000));
  f.user("retained signal");
  f.ctx.sessionManager.appendMessage({ role: "assistant", timestamp: Date.now(), content: [
    { type: "thinking", thinking: "private marker" }, { type: "text", text: "visible decision" },
  ] });
  await f.restart("Next phase");
  assert.match(f.confirmations[0][1], /Only the most recent text/);
  assert.equal(f.requests.length, 1);
  const [, request, options] = f.requests[0];
  const text = request.messages[0].content[0].text;
  assert.match(text, /Earlier retained history omitted/);
  assert.match(text, /retained signal[\s\S]*visible decision[\s\S]*Next phase/);
  assert.doesNotMatch(text, /old marker|private marker/);
  assert.equal(options.cacheRetention, "none");
  assert.equal(options.maxTokens, 512);
  assert.ok(tokensOf(text) + tokensOf(request.systemPrompt) + options.maxTokens <= 4096 - 256, "request fits the window");
  assert.deepEqual(f.reviews, ["Generated draft"]);
  assert.deepEqual(f.sent, [{ text: "Generated draft reviewed", options: { expandPromptTemplates: false } }]);
});

test("handoff presets guide only generation and fit within the request budget", async () => {
  const f = await fixture();
  f.user("A".repeat(8000));
  f.user("Recent evidence");
  for (const [mode, emphasis] of [["debug", /smallest known reproduction/], ["review", /checks actually run/], ["plan", /next milestone/]]) {
    await f.restart(`--${mode} Finish the next phase`);
    const [, request, options] = f.requests.at(-1);
    const text = request.messages[0].content[0].text;
    assert.match(request.systemPrompt, emphasis);
    assert.match(text, /Recent evidence[\s\S]*<goal>\nFinish the next phase\n<\/goal>/);
    assert.ok(tokensOf(text) + tokensOf(request.systemPrompt) + options.maxTokens <= 4096 - 256, "request fits the window");
  }
  assert.equal(f.confirmations.length, 3);
  assert.deepEqual(f.reviews, ["Generated draft", "Generated draft", "Generated draft"]);
});

test("conflicting leading flags fail before consent and -- escapes literal goals", async () => {
  const f = await fixture();
  f.user();
  for (const args of ["--debug --plan", "--workspace --workspace", "--review --staged"]) {
    await f.restart(args);
    assert.equal(f.notifications.at(-1)[1], "error");
  }
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.requests, []);
  await f.restart("-- --debug is a literal goal");
  const [, request] = f.requests.at(-1);
  assert.match(request.messages[0].content[0].text, /<goal>\n--debug is a literal goal\n<\/goal>/);
  assert.doesNotMatch(request.systemPrompt, /Handoff emphasis/);
});

test("explicit draft model uses exact identity and its own budget after consent", async () => {
  const f = await fixture();
  const selected = { provider: "draft", id: "org/fast", contextWindow: 3072, maxTokens: 192 };
  const active = f.ctx.model;
  f.ctx.modelRegistry.find = (provider, id) => {
    assert.deepEqual([provider, id], ["draft", "org/fast"]);
    return selected;
  };
  f.user("A".repeat(8000));
  f.user("Recent evidence");
  f.ctx.ui.confirm = async (_title, body) => {
    assert.match(body, /sent to draft\/org\/fast/);
    return false;
  };
  await f.restart("--review --model draft/org/fast Next phase");
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.sent, []);
  f.ctx.ui.confirm = async () => true;
  await f.restart("--review --model draft/org/fast Next phase");
  const [model, request, options] = f.requests[0];
  assert.equal(model, selected);
  assert.equal(options.maxTokens, 192);
  const text = request.messages[0].content[0].text;
  assert.ok(tokensOf(text) + tokensOf(request.systemPrompt) + options.maxTokens <= 3072 - 256, "request fits the window");
  assert.match(text, /<goal>\nNext phase\n<\/goal>/);
  assert.equal(f.ctx.model, active);
  assert.equal(f.sent[0].text, "Generated draft reviewed");
});

test("malformed or unknown draft models never fall back to the active model", async () => {
  const f = await fixture();
  f.user();
  f.ctx.modelRegistry.find = () => undefined;
  for (const args of ["--model", "--model draft/", "--model draft/fast --model draft/other", "--model draft/missing"]) {
    await f.restart(args);
    assert.equal(f.notifications.at(-1)[1], "error");
  }
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.requests, []);
});

test("Git snapshot is bounded, reviewable, and absent from the draft request", async (t) => {
  const f = await fixture();
  const cwd = await mkdtemp(join(tmpdir(), "pi-restart-workspace-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  execFileSync("git", ["init", "--quiet", "-b", "workspace-branch"], { cwd });
  for (let i = 0; i < 15; i++) {
    await writeFile(join(cwd, `workspace-only-${String(i).padStart(2, "0")}.txt`), "file content not for handoff");
  }
  f.ctx.cwd = cwd;
  f.ctx.isProjectTrusted = () => true;
  f.ctx.ui.editor = async (_title, draft) => { f.reviews.push(draft); return "Approved without snapshot"; };
  f.user();
  await f.restart("--workspace --debug Next phase");
  assert.match(f.requests[0][1].systemPrompt, /smallest known reproduction/);
  const request = f.requests[0][1].messages[0].content[0].text;
  assert.match(request, /<goal>\nNext phase\n<\/goal>/);
  assert.doesNotMatch(request, /workspace-branch|workspace-only|--workspace/);
  assert.match(f.reviews[0], /## Workspace snapshot/);
  assert.match(f.reviews[0], /HEAD: no commit yet; dirty paths: 15/);
  assert.match(f.reviews[0], /workspace-branch/);
  assert.match(f.reviews[0], /\?\? workspace-only-00\.txt/);
  assert.match(f.reviews[0], /3 more status lines/);
  assert.doesNotMatch(f.reviews[0], /workspace-only-12|file content not for handoff/);
  assert.equal(f.sent[0].text, "Approved without snapshot");
});

test("workspace snapshot reports the current commit without file contents", async (t) => {
  const f = await fixture();
  const cwd = await mkdtemp(join(tmpdir(), "pi-restart-commit-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd });
  await writeFile(join(cwd, "committed.txt"), "committed content not for handoff");
  execFileSync("git", ["add", "committed.txt"], { cwd });
  execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "--quiet", "-m", "initial commit",
  ], { cwd });
  const hash = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd, encoding: "utf8" }).trim();
  await writeFile(join(cwd, "changed.txt"), "uncommitted content not for handoff");
  f.ctx.cwd = cwd;
  f.ctx.isProjectTrusted = () => true;
  f.user();
  await f.restart("--workspace");
  assert.match(f.reviews.at(-1), new RegExp(`HEAD: ${hash}; dirty paths: 1`));
  assert.match(f.reviews.at(-1), /\?\? changed\.txt/);
  assert.doesNotMatch(f.reviews.at(-1), /committed content not for handoff|uncommitted content not for handoff/);
  const request = f.requests[0][1].messages[0].content[0].text;
  assert.doesNotMatch(request, new RegExp(hash), "the snapshot stays out of the generation request");
});

test("workspace mode gracefully falls back without project trust or Git status", async () => {
  const f = await fixture();
  f.user();
  f.ctx.isProjectTrusted = () => false;
  await f.restart("--workspace --staged");
  assert.match(f.notifications.at(-1)[0], /cannot be combined/);
  assert.deepEqual(f.requests, []);
  await f.restart("--workspace");
  assert.match(f.notifications.at(-1)[0], /project is not trusted/);
  assert.deepEqual(f.reviews, ["Generated draft"]);
  f.ctx.isProjectTrusted = () => true;
  f.ctx.cwd = join(tmpdir(), `pi-no-checkout-${process.pid}`, "missing");
  await f.restart("--workspace");
  assert.match(f.notifications.at(-1)[0], /Git status unavailable/);
  assert.deepEqual(f.reviews, ["Generated draft", "Generated draft"]);
});

test("handoff token estimate is conservative for CJK, emoji, and encoded runs", () => {
  assert.equal(handoffTokens("a".repeat(300)), 100);
  assert.equal(handoffTokens("你好".repeat(10)), 20);
  assert.equal(handoffTokens("🦋".repeat(10)), 14);
  const base64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODkrLw==";
  assert.ok(base64.length >= 48);
  assert.equal(handoffTokens(base64), Math.ceil(base64.length / 2));
  assert.ok(handoffTokens(base64) > Math.round(base64.length / 3), "encoded output is budgeted denser than prose");
});

test("handoff budget fits history the window can hold", async () => {
  const f = await fixture();
  f.user(`EARLIEST-MARK ${"a".repeat(3000)}`);
  f.user(`LATEST-MARK ${"b".repeat(3000)}`);
  await f.restart();
  const text = f.requests[0][1].messages[0].content[0].text;
  assert.match(text, /EARLIEST-MARK/);
  assert.match(text, /LATEST-MARK/);
  assert.doesNotMatch(f.confirmations[0][1], /Only the most recent text/);
});

test("handoff budget still truncates oversized history and discloses it", async () => {
  const f = await fixture();
  f.user(`DROP-ME ${"a".repeat(20_000)}`);
  f.user(`${"b".repeat(20_000)} END-MARK`);
  await f.restart();
  const text = f.requests[0][1].messages[0].content[0].text;
  assert.doesNotMatch(text, /DROP-ME/);
  assert.match(text, /END-MARK/);
  assert.match(f.confirmations[0][1], /Only the most recent text/);
});

test("a single oversized message is clipped on a UTF-8 boundary", async () => {
  const f = await fixture();
  f.user("old marker " + "🦋".repeat(5000) + " newest marker");
  await f.restart();
  const text = f.requests[0][1].messages[0].content[0].text;
  assert.match(text, /omitted[\s\S]*🦋 newest marker/);
  assert.doesNotMatch(text, /old marker|\uFFFD/);
});

test("declining either consent prompt prevents generation", async () => {
  const f = await fixture();
  const id = f.user();
  f.ctx.sessionManager.appendCompaction("Native checkpoint", id, 100, { kind: "openai-codex-native-compaction" });
  for (const accepted of [0, 1]) {
    const titles = [];
    f.ctx.ui.confirm = async (title) => (titles.push(title), titles.length <= accepted);
    await f.restart();
    assert.equal(titles.length, accepted + 1);
    if (accepted) assert.match(titles[1], /Native Codex/);
  }
  assert.deepEqual(f.requests, []);
});

test("session changes at either consent prompt or after generation cannot replace the session", async () => {
  for (const at of [1, 2, 3]) {
    const f = await fixture();
    const id = f.user();
    f.ctx.sessionManager.appendCompaction("Native checkpoint", id, 100, { kind: "openai-codex-native-compaction" });
    const switchSession = () => { f.ctx.sessionManager.newSession(); };
    let confirmations = 0;
    f.ctx.ui.confirm = async () => {
      if (++confirmations === at) switchSession();
      return true;
    };
    const complete = f.ctx.modelRegistry.complete;
    f.ctx.modelRegistry.complete = async (...args) => {
      const result = await complete(...args);
      switchSession();
      return result;
    };
    await f.restart();
    assert.equal(f.requests.length, at === 3 ? 1 : 0);
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.sent, []);
  }
});

test("shutdown while waiting for idle prevents access to invalidated Pi context", async () => {
  const f = await fixture();
  const sessionManager = f.ctx.sessionManager;
  let invalidated = false;
  Object.defineProperty(f.ctx, "sessionManager", { get() {
    if (invalidated) throw new Error("This extension ctx is stale");
    return sessionManager;
  } });
  f.user();
  f.ctx.isIdle = () => false;
  f.ctx.waitForIdle = async () => {
    await f.emit("session_shutdown");
    invalidated = true;
  };
  await f.restart();
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.sent, []);
});

test("provider errors, aborts, and review cancellation cannot submit a handoff", async () => {
  const f = await fixture();
  f.user();
  for (const stopReason of ["error", "aborted"]) {
    f.ctx.modelRegistry.complete = async () => ({ ...reply(stopReason), errorMessage: "Provider failed" });
    await f.restart();
    assert.match(f.notifications.at(-1)[0], stopReason === "error" ? /Provider failed/ : /cancelled/);
  }
  assert.deepEqual(f.reviews, []);
  f.ctx.modelRegistry.complete = async () => reply("length");
  f.ctx.ui.editor = async () => undefined;
  await f.restart();
  assert.ok(f.notifications.some(([text]) => /output limit/.test(text)));
  assert.match(f.notifications.at(-1)[0], /review cancelled/);
  f.ctx.ui.editor = async () => "  ";
  await f.restart();
  assert.match(f.notifications.at(-1)[0], /Handoff is empty/);
  assert.deepEqual(f.sent, []);
});

test("branch movement during generated review prevents submission", async () => {
  const f = await fixture();
  const oldLeaf = f.user();
  f.user("newer request");
  f.ctx.ui.editor = async () => {
    f.ctx.sessionManager.branch(oldLeaf);
    return "Approved for the previous branch";
  };
  await f.restart();
  assert.equal(f.requests.length, 1);
  assert.match(f.notifications.at(-1)[0], /Conversation changed/);
  assert.deepEqual(f.sent, []);
});

test("context inspector counts projected messages and keeps the preview local", async () => {
  const f = await fixture();
  const sm = f.ctx.sessionManager;
  f.user("A".repeat(8_000));
  const kept = f.user("keep");
  const edited = f.user("B".repeat(8_000));
  sm.appendCompaction("summary!", kept, 4000, { kind: "mech-compact" });
  sm.appendContextEdit(edited, null);
  for (const toolName of ["read", "bash"]) {
    sm.appendMessage({ role: "toolResult", toolName, content: [{ type: "text", text: "private!" }], timestamp: Date.now() });
  }
  f.ctx.getContextUsage = () => ({ tokens: 1024, contextWindow: 4096, percent: 25 });
  await f.stage();
  await f.inspect();
  const preview = f.reviews.at(-1);
  assert.match(preview, /1,024 \/ 4,096 tokens \(25\.0%\)/);
  assert.match(preview, /User messages: ~1 tokens/);
  assert.match(preview, /Read results: ~2 tokens/);
  assert.match(preview, /Other tool results: ~2 tokens/);
  assert.match(preview, /Summaries: ~2 tokens/);
  assert.match(preview, /Compaction checkpoints on this branch: 1/);
  assert.match(preview, /Handoff staged — \/restart --staged/);
  assert.doesNotMatch(preview, /private!|summary!|2,000/);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.sent, []);
  assert.equal(sm.getBranch().filter((entry) => entry.type === "compaction").length, 1);
});

test("context inspector distinguishes unknown usage and opaque checkpoints", async () => {
  const f = await fixture();
  const kept = f.user();
  f.ctx.sessionManager.appendCompaction("", kept, 4000, { kind: "openai-codex-native-compaction" });
  f.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 4096, percent: null });
  await f.emit("session_compact_failed", { aborted: false });
  await f.inspect();
  assert.match(f.reviews[0], /Pi usage unknown.*4,096 tokens/);
  assert.match(f.reviews[0], /1 \(includes opaque Codex context\)/);
  assert.match(f.reviews[0], /Last compaction failed/);
  assert.match(f.reviews[0], /No handoff staged/);
  await f.inspect("unexpected");
  assert.match(f.notifications.at(-1)[0], /Usage: \/context/);
  assert.equal(f.reviews.length, 1);
});

test("stage invalidation, compaction status and shortcut preserve local state", async () => {
  const f = await fixture();
  const status = () => f.status.get("restart-context");
  await f.emit("session_compact_failed", { aborted: true });
  assert.equal(status(), undefined);
  await f.emit("session_compact_failed", { aborted: false });
  assert.match(status(), /Compaction failed/);
  await f.emit("session_compact");
  assert.equal(status(), undefined);
  for (const event of ["message_start", "session_tree", "session_start", "session_shutdown"]) {
    await f.stage();
    assert.match(status(), /Handoff staged/);
    await f.emit(event, { message: { role: "user" } });
    assert.equal(status(), undefined);
    await f.restart("--staged");
    assert.match(f.notifications.at(-1)[0], /No handoff staged/);
  }
  await f.shortcut();
  assert.equal(f.ctx.ui.getEditorText(), "/restart");
  f.ctx.ui.setEditorText("");
  await f.stage();
  await f.shortcut();
  assert.equal(f.ctx.ui.getEditorText(), "/restart --staged");
  f.ctx.ui.setEditorText("unsent draft");
  await f.shortcut();
  assert.equal(f.ctx.ui.getEditorText(), "unsent draft");
  assert.deepEqual(f.reviews, []);
});

test("a new session starts only after accepted consent and a non-empty reviewed draft", async () => {
  const cases = [];
  for (const consent of [true, false]) for (const edit of ["approved", "cancelled", "empty"])
    for (const move of ["none", "after-consent", "in-review"]) for (const provider of ["ok", "error"]) {
      cases.push({ mode: "generated", consent, edit, move, provider });
    }
  for (const edit of ["approved", "cancelled", "empty"]) for (const move of ["none", "in-review"]) {
    cases.push({ mode: "staged", consent: true, edit, move, provider: "ok" });
  }
  assert.equal(cases.length, 42, "every combination is exercised");
  for (const c of cases) {
    const label = JSON.stringify(c);
    const respond = () => c.edit === "approved" ? "Reviewed handoff." : c.edit === "empty" ? "   " : undefined;
    let f;
    f = await fixture({
      confirm: () => {
        if (c.mode === "generated" && c.move === "after-consent") f.ctx.sessionManager.branch(f.first);
        return c.consent;
      },
      reply: c.provider === "ok" ? reply : () => ({ ...reply("error"), errorMessage: "Provider failed" }),
      editor: async () => {
        if (c.move === "in-review") f.ctx.sessionManager.branch(f.first);
        return respond();
      },
    });
    f.first = f.user("First request");
    f.user("Second request");
    if (c.mode === "staged") await f.stage();
    await f.restart(c.mode === "staged" ? "--staged" : "");
    const shouldStart = c.edit === "approved" && c.move === "none"
      && (c.mode === "staged" || (c.consent && c.provider === "ok"));
    assert.equal(f.sent.length, shouldStart ? 1 : 0, `started? ${label}`);
    if (shouldStart) {
      assert.equal(f.sent[0].text, "Reviewed handoff.", label);
      assert.deepEqual(f.sent[0].options, { expandPromptTemplates: false }, label);
      assert.ok(f.reviews.length >= 1, label);
    } else {
      assert.equal(f.sent.length, 0, label);
      assert.ok(f.notifications.length >= 1, `silent refusal: ${label}`);
      const doc = f.notifications.map(([text]) => text).join(" | ");
      const expected = c.move === "after-consent" ? /Conversation changed/
        : c.mode === "generated" && !c.consent ? /not sent/
        : c.mode === "generated" && c.provider === "error" ? /Provider failed/
        : c.move === "in-review" ? /Conversation changed/
        : c.edit === "empty" ? /Handoff is empty/
        : /cancel/i;
      assert.match(doc, expected, `${label} notice was: ${doc}`);
    }
  }
});

test("pinned constraints reach the reviewed draft but never the generation request", async () => {
  const f = await fixture();
  f.user("Earlier work on the parser");
  await f.pin("Stay offline-safe.");
  await f.pin("  Do not touch   vendor/  ");
  await f.pin("Stay offline-safe.");
  await f.pin("disposable");
  await f.pin("--clear");
  await f.pin("Stay offline-safe.");
  assert.match(f.notifications.at(-1)[0], /Pinned \(1\/10\)/);
  await f.pin();
  assert.match(f.reviews.at(-1), /Stay offline-safe\./);
  assert.doesNotMatch(f.reviews.at(-1), /disposable/);

  await f.restart();
  const draft = f.reviews.at(-1);
  assert.match(draft, /## Pinned constraints\n- Stay offline-safe\./);
  const request = f.requests[0][1];
  assert.doesNotMatch(request.messages[0].content[0].text, /Pinned constraints|offline-safe/);
  assert.match(f.sent[0].text, /## Pinned constraints\n- Stay offline-safe\./);
});

test("working notes ride the reviewed handoff draft but never the generation request", async () => {
  const projected = {
    ledgerSection: () => "## Working notes\n- [dead_end] Rerunning -x hid the flaky test.",
    listPins: () => [],
  };
  const f = await fixture({ requestProjection: projected });
  f.user("Earlier work on the parser");
  await f.restart();
  assert.match(f.reviews.at(-1), /## Working notes\n- \[dead_end\] Rerunning -x hid the flaky test\./);
  const request = f.requests[0][1];
  assert.doesNotMatch(request.messages[0].content[0].text, /Working notes|flaky test/);
  assert.match(f.sent[0].text, /## Working notes\n- \[dead_end\] Rerunning -x hid the flaky test\./);

  await f.stage();
  await f.restart("--staged");
  assert.match(f.reviews.at(-1), /## Working notes\n- \[dead_end\]/);
});

test("projection-pinned sources ride the reviewed handoff draft but never the generation request", async () => {
  const projected = {
    ledgerSection: () => undefined,
    listPins: () => ["src/auth.ts", "npm test"],
  };
  const f = await fixture({ requestProjection: projected });
  f.user("Earlier work on authentication");
  await f.restart();
  assert.match(f.reviews.at(-1), /## Pinned sources\n- src\/auth\.ts\n- npm test/);
  const request = f.requests[0][1].messages[0].content[0].text;
  assert.doesNotMatch(request, /Pinned sources|src\/auth\.ts/);
  assert.match(f.sent[0].text, /## Pinned sources\n- src\/auth\.ts/);

  await f.stage();
  await f.restart("--staged");
  assert.match(f.reviews.at(-1), /## Pinned sources/);
});

test("pins apply to a staged draft and are cleared by the session reset", async () => {
  const f = await fixture();
  f.user("Stage work");
  await f.pin("Keep the public API stable.");
  await f.stage();
  await f.restart("--staged");
  assert.match(f.reviews.at(-1), /## Pinned constraints\n- Keep the public API stable\./);
  assert.match(f.sent[0].text, /Keep the public API stable\./);
  await f.emit("session_start", {});
  await f.pin();
  assert.match(f.reviews.at(-1), /No pinned constraints/);
});

test("pins are bounded, sanitized, and rejected when empty", async () => {
  const f = await fixture();
  await f.pin("   ");
  assert.match(f.reviews.at(-1), /No pinned constraints/);
  await f.pin("\u0001\u0002");
  assert.match(f.notifications.at(-1)[0], /Usage: \/pin/);
  await f.pin("x".repeat(301));
  assert.match(f.notifications.at(-1)[0], /300 characters/);
  await f.pin(`keep\u0000this`);
  assert.match(f.notifications.at(-1)[0], /Pinned \(1\/10\)/);
  await f.pin();
  assert.match(f.reviews.at(-1), /keep this/);
  assert.doesNotMatch(f.reviews.at(-1), /\u001b/);
  await f.pin("-- --clear");
  assert.match(f.notifications.at(-1)[0], /Pinned \(2\/10\)/);
  await f.pin();
  assert.match(f.reviews.at(-1), /2\. --clear/);
  for (let index = 2; index < 10; index++) await f.pin(`constraint ${index}`);
  await f.pin("one too many");
  assert.match(f.notifications.at(-1)[0], /At most 10 pinned/);
});

test("inspector reports whether the retained history would fit a handoff", async () => {
  const usage = () => ({ tokens: 1024, contextWindow: 4096, percent: 25 });
  const f = await fixture();
  f.ctx.getContextUsage = usage;
  f.user("Short request");
  await f.inspect();
  assert.match(f.reviews.at(-1), /Handoff readiness: ~[\d,]+ of ~[\d,]+ tokens of retained conversation fit entirely\./);
  const bigger = await fixture();
  bigger.ctx.getContextUsage = usage;
  bigger.user("A".repeat(20_000));
  await bigger.inspect();
  assert.match(bigger.reviews.at(-1), /older text would be omitted from the handoff request\./);
  const noModel = await fixture();
  noModel.ctx.getContextUsage = usage;
  noModel.ctx.model = undefined;
  await noModel.inspect();
  assert.match(noModel.reviews.at(-1), /no active model/);
  // Tiny context window where budget > 0 but <= Buffer.byteLength(HISTORY_OMITTED):
  // /context must agree with /restart that the window is too small.
  const tiny = await fixture();
  tiny.ctx.getContextUsage = usage;
  tiny.ctx.model = { provider: "stub", id: "tiny", contextWindow: 630, maxTokens: 100 };
  tiny.user("Short request");
  await tiny.inspect();
  assert.match(tiny.reviews.at(-1), /too small for a textual handoff/);
  await tiny.restart();
  assert.match(tiny.notifications.at(-1)[0], /context window is too small/);
});

test("generated handoff and readiness honor the latest revision of the active checkpoint", async () => {
  const f = await fixture();
  f.ctx.getContextUsage = () => undefined;
  const kept = f.user("Retained tail");
  const sm = f.ctx.sessionManager;
  const checkpoint = sm.appendCompaction("Pruned marker " + "x".repeat(20_000), kept, 8_000, { kind: "mech-compact" });
  const revise = (compactionId, summary, fidelity) =>
    sm.appendCustomEntry("transparent-compact:filter-revision", { compactionId, summary, fidelity });
  revise(checkpoint, "Superseded revision marker");
  revise(checkpoint, "Current checkpoint marker", { archived: "full" });
  revise("unrelated", "Unrelated revision marker");

  await f.inspect();
  assert.match(f.reviews.at(-1), /fit entirely/);
  assert.match(f.reviews.at(-1), /not expanded in the textual handoff/);
  await f.restart();
  assert.match(f.confirmations[0][1], /not expanded in the textual handoff/);
  const request = f.requests.at(-1)[1].messages[0].content[0].text;
  assert.match(request, /Current checkpoint marker/);
  assert.match(request, /Retained tail/);
  assert.doesNotMatch(request, /Pruned marker|Superseded revision marker|Unrelated revision marker/);
  assert.match(sm.getEntry(checkpoint).summary, /^Pruned marker/, "the archived checkpoint is unchanged");
});

test("an unreadable filter revision omits the checkpoint rather than sending old text", async () => {
  const f = await fixture();
  const kept = f.user("Retained tail");
  const sm = f.ctx.sessionManager;
  const checkpoint = sm.appendCompaction("Pruned marker", kept, 1_000, { kind: "mech-compact" });
  sm.appendCustomEntry("transparent-compact:filter-revision", { compactionId: checkpoint });
  await f.restart();
  assert.match(f.confirmations[0][1], /revised checkpoint could not be read/);
  const request = f.requests.at(-1)[1].messages[0].content[0].text;
  assert.match(request, /Retained tail/);
  assert.doesNotMatch(request, /Pruned marker/);
});

test("inspector readiness matches the history the handoff actually sends", async () => {
  const usage = { tokens: 1024, contextWindow: 4096, percent: 25 };
  const readReadiness = (preview) => {
    const match = /Handoff readiness: ~([\d,]+) of ~([\d,]+) tokens of retained conversation/.exec(preview);
    assert.ok(match, `readiness line missing from: ${preview.slice(0, 200)}`);
    return { included: Number(match[1].replaceAll(",", "")), budget: Number(match[2].replaceAll(",", "")) };
  };
  const historyOf = (request) => {
    const text = request.messages[0].content[0].text;
    const match = /<conversation-history>\n([\s\S]*?)\n<\/conversation-history>/.exec(text);
    assert.ok(match, "history block missing");
    return match[1];
  };
  const sample = Array.from({ length: 30 }, (_, index) => `Step ${index} decided something with ${"x".repeat(400)}`);

  const small = await fixture();
  small.ctx.getContextUsage = () => usage;
  for (const message of sample.slice(0, 2)) small.user(message);
  await small.inspect();
  const smallPreview = small.reviews.at(-1);
  const smallReadiness = readReadiness(smallPreview);
  await small.restart();
  const smallHistory = historyOf(small.requests.at(-1)[1]);
  assert.match(smallPreview, /fit entirely/);
  assert.equal(smallReadiness.included, handoffTokens(smallHistory));

  const large = await fixture();
  large.ctx.getContextUsage = () => usage;
  for (const message of sample) large.user(message);
  await large.inspect();
  const largePreview = large.reviews.at(-1);
  const largeReadiness = readReadiness(largePreview);
  assert.match(largePreview, /older text would be omitted/);
  await large.restart();
  const largeHistory = historyOf(large.requests.at(-1)[1]);
  assert.match(largeHistory, /^\[Earlier retained history omitted to fit the context window\.\]/);
  const sent = handoffTokens(largeHistory);
  assert.ok(sent <= largeReadiness.budget, "sent history stays within the reported budget");
  assert.ok(sent >= largeReadiness.budget * 0.9, "truncation fills the reported budget instead of stopping early");
});
