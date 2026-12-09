import assert from "node:assert/strict";
import test from "node:test";
import { EXCERPT_MAX_BYTES, recoverAnchors, recoverExcerpts } from "./evidence-excerpt.mjs";

const args = (...requests) => ({ requests: requests.map(([path, field]) => ({ path, field })) });

test("returns at most two exact field lines, never surrounding log content", () => {
  const originals = new Map([
    ["a", "background\r\nrelease_ref=A12\r\nprivate_padding=ignored"],
    ["b", "old_release_ref=OLD\nrelease_ref=B34"],
  ]);
  const result = recoverExcerpts(originals, args(["a", "release_ref"], ["b", "release_ref"]));
  assert.deepEqual(result.paths, ["a", "b"]);
  assert.deepEqual(JSON.parse(result.output).excerpts.map((e) => e.line), ["release_ref=A12", "release_ref=B34"]);
  assert.ok(Buffer.byteLength(result.output) <= EXCERPT_MAX_BYTES);
});

test("does not guess at missing, repeated, or overlong values", () => {
  const logs = new Map([["a", "ref=A\nref=B"], ["b", `other=O\nlong=${"€".repeat(45)}`]]);
  const first = recoverExcerpts(logs, args(["a", "ref"], ["b", "ref"]));
  const second = recoverExcerpts(logs, args(["b", "long"]));
  assert.deepEqual(JSON.parse(first.output).excerpts.map((e) => e.status), ["ambiguous", "not_found"]);
  assert.equal(JSON.parse(second.output).excerpts[0].status, "line_too_large");
  assert.ok(!first.output.includes("ref=A") && !first.output.includes("ref=B"));
});

test("refuses unknown sources, duplicate paths, over-budget JSON, and invalid requests", () => {
  const escapedPath = "\"".repeat(128);
  const anotherEscapedPath = "\\".repeat(128);
  const logs = new Map([["a", "ref=A"], [escapedPath, `ref=${"\"".repeat(114)}`],
    [anotherEscapedPath, `ref=${"\\".repeat(114)}`]]);
  for (const invalid of [undefined, { requests: [null] }, args(), args(["a", "ref="], ["a", "ref"]),
    args(["a", "ref"], ["a", "ref"]), args(["../../outside", "ref"]),
    args(["a", "ref"], ["a", "ref"], ["a", "ref"]), args([escapedPath, "ref"], [anotherEscapedPath, "ref"])]) {
    assert.equal(recoverExcerpts(logs, invalid), null);
  }
});

test("literal recovery returns only neighboring lines around one unique anchor", () => {
  const logs = new Map([["a", "outside left\r\nlead one\r\nlead two\r\nfunction a()\r\nreturn 42\r\nclose\r\noutside right"]]);
  const result = recoverAnchors(logs, { requests: [{ path: "a", anchor: "a()" }] });
  assert.deepEqual(JSON.parse(result.output).excerpts, [{ path: "a", anchor: "a()", status: "found",
    text: "lead one\nlead two\nfunction a()\nreturn 42\nclose" }]);
});

test("literal recovery reports unsafe ambiguity instead of picking an arbitrary match", () => {
  const logs = new Map([["a", `Heading\n${"x".repeat(400)}\nHeading\nonly one`]]);
  for (const [anchor, status] of [["Heading", "ambiguous"], ["heading", "not_found"], ["only", "excerpt_too_large"]]) {
    const result = recoverAnchors(logs, { requests: [{ path: "a", anchor }] });
    assert.deepEqual(JSON.parse(result.output).excerpts, [{ path: "a", anchor, status }]);
  }
  assert.equal(recoverAnchors(logs, { requests: [{ path: "a", anchor: "\nHeading" }] }), null);
});
