import assert from "node:assert/strict";
import { mkdtemp, open, rm, stat, truncate, writeFile } from "node:fs/promises";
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
  const tool = extensions[0].tools.get("parent_lookup").definition.execute;
  return {
    parent, parentEntries, write, setChild, previews, notices,
    run: (query) => handler(query, ctx),
    lookup: (query, signal, extra = {}) => tool("call", { query, ...extra }, signal, undefined, ctx),
  };
}

test("parent lookup searches literal text on only the recorded ancestor branch", async (t) => {
  const f = await fixture(t);
  await f.run("MARK");
  assert.equal(f.previews.length, 1);
  assert.match(f.previews[0], /MARK: exact line\ncafé & ✓/);
  assert.doesNotMatch(f.previews[0], /sibling|appended|private|summary|\x1b/);
  await f.run("mark");
  assert.equal(f.previews.length, 2);
  assert.match(f.previews[1], /MARK: exact line/);
  await f.run(".*");
  assert.equal(f.previews.length, 2);
  assert.ok(f.notices.every((message) => message.includes("No matches")));
});

test("parent_lookup returns bounded excerpts to the model with provenance", async (t) => {
  const f = await fixture(t);
  const result = await f.lookup("mark");
  const text = result.content[0].text;
  assert.match(text, /^Verbatim excerpts from the session this one replaced/);
  assert.match(text, /#1 toolResult \(entry old, line 1\)\nMARK: exact line/);
  assert.doesNotMatch(text, /sibling|appended|private|summary/);
  assert.equal(result.details.parentSessionId, "parent");
  assert.match((await f.lookup("[.*]")).content[0].text, /No match/);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "missing" });
  assert.match((await f.lookup("MARK")).content[0].text, /Parent lookup unavailable\. The recorded parent branch/);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "left", childId: "copied" });
  assert.match((await f.lookup("MARK")).content[0].text, /No recorded restart parent/);
  assert.deepEqual(f.previews, []);
});

test("parent_lookup aborts instead of returning excerpts after cancellation", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.lookup("MARK", controller.signal), { name: "AbortError" });
  assert.deepEqual(f.previews, []);
});

async function fileHandlePrototype(path) {
  const handle = await open(path);
  try {
    return Object.getPrototypeOf(handle);
  } finally {
    await handle.close();
  }
}

test("parent lookup stops after an in-flight read is aborted, even with few lines", async (t) => {
  const f = await fixture(t);
  f.parentEntries.at(-1).message.content = "x".repeat(2 * 1024 * 1024);
  await f.write(f.parent, f.parentEntries);
  const controller = new AbortController();
  const prototype = await fileHandlePrototype(f.parent);
  const read = prototype.read;
  let handle;
  const reads = t.mock.method(prototype, "read", async function (...args) {
    handle = this;
    const result = await read.apply(this, args);
    controller.abort();
    return result;
  });
  await assert.rejects(f.lookup("MARK", controller.signal), { name: "AbortError" });
  assert.equal(reads.mock.callCount(), 1, "no more chunks read after cancellation");
  assert.equal(handle.fd, -1, "the parent file was closed");
});

test("parent lookup closes the file if handle validation fails", async (t) => {
  const f = await fixture(t);
  const prototype = await fileHandlePrototype(f.parent);
  let handle;
  t.mock.method(prototype, "stat", async function () {
    handle = this;
    throw new Error("synthetic stat failure");
  });
  const result = await f.lookup("MARK");
  assert.match(result.content[0].text, /Parent lookup unavailable/);
  assert.equal(handle.fd, -1, "the parent file was closed");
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
  await truncate(f.parent, 512 * 1024 * 1024 + 1);
  await f.run("MARK");
  assert.match(f.notices.at(-1), /at most 512 MiB/);
  assert.deepEqual(f.previews, []);
});

test("parent lookup preserves a split UTF-8 character in a long final JSONL record", async (t) => {
  const f = await fixture(t);
  const entries = f.parentEntries.slice(0, -1);
  const last = f.parentEntries.at(-1);
  const prefix = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  last.message.content = "UNICODE_NEEDLE";
  const overhead = Buffer.byteLength(prefix + JSON.stringify(last).split("UNICODE_NEEDLE")[0]);
  const padding = (1 << 20) - overhead - 1;
  assert.ok(padding > 0);
  last.message.content = `${"a".repeat(padding)}🦋 UNIQUE MARK ${"z".repeat(2 << 20)}`;
  await writeFile(f.parent, prefix + JSON.stringify(last)); // Deliberately no final newline.
  await f.setChild(f.parent, { sessionId: "parent", leaf: "later" });
  const text = (await f.lookup("🦋 UNIQUE MARK")).content[0].text;
  assert.ok(text.includes("🦋 UNIQUE MARK"), "the exact UTF-8 text survives a chunk boundary");
  assert.equal(text.includes("�"), false);
});

