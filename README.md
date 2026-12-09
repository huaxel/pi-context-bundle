# Pi Context Bundle

One extension for verbatim checkpoints, recovery, request projection, and
user-reviewed session handoffs. Transparent Compact owns compaction and recovery; this package adds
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

Use `/restart --workspace [goal]` to add a bounded Git status snapshot (branch
and up to 12 status lines, no file contents) to the review draft in a trusted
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
summary, and each call appears in the transcript as a tool call. Neither path
follows more than the one recorded parent. Lookup only works in the original
restart child (not a fork), for restarts made with this version whose parent
file is still in the same session directory (at most 512 MiB and 400,000 entries).
The scan indexes entry links and buffers one record at a time; a single large
record can still use substantial memory.

Run `/context` for a local view of the active model's context usage estimate,
rough retained-message counts by category, compaction checkpoints on the active
branch, and staged handoff state. The category figures reflect the saved session
projection after compaction and context edits, not the final provider request.

### Request projection

The same inspector shows the **last measured request**, separately from the saved
conversation and compaction checkpoints. A new session starts in **report only**:
no requests are changed. Use `/context projection apply` to opt in for this
session, `/context projection report` to measure without trimming, or
`/context projection off` to stop measuring. No settings or measurement logs
are written by projection.

Apply mode can shorten old tool arguments, tool results, and tool-generated
images in the request only. It preserves reasoning replay, dialogue, user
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
and Azure OpenAI Responses. Opaque Codex checkpoints and checkpoints with explicit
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

What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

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
