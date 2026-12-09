import assert from "node:assert/strict";
import test from "node:test";
import { findCandidates, expandCandidates, CANDIDATE_PREVIEW_BYTES, CANDIDATE_EXPANSION_BYTES } from "./evidence-candidates.mjs";

const request = (path, anchor = "Heading") => ({ path, anchor });

test("returns two labelled same-source candidates and signals additional matches", () => {
  const originals = new Map([["a", "Heading\nDraft\nOld\nHeading\nApproved\nNew\nHeading\nOther"]]);
  const result = findCandidates(originals, { requests: [request("a")] });
  const [source] = JSON.parse(result.output).results;
  assert.equal(source.more, true);
  assert.deepEqual(source.matches.map((m) => [m.id, m.line, m.text]),
    [["c1", 1, "Heading\nDraft\nOld"], ["c2", 4, "Heading\nApproved\nNew"]]);
  assert.equal(expandCandidates(result.issued, { ids: ["c3"] }), null);
  assert.equal(expandCandidates(result.issued, { ids: ["c1", "c2"] }), null);
});

test("expands a selected candidate far enough to retrieve a distant value", () => {
  const originals = new Map([["a", ["Heading", "one", "two", "three", "four", "five", "six", "value", "sentinel", "outside"].join("\n")]]);
  const result = findCandidates(originals, { requests: [request("a")] });
  assert.ok(!result.output.includes("value"));
  const expanded = expandCandidates(result.issued, { ids: ["c1"] });
  assert.match(expanded.output, /value/);
  assert.ok(!expanded.output.includes("outside"));
});

test("caps UTF-8 previews and rejects unknown paths, extra sources, and invalid selections", () => {
  const originals = new Map([["a", `Heading${"€".repeat(1_000)}`], ["b", `Heading${"€".repeat(1_000)}`]]);
  const found = findCandidates(originals, { requests: [request("a"), request("b")] });
  const expanded = expandCandidates(found.issued, { ids: ["c1", "c2"] });
  assert.ok(Buffer.byteLength(found.output) <= CANDIDATE_PREVIEW_BYTES);
  assert.ok(Buffer.byteLength(expanded.output) <= CANDIDATE_EXPANSION_BYTES);
  assert.ok(JSON.parse(expanded.output).results.every(({ clipped, text }) => clipped && !text.includes("�")));
  for (const requests of [[request("missing")], [request("a"), request("a")], [request("a"), request("b"), request("a")]]) {
    assert.equal(findCandidates(originals, { requests }), null);
  }
  for (const ids of [[], ["c1", "c1"], ["c1", "c2", "c3"]]) assert.equal(expandCandidates(found.issued, { ids }), null);
});
