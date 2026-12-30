import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import restart from "./restart.ts";
import parentContext from "./parent-context.ts";

/** One compaction owner. Pi still owns the session log and provider requests. */
export default async function contextBundle(pi: ExtensionAPI) {
  // Upstream ships TS source rather than a typed public entry point. Resolve its
  // pinned entry at runtime; the loader integration test checks the boundary.
  const entry = createRequire(import.meta.url).resolve("@foliox/transparent-compact-pi/extensions/index.ts");
  const { default: transparentCompact } = await import(pathToFileURL(entry).href);
  if (typeof transparentCompact !== "function") throw new Error("Transparent Compact did not export an extension factory");
  await transparentCompact(pi);
  const skill = resolve(dirname(entry), "../skills/context-retrieval/SKILL.md");
  pi.on("resources_discover", () => ({ skillPaths: [skill] }));
  // Request projection stays out of the default bundle: the real-session replay
  // found its automatic path either idle or evidence-losing. Opt in explicitly
  // when working on it; compaction, restart, and parent lookup stay loaded.
  const requestProjection = process.env.PI_CONTEXT_PROJECTION === "1"
    ? (await import("./projection.ts")).default(pi)
    : undefined;
  restart(pi, requestProjection);
  parentContext(pi);
}
