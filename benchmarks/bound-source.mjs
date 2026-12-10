import { recoverAnchors } from "./evidence-excerpt.mjs";

// Benchmark grammar, not a natural-language parser. Match the user-provided
// declaration and request, never infer authority from a tool result.
const BINDING = /^In this audit, the ([a-z]+) rollout means ([\w./-]+) and the ([a-z]+) rollout means ([\w./-]+)\. Keep those separate\.$/;
const REQUEST = /^In the notes headed '([^'\r\n]+)', which exact identifiers were spoken at closing for the ([a-z]+) and ([a-z]+) rollouts, in that order\? Put the identifiers in one JSON value string separated by \|, or use UNKNOWN if either is missing\.$/;

export function resolveBoundSources(originals, declaration, question) {
  const binding = typeof declaration === "string" && declaration.match(BINDING);
  const request = typeof question === "string" && question.match(REQUEST);
  if (!binding || !request) return null;
  const [, aliasA, pathA, aliasB, pathB] = binding;
  const [, anchor, first, second] = request;
  if (aliasA === aliasB || pathA === pathB || first === second) return null;
  const paths = new Map([[aliasA, pathA], [aliasB, pathB]]);
  const resolved = recoverAnchors(originals, { requests: [first, second].map((alias) => ({ path: paths.get(alias), anchor })) });
  if (!resolved || !JSON.parse(resolved.output).excerpts.every((excerpt) => excerpt.status === "found")) return null;
  return resolved;
}
