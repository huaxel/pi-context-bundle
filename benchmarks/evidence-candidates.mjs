const MAX_SOURCES = 2;
const MAX_MATCHES_PER_SOURCE = 2;
export const CANDIDATE_PREVIEW_BYTES = 1_536;
export const CANDIDATE_EXPANSION_BYTES = 2_048;

export const candidateTool = { type: "function", name: "find_candidates", strict: true,
  description: "Find up to two case-sensitive literal matches per source. Returns short line previews and candidate IDs. Batch up to two source paths in one call.",
  parameters: { type: "object", additionalProperties: false, required: ["requests"], properties: {
    requests: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", "anchor"],
      properties: { path: { type: "string" }, anchor: { type: "string" } } } },
  } },
};
export const expandTool = { type: "function", name: "expand_candidates", strict: true,
  description: "If previews lack exact evidence, expand up to two returned candidate IDs in one call, with at most one candidate per source. Returns nearby lines after the match.",
  parameters: { type: "object", additionalProperties: false, required: ["ids"], properties: {
    ids: { type: "array", items: { type: "string" } },
  } },
};

function clip(text, limit) {
  let bytes = 0;
  let out = "";
  for (const point of text) {
    bytes += Buffer.byteLength(point);
    if (bytes > limit) return { text: out, clipped: true };
    out += point;
  }
  return { text: out, clipped: false };
}
function bounded(value, max) {
  const output = JSON.stringify(value);
  return Buffer.byteLength(output) <= max ? output : null;
}

export function findCandidates(originals, args) {
  const requests = args?.requests;
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > MAX_SOURCES) return null;
  const paths = new Set();
  const issued = new Map();
  const results = [];
  for (const request of requests) {
    const path = request?.path;
    const anchor = request?.anchor;
    if (typeof path !== "string" || path.length > 128 || !originals.has(path) || paths.has(path)
      || typeof anchor !== "string" || anchor.trim().length < 3 || Buffer.byteLength(anchor) > 64 || /[\r\n]/.test(anchor)) return null;
    paths.add(path);
    const lines = originals.get(path).split(/\r?\n/);
    const matches = [];
    let more = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(anchor)) continue;
      if (matches.length >= MAX_MATCHES_PER_SOURCE) { more = true; break; }
      const id = `c${issued.size + 1}`;
      issued.set(id, { path, lines, index: i });
      matches.push({ id, line: i + 1, ...clip(lines.slice(i, i + 3).join("\n"), 144) });
    }
    results.push({ path, anchor, matches, more });
  }
  const output = bounded({ results }, CANDIDATE_PREVIEW_BYTES);
  return output === null ? null : { output, issued, paths: [...paths] };
}

export function expandCandidates(issued, args) {
  const ids = args?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_SOURCES) return null;
  const paths = new Set();
  const results = [];
  for (const id of ids) {
    const candidate = issued.get(id);
    if (!candidate || paths.has(candidate.path)) return null;
    const { path, lines, index } = candidate;
    paths.add(path);
    const start = Math.max(0, index - 2);
    results.push({ id, path, startLine: start + 1, ...clip(lines.slice(start, index + 9).join("\n"), 720) });
  }
  const output = bounded({ results }, CANDIDATE_EXPANSION_BYTES);
  return output === null ? null : { output, paths: [...paths] };
}
