# Deterministic prefetch for an explicit source binding

`--bound-source` adds a fourth arm to the candidate benchmark. It parses only the synthetic fixtures' exact user-authored alias declaration and question grammar, takes the quoted heading as a literal anchor, and retrieves the bounded excerpts in requested alias order. The resolver has no expected-answer input. Missing aliases, unknown paths, absent or repeated headings, and payloads outside the existing excerpt limits return no prefetch. The same candidate tools remain available for fallback. Prefetched text is a tool result, not a system instruction. The single-note controls have byte-identical initial request bodies in the candidate and bound arms.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --bound-source --model gpt-6-luna --replicas 8 --offset 40 --case anchor-two-notes --case anchor-note --budget 2 --run luna.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --bound-source --model gpt-6.1-terra --replicas 3 --offset 40 --case anchor-two-notes --budget 3 --run terra.jsonl
node benchmarks/summarize-projection-eval.mjs luna.jsonl terra.jsonl
```

| Cases | Full context | Sequential whole logs | Model-selected candidates | Deterministic prefetch |
| --- | ---: | ---: | ---: | ---: |
| GPT-6 Luna, two explicit aliases | 8/8 | 3/8 | 0/8 | 8/8 |
| GPT-6 Luna, single-note control | 8/8 | 8/8 | 8/8 | 8/8 |
| GPT-6.1 Terra, two explicit aliases | 3/3 | 3/3 | 3/3 | 3/3 |

Across the 11 alias cases, the bound arm restored at most 636 bytes per case and never needed a follow-up call. It used 152,257 input tokens vs. 220,833 for full context (31% fewer). These are small, purpose-built cases with sufficient evidence near a unique heading; this does not establish that a natural-language parser can extract the bindings safely, that callers normally know exact anchors, or that fallback will fit near the window limit. A real feature should accept structured explicit bindings rather than use this fixture parser. Report-only remains the default; no live tool or runtime changes.

Metered estimate $0.37, or about $33.42 across the study. Raw results: `~/.local/share/pi-context-bundle/benchmarks/2026-12-09/bound-source/`.
