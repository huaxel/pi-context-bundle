# Changelog

## 0.5.0 - 2026-12-31

- **Projection is opt-in**: the default bundle now loads compaction, restart,
  parent lookup, and `/pin` without registering the five projection tools or
  request hook. Set `PI_CONTEXT_PROJECTION=1` before starting Pi to load request
  projection. The real-session replay found the production gate idle and forced
  pressure projection evidence-losing and costlier.
- **No uncached gate relaxation**: two responses without cache reads no longer
  disable the catalog cache-cost gate. The offline replay showed that relaxed
  path trimming old evidence for little gain.
- **No automatic pressure bypass**: crossing 65% context usage no longer
  disables the cache-cost gate for projection elision. Explicit model folds and
  scopes still commit under pressure, and the replay pressure arm now uses a
  test-only gate override.

## 0.4.1

- **Projection safety guards**: `projection_fold` and `projection_scope` are
  refused on request formats or checkpoints that cannot safely rewrite an earlier
  result and in `off` mode; pending folds no longer commit when the cache-cost
  gate blocks a batch advance.
- **Fold state separated from recovery cache**: active fold notes survive
  recovery-archive eviction, oversized scoped results keep their fold note, and
  unfolding a fold-only result clears it from state.
- **Parent lookup and release checks**: `parent_lookup` pagination reuses the
  expanded block and stops scanning early; path keys normalize `./` and Windows
  separators; release-note checks skip already-tagged versions.

## 0.4.0

- **Refold cache fix**: refolding an already-committed fold now keeps its active
  note in requests until the replacement commits, instead of reverting a warm
  cached prefix to the original result; `projection_state` labels it
  `[folded, update pending]`.
- **Leaner projection tool declarations**: trimmed the five `projection_*`
  descriptions and prompt snippets, cutting fixed per-request tool schema text
  by about 1,100 characters (~300 tokens) without changing names, parameters,
  or behavior.
- **Pinned sources reach handoffs**: active `/context projection pin` targets
  are appended as a `## Pinned sources` section to the reviewed `/restart`
  handoff draft only, separate from `/pin` constraints and still excluded from
  the handoff generation request.
- **Content-aware handoff budget**: `/restart` and `/context` readiness now
  estimate history tokens per content instead of one flat bytes-per-token
  constant: one token per three ASCII characters, UTF-8-weighted tokens for
  non-ASCII text, and two characters per token for long base64/hex-like runs, so
  dense tool output is not under-counted. Oversized-message clipping uses the
  same estimate and never splits a code point.
- **Workspace snapshot commit and dirty count**: `/restart --workspace` now
  states the current short commit (or `no commit yet`) and the number of dirty
  paths alongside the branch and bounded status lines, still without file
  contents and still excluded from the generation request.
- **Anthropic projection exclusion documented**: Anthropic Messages remains
  outside the projection allowlist because preserved-thinking models bind
  thinking-block signatures to the exact system prompt, tools, and earlier
  messages (Claude docs, prefix checks on thinking blocks).
- **Anchored parent lookup with bounded expand**: `parent_lookup` previews now
  label each match with a candidate id (#1..#6), entry id, and 1-based line
  number; passing `expand` with a candidate returns that tool/user/assistant
  text block in full, paginated at 8,000 characters with a `cursor`, and
  reports invalid or missing candidates. `/context-parent` uses the same
  anchored preview. Control characters remain sanitized and only the recorded
  parent branch is searched.
- **Observed-cache gate calibration**: after two provider responses with prompt token usage but no
  cache reads or writes, the projection gate treats the session as uncached and
  stops applying catalog cache-cost throttling until cache reads appear. `/context`
  reports `no cache observed, gate relaxed` while it is in effect; warm caches
  and sessions with fewer responses keep the catalog ratios.
- **Working notes ledger** (`projection_note`): a bounded session-scoped list of
  up to 10 typed notes (`fact`, `dead_end`, `decision`, `open`), appended at the
  end of each request as `<working-notes>` only when non-empty and included as a
  `## Working notes` section in reviewed `/restart` handoffs (never in the
  generation request). In memory only; cleared with the session or branch.
  Evidence: Self-Context (arXiv 2612.01681), in its flat schema-safe form.
- **Subtask scopes** (`projection_scope action "open"|"close"`): the model marks
  a multi-step subtask with a goal and closes it with a one-line result; every
  unpinned tool result inside that span collapses to a note carrying the result
  and stays restorable with `projection_unfold`. Reuses the batched fold commit
  timing, leaves reasoning and tool pairing intact, and never edits the session.
  Evidence: Spine (arXiv 2610.37224), in its protocol-safe in-place form.
- **Stale-read stubs**: an old `read` result whose file a later `edit` or `write`
  changed is replaced by a stub naming the change instead of sending a stale
  snapshot; a read after the write is kept. Restorable like other shortenings,
  opt-out via `elideStaleReads`, and pins and backoff still win. Evidence: CORVUS
  (arXiv 2607.22711).
- **Batched fold commits**: `projection_fold` waits for a cheap prefix rewrite
  instead of invalidating a warm cache: the next cold-cache response, window
  pressure, a batch horizon move, or `/context projection commit`. Pending
  folds show as `[fold pending]` in `projection_state`. Evidence: ReFold
  (arXiv 2610.07863) and Contexture (arXiv 2611.26980).
- **Model-driven fold** (`projection_fold <target> with a note`): the model
  replaces a finished tool result with its own one-line note, including the
  newest results request projection never shortens, and `projection_unfold`
  restores the original and removes the fold. Pins outrank folds, and the saved
  session is untouched.
- **Live context gauge** (`/context gauge on|off`, off by default): appends one
  line at the end of each request with the share of the window in use and how to
  work at that pressure. Silent below half the window; above 75% it points at
  recovery and pins instead of re-reading. Appended last, so the cached prefix
  is unchanged. Evidence: arXiv 2611.34147 §6 and arXiv 2606.30005.
- **Model-side context state** (`projection_state`): the model can read window
  use, what the last request omitted or would omit, which results are restorable
  verbatim, and active pins, instead of inferring its own context size.
- **Recoverable elisions** (`projection_unfold <target>`): an omitted or
  shortened tool result is returned verbatim by label, tool-call id, or a
  substring of tool and target, paginated for large originals, so recovery does
  not require re-running a slow or side-effecting command. Originals are held in
  memory for the session (48 results or 4 MB) and never written.
- **Signalling tails**: a shortened result now starts its tail on a whole line,
  and when the closing paragraph reports a failure the paragraph is kept from
  its start, so a test or build summary survives instead of a mid-block slice.
- **Session counters** in `/context`: responses observed, tokens actually
  trimmed, gate skips, re-fetches, and the provider-reported share of prompt
  tokens read from cache. In memory only; the session record is untouched.
- **Superseded results**: an old tool result whose exact target was called again
  later (a re-read file, a re-run command) becomes a one-line stub in the
  request, since a newer result for the same target stays in the request.
  Pins and re-fetch backoff still win, and `elideSuperseded: false` restores the
  old head/tail behavior.
- **Projection preview** (`/context projection preview`) and a "Largest" line in
  `/context`: report the counts and the biggest individual savings behind the
  last measured request, locally.
- **Projection pins** (`/context projection pin <target>`, `unpin`): keep a chosen
  old tool target's arguments, result, and screenshots verbatim in the request
  for the rest of the session. Pins never edit the saved session.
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
