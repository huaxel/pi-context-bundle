import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const host = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", host));
const npmEntry = process.env.npm_execpath;
assert.ok(npmEntry, "run this check with npm run verify:pack");
const scratch = mkdtempSync(join(tmpdir(), "pi-context-pack-"));
const npm = (args, cwd) => execFileSync(process.execPath, [npmEntry, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
try {
  const [artifact] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], pkg));
  const files = artifact.files.map(({ path }) => path);
  assert.ok(files.includes("node_modules/@foliox/transparent-compact-pi/extensions/index.ts"));
  assert.ok(files.includes("node_modules/@foliox/transparent-compact-pi/skills/context-retrieval/SKILL.md"));
  assert.ok(files.includes("projection.ts") && files.includes("projection-policy.ts") && files.includes("transparent-compact.ts"));
  assert.ok(files.includes("CHANGELOG.md"), "release notes ship with the package");
  assert.ok(!files.some((path) => path.startsWith("node_modules/@earendil-works/") || path.startsWith("node_modules/typebox/")));
  assert.ok(!files.some((path) => path.startsWith(".pi/")), "local pilot settings do not ship");
  writeFileSync(join(scratch, "package.json"), '{"name":"pi-context-pack-test","private":true}\n');
  npm(["install", "--ignore-scripts", "--legacy-peer-deps", "--offline", "--no-audit", "--no-fund", join(scratch, artifact.filename)], scratch);

  const entry = join(scratch, "node_modules/@juanbenjumea/pi-context-bundle/index.ts");
  const { extensions, errors } = await loadExtensions([entry], scratch);
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  const [bundle] = extensions;
  assert.equal(bundle.handlers.get("session_before_compact")?.length, 1);
  assert.equal(bundle.handlers.get("context_with_system")?.length, 1, "projection is opt-in, only the compactor loads by default");
  assert.ok(bundle.tools.has("context_lookup") && bundle.tools.has("propose_restart") && bundle.tools.has("parent_lookup"));
  assert.equal(bundle.tools.has("projection_state"), false, "projection tools stay out of the default surface");
  assert.ok(bundle.commands.has("restart") && bundle.commands.has("context") && bundle.commands.has("context-parent"));
  const [discover] = bundle.handlers.get("resources_discover");
  const resources = await discover({ type: "resources_discover", reason: "startup" });
  assert.match(readFileSync(resources.skillPaths[0], "utf8"), /name: context-retrieval/);

  process.env.PI_CONTEXT_PROJECTION = "1";
  try {
    const opted = await loadExtensions([entry], scratch);
    assert.deepEqual(opted.errors, []);
    const [projectionBundle] = opted.extensions;
    assert.ok(projectionBundle.tools.has("projection_state") && projectionBundle.tools.has("projection_unfold"));
    assert.equal(projectionBundle.handlers.get("context_with_system")?.length, 2, "opt-in projection loads its request hook");
  } finally {
    delete process.env.PI_CONTEXT_PROJECTION;
  }
  console.log("Packed bundle installs offline, loads one compaction handler, registers restart tooling, resolves its recovery skill, and loads opt-in projection");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
