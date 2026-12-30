# Pi Context Bundle

One extension for verbatim checkpoints, recovery, and user-reviewed session
handoffs. Request projection is optional and off by default. Transparent Compact owns compaction and recovery; this package adds
`/restart` and a `propose_restart` tool that can draft, but never start, a new
session, plus local inspection (`/context`), parent-session recovery
(`/context-parent`, `parent_lookup`), and session-scoped pinned constraints
(`/pin`). No VCC or automatic restarts are included.

## Local trial

```sh
cd "$HOME/projects/pi-extensions/pi-context-bundle"
npm ci --ignore-scripts
pi -ne -ns -e "$PWD/index.ts"
```

Start a fresh session. `-ne` prevents duplicate hooks and also disables
unrelated extensions, including extension-loaded providers. `-ns` prevents
loading a second copy of the recovery skill from the normal profile. Choose a model Pi
supports directly. The trial does not change settings or migrate old sessions.

Set `MECH_COMPACT_MAIN_AGENT_LOOKUP=1` **before** launching a fresh session to
try direct search/list/read tools instead of `context_lookup` / `context_expand`.

At a phase boundary, the model can call `propose_restart`. Run `/restart --staged`
to review and submit its draft before sending another message or changing
branches or sessions. `/restart [goal]` asks for consent to generate a
handoff from retained conversation text, then lets you edit or cancel the draft
before sending it in a new session. If the full retained text exceeds the request
budget, generation uses only the most recent text and discloses that before sending.
The budget is a conservative content-aware token estimate: one token per three
ASCII characters, one token per CJK character (three UTF-8 bytes), and two
characters per token for long base64/hex-like runs, so dense tool output is not
under-counted into a provider oversize error.
Generated handoffs honor the active `/filter-turns` revision instead of sending
superseded checkpoint text. The consent dialog flags full-fidelity turns that
won't be expanded in the textual handoff.
`Ctrl+Shift+R` prepares the staged command when a draft is ready.

Choose a preset to focus a generated handoff:

- `/restart --debug [goal]`: reproduction, observed failure, and next check.
- `/restart --review [goal]`: change scope, risks, and checks actually run.
- `/restart --plan [goal]`: constraints, open decisions, and next milestone.

Use at most one preset. You can combine it with `--workspace`, before the goal.
Use `--` before a literal goal that starts with a recognized flag.

Use `/pin <constraint>` to keep a constraint verbatim across a restart. Pinned
text is appended to the handoff draft as `## Pinned constraints`, so you see and
edit it in review. It is deliberately not part of the generation request, and it
is never injected into compaction or normal turns; `/pin` alone shows the list,
`/pin --clear` drops it; `/pin -- --clear` pins that literal text. Pins are session-scoped and cleared when the session
changes or a restart completes.

Use `/restart --model <provider/id> [goal]` to draft with a different configured
model. This uses its context limits and names it in the consent dialog. It does
not change the active or replacement session's model selection. An unknown
model is rejected rather than falling back to the current model.

Use `/restart --workspace [goal]` to add a bounded Git status snapshot (current
short commit or `no commit yet`, dirty path count, branch, and up to 12 status
lines, no file contents) to the review draft in a trusted
project. The snapshot is collected after generation, so it only goes to the
model if you leave it in the draft and submit it. If Git status is unavailable,
you can still review the handoff without it.

