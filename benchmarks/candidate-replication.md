# Independent candidate recovery replication

`--candidates` replaces the literal single-match recovery tool with a bounded list and optional expansion. The finder returns up to two matches per source, with line numbers, short previews and opaque IDs. A second call may expand up to two issued IDs, with at most one candidate per source. Tests cover ambiguous headings, off-scope paths, invalid IDs and UTF-8 byte limits. This remains a benchmark-only tool.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6-luna --replicas 4 --offset 20 --budget 2 --run luna.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6.1-terra --offset 20 --budget 4.5 --run terra-20.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6.1-terra --offset 21 --budget 4.5 --run terra-21.jsonl
node benchmarks/summarize-projection-eval.mjs luna.jsonl terra-20.jsonl terra-21.jsonl
```

| Model | Full | Sequential full logs | Previous literal excerpts | Candidate preview and expansion | Total API calls sequential / candidate |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6 Luna | 24/24 | 20/24 | 12/24 | 19/24 | 41 / 47 |
| GPT-6.1 Terra | 12/12 | 12/12 | 8/12 | 12/12 | 24 / 24 |

On identical fixture IDs, candidate recovery fixed 11 of the 12 repeated-heading and distant-evidence misses from the earlier literal run, without losing any of its correct answers. The earlier literal run was separate, not a contemporaneous fourth arm. Candidate recovery restored about 86% fewer payload bytes than sequential full logs, but took six more requests and about 6% more total input tokens across the matched cohorts. Luna still asked for a nonexistent `notes` path on all four alias cases. Listing matches within a file cannot fix incorrect file selection. Terra matched its sequential control without restoring whole logs. This supports candidate expansion as a bounded first step, with an explicit fallback when it cannot supply the evidence, not as a replacement for full recovery.

Metered estimate **$0.32** including a separate, overlapping three-case Terra pilot (`terra-pilot.jsonl`); about about **$32.94** across both cohorts and the prior study. Raw results are in the `candidates-replication/` subdirectory of the local run directory above. Some control requests reused prior runs' cache entries, so these charges are useful for spend accounting, not an arm-to-arm cost comparison. No live Pi runtime changes this round.
