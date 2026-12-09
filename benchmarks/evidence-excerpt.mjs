export const EXCERPT_MAX_BYTES = 768;
export const EXCERPT_MAX_SOURCES = 2;

function tool(name, description, selector) {
  return { type: "function", name, strict: true, description,
    parameters: { type: "object", additionalProperties: false, required: ["requests"], properties: {
      requests: { type: "array", items: { type: "object", additionalProperties: false, required: ["path", selector],
        properties: { path: { type: "string" }, [selector]: { type: "string" } } } },
    } },
  };
}
export const excerptTool = tool("recover_excerpts",
  "Return matching field lines from up to two original tool results. Ask for all missing sources together. Use the exact source path and field name.", "field");
export const anchorTool = tool("recover_anchors",
  "Search up to two original tool results by case-sensitive literal substring. If a substring uniquely matches one line, return that line plus up to two on either side. Multiple matching lines are ambiguous. Batch all missing sources; use exact paths and short literal anchors, not regular expressions.", "anchor");

// Only the synthetic session's original in-memory results can be accessed.
function recover(originals, args, selector, valid, matchingLine) {
  const requests = args?.requests;
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > EXCERPT_MAX_SOURCES) return null;
  const paths = new Set();
  const excerpts = [];
  for (const request of requests) {
    const path = request?.path;
    const query = request?.[selector];
    if (typeof path !== "string" || path.length > 128 || !originals.has(path) || paths.has(path)
      || typeof query !== "string" || !valid(query)) return null;
    paths.add(path);
    excerpts.push({ path, [selector]: query, ...matchingLine(originals.get(path).split(/\r?\n/), query) });
  }
  const output = JSON.stringify({ excerpts });
  if (Buffer.byteLength(output) > EXCERPT_MAX_BYTES) return null;
  return { paths: [...paths], output };
}

export function recoverExcerpts(originals, args) {
  return recover(originals, args, "field", (field) => /^[a-z][a-z0-9_]{0,31}$/.test(field), (lines, field) => {
    const matches = lines.filter((line) => line.startsWith(`${field}=`));
    if (matches.length !== 1) return { status: matches.length ? "ambiguous" : "not_found" };
    if (Buffer.byteLength(matches[0]) > 120) return { status: "line_too_large" };
    return { status: "found", line: matches[0] };
  });
}

export function recoverAnchors(originals, args) {
  return recover(originals, args, "anchor", (anchor) => Buffer.byteLength(anchor) <= 64 && anchor.trim().length >= 3
    && !/[\r\n]/.test(anchor), (lines, anchor) => {
    const index = lines.findIndex((line) => line.includes(anchor));
    if (index < 0) return { status: "not_found" };
    if (lines.findIndex((line, i) => i > index && line.includes(anchor)) >= 0) return { status: "ambiguous" };
    const preview = lines.slice(Math.max(index - 2, 0), index + 3).join("\n");
    if (Buffer.byteLength(preview) > 320) return { status: "excerpt_too_large" };
    return { status: "found", text: preview };
  });
}
