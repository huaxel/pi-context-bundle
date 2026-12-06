# Pi Context Bundle

One extension for verbatim checkpoints, recovery, and user-reviewed session
handoffs. Transparent Compact owns compaction and recovery; this package adds
`/restart` and a `propose_restart` tool that can draft, but never start, a new
session. No VCC, request projection, or automatic restarts are included.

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
Projection is a separate experiment in `pi-context-projection`, not part of this
package.

At a phase boundary, the model can call `propose_restart`. Run `/restart --staged`
to review and submit its draft before sending another message or changing
branches or sessions. `/restart [goal]` asks for consent to generate a
handoff from retained conversation text, then lets you edit or cancel the draft
before sending it in a new session. If the full retained text exceeds the request
budget, generation uses only the most recent text and discloses that before sending.

Do not enable the bundle alongside standalone Transparent Compact, VCC, or
`restart.ts`. During cutover, replace those registrations in one change; the
pinned Transparent Compact implementation remains a dependency here.

## Project-scoped trial with your normal tools

On this machine, the ignored `.pi/settings.json` in this checkout enables the
bundle when this directory is trusted in Pi. It masks standalone Transparent
Compact, VCC, `restart.ts`, and `context-projection.ts` only in this project. To
try the bundled profile, run `pi` here without `-ne` and review Pi's trust prompt
if shown. Other working directories keep their existing settings.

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

On Linux, `npm run test:tui` drives both restart paths in a real Pi terminal via
Python 3's standard library. The test uses an isolated profile, temporary
sessions, and a loopback stub provider; it never uses real credentials or
conversation history. CI runs the unit, type, and package checks on Linux and
Windows, and the TUI smoke tests on Linux.
