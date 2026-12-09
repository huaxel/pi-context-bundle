# Explicit user-prose retention trial

An offline experiment against Transparent Compact 0.13.5. Run from the bundle root after installing its locked dependencies:

```sh
node experiments/prose-retention/run.mjs
```

The runner copies the dependency to a temporary directory, applies the patch to that copy, and exercises both stock and patched compaction with Pi's real extension loader. It uses synthetic dialogue, no filesystem session, and no model calls. Neither the installed package nor the bundle's extension is patched. This experiment is not shipped with the bundle.

The trial retains one short user row in its original position under the prose cap. It resolves the source on the active projected branch and requires a matching digest. It protects the row **after** turn filtering, since protected retained-read rows deliberately survive that filter. Tests seed an explicit pin event; there is no user command. Clearing or invalidating a pin takes effect on the next tested compaction. Immediate refresh of an existing checkpoint, the checkpoint revision UI, and end-user ergonomics remain unverified.

The patch is against `@foliox/transparent-compact-pi` 0.13.5 ([upstream](https://github.com/felixwoolford/transparent-compact-pi), MIT). This branch does not change the pinned dependency or imply any upstream contribution.
