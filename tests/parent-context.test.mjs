import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
const { SessionManager } = await import(host);
const path = fileURLToPath(new URL("../index.ts", import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-parent-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, "parent.jsonl");
  const child = join(dir, "child.jsonl");
  const timestamp = new Date().toISOString();
  const header = (id, rest) => ({ type: "session", version: 3, id, timestamp, cwd: dir, ...rest });
  const message = (id, parentId, role, content) => ({
    type: "message", id, parentId, timestamp, message: { role, content, timestamp: Date.now() },
  });
  const write = (target, entries) => writeFile(target, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const text = (value) => ({ type: "text", text: value });
  const parentEntries = [
    header("parent"),
    message("root", null, "user", "Initial test"),
    message("sibling", "root", "user", "MARK from sibling"),
    message("old", "root", "toolResult", [text("MARK: exact line\ncafé & ✓\x1b[2J")]),
    { type: "compaction", id: "compact", parentId: "old", timestamp, summary: "MARK summary", firstKeptEntryId: "old" },
    message("left", "compact", "assistant", [{ type: "thinking", thinking: "MARK private" }, text("Response")]),
    message("later", "left", "user", "MARK appended later"),
  ];
  await write(parent, parentEntries);
  async function setChild(link, data) {
    await write(child, [header("child", { parentSession: link }), {
      type: "custom", customType: "pi-context-bundle:restart-parent", id: "checkpoint", parentId: null,
      timestamp, data: { childId: "child", ...data },
    }]);
    ctx.sessionManager = SessionManager.open(child);
  }
  const previews = [];
  const notices = [];
  const ctx = { mode: "tui", ui: {
    notify: (message) => notices.push(message),
    editor: async (_, content) => { previews.push(content); return "must not be submitted"; },
  } };
  await setChild(parent, { sessionId: "parent", leaf: "left" });
  const { extensions, errors } = await loadExtensions([path], dir);
  assert.deepEqual(errors, []);
  const handler = extensions[0].commands.get("context-parent").handler;
  return { parent, parentEntries, write, setChild, previews, notices, run: (query) => handler(query, ctx) };
}

test("parent lookup searches literal text on only the recorded ancestor branch", async (t) => {
  const f = await fixture(t);
  await f.run("MARK");
  assert.equal(f.previews.length, 1);
  assert.match(f.previews[0], /MARK: exact line\ncafé & ✓/);
  assert.doesNotMatch(f.previews[0], /sibling|appended|private|summary|\x1b/);
  await f.run("mark");
  await f.run(".*");
  assert.equal(f.previews.length, 1);
  assert.ok(f.notices.every((message) => message.includes("No matches")));
});

test("parent preview is bounded to the newest six matching blocks", async (t) => {
  const f = await fixture(t);
  const later = f.parentEntries.at(-1);
  later.message.content = Array.from({ length: 8 }, (_, i) => ({ type: "text", text: `CAP ${i}` }));
  await f.write(f.parent, f.parentEntries);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "later" });
  await f.run("CAP");
  assert.equal(f.previews[0].match(/CAP \d/g)?.length, 6);
  assert.match(f.previews[0], /More matching blocks omitted/);
});

test("parent lookup refuses unproven ancestry and oversized input", async (t) => {
  const f = await fixture(t);
  await f.run("x".repeat(201));
  assert.match(f.notices.at(-1), /up to 200 characters/);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "left", childId: "copied-from" });
  await f.run("MARK");
  assert.match(f.notices.at(-1), /No searchable restart parent/);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "missing" });
  await f.run("MARK");
  assert.match(f.notices.at(-1), /branch is incomplete/);
  await f.setChild(f.parent, { sessionId: "different", leaf: "left" });
  await f.run("MARK");
  assert.match(f.notices.at(-1), /no longer matches/);
  await f.setChild(join(f.parent, "..", "..", "other.jsonl"), { sessionId: "parent", leaf: "left" });
  await f.run("MARK");
  assert.match(f.notices.at(-1), /same directory/);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "left" });
  await truncate(f.parent, 32 * 1024 * 1024 + 1);
  await f.run("MARK");
  assert.match(f.notices.at(-1), /at most 32 MiB/);
  assert.deepEqual(f.previews, []);
});
