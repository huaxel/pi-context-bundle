# Explicit user-prose retention trial

An offline experiment against Transparent Compact 0.13.5. Run from the bundle root after installing its locked dependencies:

```sh
node experiments/prose-retention/run.mjs
```

The runner copies the dependency to a temporary directory, applies the patch to that copy, and exercises both stock and patched compaction with Pi's real extension loader. It uses synthetic dialogue, no filesystem session, and no model calls. Neither the installed package nor the bundle's extension is patched. This experiment is not shipped with the bundle.

The trial retains one short user row in its original position under the prose cap. It resolves the source on the active projected branch and requires a matching digest. It protects the row **after** turn filtering, since protected retained-read rows deliberately survive that filter. In the patched copy, `/trial-retain-prose` opens a picker of up to 24 short user messages from the active branch and a clear option when pinned. `/trial-retain-prose <user-entry-id>` and `/trial-retain-prose clear` also work without the picker. Filtered turns are excluded, and a session or branch change cancels a stale selection. An existing checkpoint is rebuilt through the normal revision path, recording the pin and revised checkpoint together. Tests exercise the command with a stub TUI and the real next-request context hook, including cancellation. Context edits suppress the pin on the next compaction. A disposable, offline Pi 1.9.0 terminal smoke verified retain by ID, replacement through the picker, and clear against one checkpoint. Upstream integration remains unverified.

The patch is against `@foliox/transparent-compact-pi` 0.13.5 ([upstream](https://github.com/felixwoolford/transparent-compact-pi), MIT). This branch does not change the pinned dependency or imply any upstream contribution.
