# Can repeating source aliases fix bounded recovery?

The `--source-hint` arm uses the exact same candidate tools and projected evidence as the regular candidate arm. In alias cases it copies the existing user-authored alias-to-path mapping verbatim into the leading recovery instructions. The single-note controls have no mapping, so the two candidate payloads for those controls are identical. The hint supplies no answer values and does not change the resolution rules.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --source-hint --model gpt-6-luna --replicas 8 --offset 32 --case anchor-two-notes --case anchor-note --budget 2 --run luna-source-hint.jsonl
node benchmarks/summarize-projection-eval.mjs luna-source-hint.jsonl
```

| Cases | Full context | Sequential whole logs | Preview + expand | Preview + expand with source hint |
| --- | ---: | ---: | ---: | ---: |
| Single-note controls | 8/8 | 8/8 | 8/8 | 8/8 |
| Two-note aliases | 8/8 | 3/8 | 0/8 | 1/8 |

The hint increased use of the correct two paths in the first candidate call from 2/8 to 5/8. Four of those five still chose overly broad, unrelated, or nonexistent anchors. The remaining three chose invalid paths. Moving the mapping helped the exact-answer score on one case, not enough to rely on. For the next design, prefer a bounded resolver that can use explicit user-provided bindings and quoted anchors before falling back to model-chosen search. These fixtures do not establish that aliases can be inferred reliably from ordinary conversations.

Metered estimate $0.119. Raw data: `~/.local/share/pi-context-bundle/benchmarks/2026-12-09/source-hint/luna-source-hint.jsonl`. No runtime or default-policy change.
