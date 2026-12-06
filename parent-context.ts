import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PARENT_CHECKPOINT = "pi-context-bundle:restart-parent";
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_MATCHES = 6;
const RADIUS = 180;

type Checkpoint = { sessionId: string; leaf: string };
type RecordData = Record<string, unknown>;
class ParentLookupError extends Error {}

function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function record(value: unknown): RecordData | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordData : undefined;
}

async function readParent(child: string, linked: string) {
  const folder = await realpath(dirname(child));
  const candidate = resolve(dirname(child), linked);
  if (!isAbsolute(linked) || await realpath(dirname(candidate)) !== folder || extname(candidate) !== ".jsonl") {
    throw new ParentLookupError("Parent lookup requires a session file in the same directory.");
  }
  const path = await realpath(candidate);
  if (dirname(path) !== folder || extname(path) !== ".jsonl" || path === await realpath(child)) {
    throw new ParentLookupError("Parent must be a different session file in the same directory.");
  }
  if (!(await stat(path)).isFile()) throw new ParentLookupError("Parent is not a regular file.");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new ParentLookupError("Parent must be a regular file of at most 32 MiB.");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new ParentLookupError("Parent file changed while being read.");
      offset += bytesRead;
    }
    return bytes.toString("utf8");
  } finally {
    await handle.close();
  }
}

function findMatches(text: string, checkpoint: Checkpoint, query: string) {
  const [first, ...lines] = text.split("\n");
  const header = record(JSON.parse(first));
  if (header?.type !== "session" || header.id !== checkpoint.sessionId) {
    throw new ParentLookupError("Parent file no longer matches the recorded session.");
  }
  const entries = new Map<string, RecordData>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = record(JSON.parse(line));
    if (typeof entry?.id === "string") {
      if (entries.has(entry.id)) throw new ParentLookupError("Parent contains duplicate entry IDs.");
      entries.set(entry.id, entry);
    }
  }
  const matches: string[] = [];
  let omitted = false;
  let id: unknown = checkpoint.leaf;
  const seen = new Set<string>();
  while (id !== null) {
    const entry = typeof id === "string" && !seen.has(id) ? entries.get(id) : undefined;
    if (!entry || typeof id !== "string") throw new ParentLookupError("The recorded parent branch is incomplete or invalid.");
    seen.add(id);
    const message = entry.type === "message" ? record(entry.message) : undefined;
    const role = message?.role;
    if (message && (role === "user" || role === "assistant" || role === "toolResult")) {
      const blocks = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }];
      for (const value of blocks) {
        const block = record(value);
        if (block?.type !== "text" || typeof block.text !== "string") continue;
        const index = block.text.indexOf(query);
        if (index < 0) continue;
        if (matches.length === MAX_MATCHES) {
          omitted = true;
          break;
        }
        let start = Math.max(0, index - RADIUS);
        let end = index + query.length + RADIUS;
        if (start > 0 && isLowSurrogate(block.text.charCodeAt(start))) start--;
        if (isLowSurrogate(block.text.charCodeAt(end))) end++;
        matches.push(`${role}\n${start ? "…" : ""}${block.text.slice(start, end)}${end < block.text.length ? "…" : ""}`);
      }
    }
    id = entry.parentId;
  }
  if (omitted) matches.push("More matching blocks omitted. Try a more specific query.");
  // Transcript text is untrusted terminal input. Keep tabs/newlines, not escapes.
  return matches.join("\n\n———\n\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "�");
}

export default function parentContext(pi: ExtensionAPI) {
  let revision = 0;
  pi.on("session_shutdown", () => { revision++; });
  pi.on("session_tree", () => { revision++; });
  pi.registerCommand("context-parent", {
    description: "Search original text on the branch that produced this restart (local only)",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/context-parent requires interactive mode", "error");
        return;
      }
      const query = args.trim();
      if (!query || query.length > 200) {
        ctx.ui.notify("Usage: /context-parent <literal text up to 200 characters>", "info");
        return;
      }
      const before = revision;
      const sm = ctx.sessionManager;
      const child = sm.getSessionFile();
      const linked = sm.getHeader()?.parentSession;
      const childId = sm.getSessionId();
      const marker = sm.getBranch().find((entry) => entry.type === "custom" && entry.customType === PARENT_CHECKPOINT
        && record(entry.data)?.childId === childId);
      const checkpoint = record(marker?.type === "custom" ? marker.data : undefined);
      if (!child || !linked || typeof checkpoint?.sessionId !== "string" || typeof checkpoint.leaf !== "string") {
        ctx.ui.notify("No searchable restart parent on this branch.", "info");
        return;
      }
      try {
        const text = await readParent(child, linked);
        if (before !== revision || sm.getSessionFile() !== child) return;
        const matches = findMatches(text, { sessionId: checkpoint.sessionId, leaf: checkpoint.leaf }, query);
        if (!matches) ctx.ui.notify("No matches on the recorded parent branch. Search is case-sensitive.", "info");
        else await ctx.ui.editor("Parent excerpts — local preview only; Enter and Esc both close", matches);
      } catch (error) {
        if (before !== revision) return;
        const reason = error instanceof ParentLookupError ? error.message : "File missing, unreadable, or invalid.";
        ctx.ui.notify(`Unable to search the parent session. ${reason}`, "warning");
      }
    },
  });
}