test("parent lookup searches sessions larger than the old 32 MiB ceiling", async (t) => {
  const f = await fixture(t);
  const timestamp = new Date().toISOString();
  const filler = "F".repeat(900 * 1024);
  const entries = [f.parentEntries[0]];
  let parentId = null;
  for (let i = 0; i < 40; i++) {
    const id = `big${i}`;
    entries.push({
      type: "message", id, parentId, timestamp,
      message: { role: "user", content: [{ type: "text", text: `filler ${i} ${filler}` }], timestamp: Date.now() },
    });
    parentId = id;
  }
  entries.push({
    type: "message", id: "needle", parentId, timestamp,
    message: { role: "user", content: [{ type: "text", text: "BIG-SESSION-MARK here" }], timestamp: Date.now() },
  });
  await f.write(f.parent, entries);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "needle" });
  assert.ok((await stat(f.parent)).size > 32 * 1024 * 1024);
  const result = await f.lookup("big-session-mark");
  assert.match(result.content[0].text, /user \(entry needle, line 1\)\nBIG-SESSION-MARK here/);
  assert.equal(result.content[0].text.match(/BIG-SESSION-MARK/g).length, 1);
  await f.run("big-session-mark");
  assert.match(f.previews.at(-1), /BIG-SESSION-MARK here/);
});

test("parent_lookup previews anchors and expands one candidate in bounded pages", async (t) => {
  const f = await fixture(t);
  const expanded = "line one\nNEEDLE " + "Z".repeat(20_000) + "\nlast line";
  f.parentEntries.push({
    type: "message", id: "long", parentId: "left", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [
      { type: "text", text: expanded },
      { type: "text", text: "second block NEEDLE two" },
    ] },
  });
  await f.write(f.parent, f.parentEntries);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "long" });

  const preview = (await f.lookup("NEEDLE")).content[0].text;
  assert.match(preview, /#1 assistant \(entry long, line 2\)/);
  assert.match(preview, /#2 assistant \(entry long, line 1\)/);
  assert.doesNotMatch(preview, /Z{500}/, "the preview stays trimmed");

  const first = await f.lookup("NEEDLE", undefined, { expand: "#1" });
  const firstText = first.content[0].text;
  assert.match(firstText, /Verbatim block from the session this one replaced \(#1 assistant, entry long, line 2; \d+ chars\)/);
  assert.match(firstText, /chars 0-8000 of \d+/);
  assert.ok(firstText.length < 9_000, "one expand response is bounded");
  assert.equal(first.details.parentSessionId, "parent");
  const next = firstText.match(/cursor "(\d+)"/)?.[1];
  assert.equal(next, "8000");

  const second = await f.lookup("NEEDLE", undefined, { expand: "#1", cursor: next });
  assert.match(second.content[0].text, /chars 8000-16000/);
  const last = await f.lookup("NEEDLE", undefined, { expand: "2" });
  assert.match(last.content[0].text, /second block NEEDLE two/);
  assert.match(last.content[0].text, /#2 assistant, entry long, line 1/);

  assert.match((await f.lookup("NEEDLE", undefined, { expand: "#9" })).content[0].text, /not among the 2 matches/);
  assert.match((await f.lookup("NEEDLE", undefined, { expand: "all" })).content[0].text, /expand must be a candidate number/);
  assert.match((await f.lookup("NEEDLE", undefined, { cursor: "8000" })).content[0].text, /cursor requires expand/);
  assert.match((await f.lookup("ABSENT", undefined, { expand: "#1" })).content[0].text, /No match for "ABSENT"/);
});

test("parent_lookup pagination reuses the expanded block without rescanning the parent", async (t) => {
  const f = await fixture(t);
  const expanded = "line one\nNEEDLE " + "Z".repeat(20_000) + "\nlast line";
  f.parentEntries.push({
    type: "message", id: "long", parentId: "left", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: expanded }] },
  });
  await f.write(f.parent, f.parentEntries);
  await f.setChild(f.parent, { sessionId: "parent", leaf: "long" });
  const prototype = await fileHandlePrototype(f.parent);
  const read = prototype.read;
  let reads = 0;
  t.mock.method(prototype, "read", async function (...args) {
    reads += 1;
    return read.apply(this, args);
  });
  const preview = (await f.lookup("NEEDLE")).content[0].text;
  assert.match(preview, /#1 assistant/);
  const first = (await f.lookup("NEEDLE", undefined, { expand: "#1" })).content[0].text;
  assert.match(first, /chars 0-8000/);
  const afterFirst = reads;
  assert.ok(afterFirst > 0);
  const second = (await f.lookup("NEEDLE", undefined, { expand: "#1", cursor: "8000" })).content[0].text;
  assert.match(second, /chars 8000-16000/);
  assert.equal(reads, afterFirst, "pagination reuses the cached full block without re-reading the file");
});