After a saved restart, `/context-parent <literal text>` searches the original
user, assistant, and tool-result text on the exact branch you left, including
text archived by compaction or omitted from model context by a context edit.
Search is literal and ignores case, and shows at most six excerpts in a local
preview; nothing is sent to the model. In that new session the model can also
call `parent_lookup` with the same search when you ask it to recover an exact
earlier detail: it returns verbatim excerpts with a source note, never a
summary, and each call appears in the transcript as a tool call. Each excerpt
is anchored with a candidate id (#1..#6), entry id, and 1-based line number
within its text block; `parent_lookup` with `expand: "#1"` (and the same query)
returns that whole block instead of previews, capped at 8,000 characters per
page with a `cursor` for longer blocks, and invalid or missing candidates are
reported rather than guessed. Neither path follows more than the one recorded
parent. Lookup only works in the original
restart child (not a fork), for restarts made with this version whose parent
file is still in the same session directory (at most 512 MiB and 400,000 entries).
The scan indexes entry links and buffers one record at a time; a single large
record can still use substantial memory.

Run `/context` for a local view of the active model's context usage estimate,
rough retained-message counts by category, compaction checkpoints on the active
branch, and staged handoff state. The category figures reflect the saved session
projection after compaction and context edits, not the final provider request.

### Request projection (opt-in)

Request projection is not loaded by default. Set `PI_CONTEXT_PROJECTION=1` before
starting Pi to enable its request hook, five model tools, and `/context projection`
controls. The default bundle keeps compaction, restart, parent lookup, and `/pin`
without registering projection tools or injecting their prompt snippets.

The same inspector shows the **last measured request**, separately from the saved
conversation and compaction checkpoints. A new session starts in **report only**:
automatic projection changes no requests. Use `/context projection apply` to opt in for this
session, `/context projection report` to measure without trimming, or
`/context projection off` to stop measuring. Explicit model actions
(`projection_fold`, `projection_scope`, `projection_note`, and the gauge) work in
report mode, except that folds and scopes are refused in off mode and on request
formats or checkpoints that cannot safely rewrite an earlier result. No settings
or measurement logs are written by projection.

Use `/context projection preview` for a one-line account of what the next
apply-mode request would omit: counts by kind and the largest individual items.
It works from the last measured request, so send one message in report mode
first, and it changes nothing.

Once a request has been measured, the same inspector adds a `Session:` line:
responses observed, estimated tokens actually trimmed, gate skips, re-fetches,
and the share of prompt tokens the provider served from cache. Those counters
are for judging whether apply mode is safe here. They live in memory only and
are cleared when the session or mode changes; projection still writes no logs.
They also calibrate the cache-cost gate: after two observed responses with prompt token usage but no
cache reads or writes, the gate treats this provider as uncached and stops
throttling horizon moves until cache reads appear (`/context` shows
`no cache observed, gate relaxed`). With fewer responses or a warm cache, the
catalog price ratios still decide.

Use `/context projection pin <target>` to protect an old source you expect to
need, such as part of a file path, URL, or command. A pin matches any old tool
call target containing that text and keeps its arguments, result, and
screenshots verbatim in the request; it changes nothing in the saved session.
`/context projection pin` lists active pins, `/context projection unpin <target>`
drops one, and `/context projection unpin` clears them. Pins are session-scoped:
starting or switching sessions clears them. Active projection pins also appear as
a `## Pinned sources` section in the reviewed `/restart` handoff draft (never in
the generation request), separate from `/pin` constraints under
`## Pinned constraints`.

Five tools give the model its own context state, so it can recover instead of
guessing:

- `projection_state` reports window use, what the last request omitted or would
  omit, which omitted results are restorable verbatim, and active pins. It reads
  state and changes nothing.
- `projection_unfold <target>` returns the original text of one shortened or
  omitted result, addressed by its `projection_state` label, its tool-call id, or
  a substring of tool and target. Long originals are paginated with a cursor.
  Prefer it to re-running a command that is slow or has side effects.
- `projection_fold <target> with a note` is the reverse: the model replaces one
  finished result with its own one-line note (at most 400 characters), wherever
  that result sits, including the newest ones projection never shortens. Keep
  the finding, the number, or the failure reason rather than the transcript. A
  target the user pinned is refused; folding does not edit the saved session.
  A fold rewrites the cached prefix from its result onward, so while the prefix
  is warm it waits for a cold-cache turn, window pressure, a batch boundary
  projection is rewriting anyway, or `/context projection commit` (ReFold,
  arXiv 2610.07863; Contexture, arXiv 2611.26980). `projection_state` marks a
  waiting fold `[fold pending]`.
- `projection_scope <action>` opens or closes an explicit subtask scope. With
  `action: "open"` and a short goal the model marks the start of a multi-step
  subtask; with `action: "close"` and a one-line result it ends the innermost
  open scope, and every unpinned tool result produced inside the span collapses
  to a note (the first carries the goal and result, the rest name the scope)
  under the same cold-cache/pressure/commit timing as folds. Any collapsed
  result stays restorable with `projection_unfold`, and pinned results are left
  verbatim. This is the in-place, protocol-safe part of Spine (arXiv 2610.37224):
  it keeps assistant reasoning and tool-call/result pairing intact while letting
  the model decide subtask boundaries instead of relying on age alone.
- `projection_note <action>` maintains a flat, bounded ledger of up to 10 working
  notes (`fact`, `dead_end`, `decision`, or `open`, each at most 200 characters):
  `add` records one, `remove` drops it by 1-based index, and `list` shows the
  rest. When non-empty, the ledger is appended at the end of every request as a
  `<working-notes>` turn (cache-safe like the gauge, independent of projection
  mode) and added as a `## Working notes` section to the reviewed `/restart`
  handoff draft only, never to the handoff generation request. It is in memory
  per session and cleared when the session or branch changes. This is the flat
  slice of Self-Context's working graph (arXiv 2612.01681) that needs no edge
  schema models are known to get wrong.

Originals live in memory for the session only (48 results or 4 MB, oldest
dropped first) and are cleared with the session; the saved record already holds
every result, so nothing about recovery is written. `projection_state` results
are never shortened themselves. A restored original ages like any other read, so
it stays available until it genuinely falls behind the horizon. Folds and projection shortenings share one restorable archive, so
`projection_unfold` works on either, and unfolding a folded result removes its
note.

`/context gauge on` appends one line to each request, at the end, stating how much
of the window is in use and how to work at that pressure. It is off by default,
says nothing below 50% or when usage is unknown, and above 75% points at
restoring or pinning evidence instead of re-reading, with a note that a
compaction or restart follows if usage keeps rising. Because it appends after
the conversation, the cached prefix is unchanged and the line costs only its own
tokens. This follows arXiv 2611.34147 §6: without a stated budget, models start
compacting at 29-40% of the window instead of ~84% and lose about 8 accuracy
points at 128K and above, so the line names the headroom instead of asking for
compaction, which stays owned by Transparent Compact.

Apply mode can shorten old tool arguments, tool results, and tool-generated
images in the request only. An old result whose exact target was called again
later, such as a file re-read or a command re-run, is replaced by a one-line
stub instead, because a newer result for the same target already carries that
evidence in the request. Likewise, an old `read` of a file that a later `edit`
or `write` changed becomes a stale-read stub naming the change; a read after
the write is current and is kept (CORVUS, arXiv 2607.22711). Both stubs are
archived and restorable with `projection_unfold`, and pins and re-fetch backoff
still win. Apply mode preserves reasoning replay, dialogue, user
attachments, the recent tail, and recovery results. Large text results can be
partially shortened when full shortening would exceed the savings cap. It makes no session
edits, so switching to report or off stops omitting material on future requests.
Existing compaction still applies. Estimates exclude the system prompt, tool
definitions, provider framing, and cache pricing; they are not billed savings.
Projection uses a batched age horizon and the active model's catalog cache
prices. It treats a cache rewrite as at least ordinary input cost and uses the
cheapest relative reads and most expensive relative writes across catalog tiers.
Missing or invalid prices fall back to the default heuristic (10% reads and
125% writes relative to ordinary input). The gate does not predict actual cache
hits or retention surcharges, and the 65% context-pressure override still applies.
Projection only handles OpenAI Completions, OpenAI Responses, Codex Responses,
and Azure OpenAI Responses. Anthropic Messages stays excluded on purpose: on
models with preserved thinking the API binds each thinking-block signature to
the exact system prompt, tools, and earlier messages, so eliding earlier content
or adding the projection notice fails a 400 prefix check (Claude docs, prefix
checks on thinking blocks). Opaque Codex checkpoints and checkpoints with explicit
full-fidelity retention still take precedence.

Do not enable the bundle alongside standalone Transparent Compact, VCC,
`restart.ts`, or `pi-context-projection`. Load the bundle on its own; its
projection is adapted from that standalone package and its single compactor
remains the pinned Transparent Compact dependency.

## Project-scoped trial with your normal tools

With this project trusted, a project-local `.pi/settings.json` makes Pi load the
bundle from this checkout instead of any globally installed copy:

```sh
cp .pi/settings.example.json .pi/settings.json   # enable the trial here
pi                                              # accept Pi's trust prompt if shown
rm .pi/settings.json                            # end the trial
```

`.pi/settings.json` is git-ignored, so the trial stays local to this checkout;
other working directories keep their existing settings. `pi -a` grants trust for
a single run without the prompt.

If you also have Transparent Compact or VCC installed globally, add them to the
template as empty-extension masks so two compactors never load at once:

```json
{ "source": "npm:@foliox/transparent-compact-pi@0.13.5", "extensions": [], "skills": [] }
```

What changed in each release is in [CHANGELOG.md](CHANGELOG.md). Keep release
notes around 2-3 rows (about 200 words); the tracked pre-push hook checks the
budget after `git config core.hooksPath .githooks`, and
`npm run check:release-notes` checks the working tree.

## Checks

```sh
npm test
npm run typecheck
npm run verify:pack
```

The tests use Pi's real loader and an in-memory session. They verify single
compactor ownership, exact archived text recovery in both modes, and a reviewed
handoff with the old session as its parent. Restart tests also cover consent,
request sizing, cancellation, and session changes using a stubbed provider. No
provider credentials are needed.

`verify:pack` installs a tarball in a disposable directory with lifecycle scripts
and network access disabled. It checks that Transparent Compact and its skill
ship in the artifact, while Pi host libraries and local settings do not. It does
not publish anything.

`npm run test:tui` drives both restart paths and projection mode changes in a
real Pi terminal via Python 3's standard library. It captures OpenAI Completions
and Responses requests at a loopback stub and verifies that apply mode shortens
old tool output, off restores it, and existing session bytes stay unchanged. The
Responses test also checks that the reasoning item and tool call keep their
replay IDs and that the call has exactly one result. These tests do not verify
live provider acceptance or measure cache costs. CI runs the unit, type, and
package checks on Linux and Windows, and the TUI smoke tests on Linux.
