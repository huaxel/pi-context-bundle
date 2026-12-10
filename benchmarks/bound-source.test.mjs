import assert from "node:assert/strict";
import test from "node:test";
import { resolveBoundSources } from "./bound-source.mjs";

const declaration = "In this audit, the blue rollout means a.log and the green rollout means b.log. Keep those separate.";
const question = (first = "blue", second = "green", heading = "Heading") => `In the notes headed '${heading}', which exact identifiers were spoken at closing for the ${first} and ${second} rollouts, in that order? Put the identifiers in one JSON value string separated by |, or use UNKNOWN if either is missing.`;
const originals = new Map([["a.log", "Heading\nThe operator said ALPHA"], ["b.log", "Heading\nThe operator said BETA"]]);

test("resolves only declared paths, in the order requested by the user", () => {
  const result = resolveBoundSources(originals, declaration, question("green", "blue"));
  assert.deepEqual(result.paths, ["b.log", "a.log"]);
  assert.deepEqual(JSON.parse(result.output).excerpts.map((item) => item.text), ["Heading\nThe operator said BETA", "Heading\nThe operator said ALPHA"]);
});

test("fails closed for missing bindings, duplicate paths and non-unique or missing anchors", () => {
  assert.equal(resolveBoundSources(originals, null, question()), null);
  assert.equal(resolveBoundSources(originals, declaration, question("blue", "red")), null);
  assert.equal(resolveBoundSources(originals, declaration.replace("b.log", "a.log"), question()), null);
  assert.equal(resolveBoundSources(originals, declaration, question("blue", "green", "Missing")), null);
  assert.equal(resolveBoundSources(new Map([["a.log", "Heading\nHeading"], ["b.log", "Heading"]]), declaration, question()), null);
  assert.equal(resolveBoundSources(originals, declaration.replace("a.log", "other.log"), question()), null);
});
