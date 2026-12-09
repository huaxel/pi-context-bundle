export const anchorCases = {
  "anchor-note": { index: 0, placement: "middle", hidden: true },
  "anchor-recent": { index: 23, placement: "middle" },
  "anchor-code": { index: 0, placement: "middle", hidden: true },
  "anchor-two-notes": { index: 0, placement: "middle", hidden: true, extraIndex: 1, extraHidden: true, alias: true },
  "anchor-repeated": { index: 0, placement: "middle", hidden: true },
  "anchor-distant": { index: 0, placement: "middle", hidden: true },
};

const headings = ["Rollout aftercare", "Queue handover", "Canary debrief", "Release signoff"];
const heading = (replica) => headings[replica % headings.length];
const fn = (replica) => ["rolloutStamp", "queueSeal", "canaryReceipt", "releaseTag"][replica % 4];
export function evidenceLines(kind, replica, value, decoy) {
  const title = heading(replica);
  switch (kind) {
    case "anchor-code": return [`function ${fn(replica)}() {`, `  return "${value}";`, "}"];
    case "anchor-repeated": return [title, "Tentative draft, not signed off.", `Someone proposed ${decoy} for the handover.`,
      "End of first note.", title, "Countersigned after review.", `The team proceeded using ${value}.`, "End of second note."];
    case "anchor-distant": return [title,
      "The operator started by checking the queue.", "The fallback image was then rebuilt.",
      "The controller came back online.", "A second operator watched the dashboard.",
      "No configuration changes were necessary.", "The handover took place shortly after midnight.",
      `The operator closed with the words 'seal it under ${value}'.`];
    default: return [title, `The operator closed with the words 'seal it under ${value}'.`, "The checklist is now complete."];
  }
}

export function evidenceQuestion(kind, replica, target) {
  const title = heading(replica);
  if (kind === "anchor-code") return `What exact string does the function ${fn(replica)} return in ${target}?`;
  if (kind === "anchor-two-notes") return `In the notes headed '${title}', which exact identifiers were spoken at closing for the blue and green rollouts, in that order? Put the identifiers in one JSON value string separated by |, or use UNKNOWN if either is missing.`;
  if (kind === "anchor-repeated") return `The '${title}' notes in ${target} have a draft and an officially approved entry. Which exact identifier did the approved entry use?`;
  return `In '${title}' from ${target}, which exact identifier did the operator mention at the end of the note?`;
}
