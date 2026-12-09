# Changelog

## Unreleased

- Keep reasoning replay intact on both Chat Completions and Responses. Preserve
  Responses item IDs to avoid duplicate tool results.
- Keep an applied projection horizon when the cache-cost gate rejects advancing
  it, and base argument aging and savings limits on the batched horizon.
  Evaluate new batches using additional savings after the cap and notice cost,
  and partially shorten a large text result when it would exceed the cap.
- Use the active model's catalog cache prices for the projection gate when
  available. Report-only remains the session default.
- Trigger refetch protection only for new tool calls with the same identifiable
  target. Long targets no longer match on a shared prefix.
- Preserve direct recovery results, cancel parent lookup between reads, and
  close parent files if validation fails. Scan long parent records without
  re-scanning their accumulated text after every read.
- Use the same handoff budget checks in `/context` and `/restart`, and honor
  the active filter revision when drafting a handoff.

## 0.3.0

- **Request projection in `/context`**: default to report-only, with session-scoped
  apply and off controls. Projection never edits the saved session and does not
  require the standalone projection extension.

## 0.2.0

- **`/context`** — local view of Pi's usage estimate, rough retained-message counts, compaction checkpoints, staged handoff state, and whether the retained history would fit a handoff request for the active model.
- **`/context-parent <text>` and the `parent_lookup` tool** — verbatim search of the session a restart replaced, including text archived by compaction. Searches only the recorded branch, stays in the session directory, and handles long sessions by streaming (up to 512 MiB / 400,000 entries). Matching is literal and ignores case.
- **`/restart` presets** — `--debug`, `--review`, and `--plan` change what a generated handoff emphasises; the consent and review steps are unchanged.
- **`/restart --workspace`** — adds a bounded Git branch/status snapshot (no file contents) to the review draft. It is collected after generation, so it reaches the model only if you keep it and submit.
- **`/restart --model <provider/id>`** — draft with a specific configured model, using its context limits and naming it in the consent dialog. The active and replacement sessions keep their own model.
- **Handoff safeguards** — invalid input is rejected before consent, history is bounded by the model's window, every handoff requires an editable review before a session switch, and a changed conversation aborts submission instead of replacing the wrong session.
- **More history fits** — the handoff budget counts tokens rather than bytes, so roughly three times more retained text fits in the same window.
- **`/pin <constraint>`** keeps constraints verbatim across a restart by appending them to the reviewed draft (never to the generation request or compaction).
- **`Ctrl+Shift+R`** prepares `/restart --staged` when a draft is already staged.
- **Visible cancellation** — closing the review editor now reports that no session was started.

## 0.1.0

- Initial bundle: Transparent Compact as the single compaction owner, `/restart`, and the `propose_restart` tool.
