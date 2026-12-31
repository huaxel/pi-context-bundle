# Synthetic projection replay benchmark

Does the default `apply` policy retain enough evidence for the next answer? Compare full context with the actual `context_with_system` projection hook and Pi's message serializers. The initial replay uses the default gate and recent-message horizon. Later fixtures explicitly test pressure bypass, a persistent warm-cache trace, and a real API input ceiling. These are synthetic replays, not live Pi sessions; they do not exercise normal compaction or validate production behavior.

## Rollout decision

**Keep report-only as the default.** The catalog-priced gate is implemented separately from the benchmark. In the measured warm traces, the legacy gate rewrote the cached prefix at request 5 and increased 24-request cost by 17.6–19.0% despite sending fewer tokens. The longer traces first paid back at request 54. At these models’ catalog prices, the updated gate left all 256 modeled requests unchanged in the offline replay; the context-pressure override remains separate.

**Use bounded recovery only when sources can be identified.** The 193-byte structured excerpt fit where full-log replay exceeded the API context limit. That is a fit result, not a correctness guarantee: output allowance, answer format, and rate limits also mattered. Literal search and candidate expansion still missed cases when the model chose the wrong path or anchor. The [explicit-binding replay](bound-source.md) matched full-context accuracy on 11/11 synthetic alias cases without a follow-up, but it required explicit source aliases and a unique quoted heading. It is not a general-purpose parser or an implemented Pi tool. See also the [candidate replication](candidate-replication.md) and [source-hint comparison](source-hint.md).

An independent pass re-scored final provider answers, checked the warm-cache rewrite and payback, and recomputed generation cost from the original usage fields. Across 38 JSONL logs and 1,961 metered responses, there were no answer-scoring discrepancies. Total estimated metered generation cost: **$33.43**. This is not a billing-ledger balance and excludes any charges not represented in those usage records. The remaining engineering question is how a real opt-in structured binding and bounded fallback would behave on representative sessions; that is outside this synthetic evaluation.

## Run

With the repository dependencies installed, from the repository root:

```sh
node benchmarks/projection-eval.mjs  # offline: checks fixtures and estimates maximum workload
node benchmarks/projection-eval.mjs --run pilot.jsonl
node benchmarks/projection-eval.mjs --replicas 2 --offset 1 --budget 8 --run expanded.jsonl
node benchmarks/projection-eval.mjs --replicas 3 --model gpt-5.4-mini --run mini.jsonl
node benchmarks/summarize-projection-eval.mjs pilot.jsonl expanded.jsonl mini.jsonl
```

Only `--run` makes paid requests, using `OPENAI_API_KEY` and OpenAI's official API (Chat Completions for GPT-4.1 and GPT-5.4 mini; Responses for GPT-6 models). Payloads contain synthetic data only. The runner caps output, reserves prompt cost at the highest applicable standard input rate, and runs at most three fixtures concurrently. It retries only explicit transient rate limits. To finish a partial run, repeat its arguments with `--resume`; don't resume while the original process is still running. Usage-based cost is an estimate, not the credit ledger. Keep JSONL output outside version control.

## Results: 2026-12-09

Bundle code at `d22eb62`. Eight evidence-placement scenarios, three deterministic variants each, repeated on two models. Each model saw paired inputs and could make one mocked `recover_read` call for any exact earlier path. Exact JSON value scoring; `UNKNOWN` counts as incorrect. The raw records from this run are stored locally under `~/.local/share/pi-context-bundle/benchmarks/2026-12-09/`.

| Model | Full correct | Projected correct | Recovery calls full → projected | First-request prompt tokens saved | Prompt tokens saved incl. recovery | Metered cost full → projected |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GPT-4.1 (2025-04-14) | 24/24 | 21/24 | 4 → 5 | 33.4% | 30.6% | $1.026 → $0.677 |
| GPT-5.4 mini | 24/24 | 22/24 | 2 → 11 | 32.9% | 8.0% | $0.366 → $0.264 |

Five regressions, no projected-only successes. All five returned `UNKNOWN` without trying recovery. Four had lost their exact answer to old-middle elision. The fifth (GPT-5.4 mini, an old-head fixture) still contained the answer on the wire, so eliding the answer itself does not explain that failure. No final answer returned a decoy. Direct correct answers fell from 20 to 16 on GPT-4.1 and from 22 to 11 on GPT-5.4 mini.

Total metered estimate: **$2.36**, including a successful first call on a partial pair attempt before a 429 interrupted its follow-up. Two rate-limited conditions were resumed. Metered savings in the table include the cache hits observed in this run; at uncached prices, GPT-5.4 mini's cost savings would be about 8%, not 28%. Neither number extrapolates to a long-lived agent session with a warm baseline prefix.

**Recommendation:** keep `report` as the default. These fixtures deliberately stress exact old evidence, so 5/48 is not a production failure-rate estimate.

## Follow-up: tell the model exactly when to recover

`--targeted` adds a third condition that changes only the projection notice: if the authoritative result is marked shortened and its visible evidence doesn't contain the exact value, recover that result by its exact path before answering `UNKNOWN`. The notice supplies no task-specific path. An offline assertion checks that the two projected arms are byte-identical after the opening instruction message. This is a notice-only experiment, not a change to Pi's live recovery tools or policy. It keeps both arms' projection decisions fixed rather than rerunning the gate with the longer candidate notice.

The follow-up used 30 fresh fixtures per model, including cases with no valid value and cases referring to an older path by an alias established earlier. The six treatment orders were balanced. `budget` is checked per invocation; both reservations combined were $27.47, and actual metered cost was about $4.16. One mini condition was resumed after an HTTP 503. Raw records are in the `targeted/` subdirectory of the local run directory above.

```sh
node benchmarks/projection-eval.mjs --targeted --replicas 3 --offset 4 --budget 24 --run targeted-4.1.jsonl
node benchmarks/projection-eval.mjs --targeted --replicas 3 --offset 4 --budget 9 --model gpt-5.4-mini --run targeted-mini.jsonl
node benchmarks/summarize-projection-eval.mjs targeted-4.1.jsonl targeted-mini.jsonl
```

| Model | Full correct | Current notice | Targeted notice | Targeted vs. current | Recovery calls full / current / targeted | Prompt tokens saved vs. full incl. recovery, current / targeted |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GPT-4.1 (2025-04-14) | 27/30 | 21/30 | 28/30 | 8 gains, 1 regression | 5 / 8 / 13 | 27.0% / 16.6% |
| GPT-5.4 mini | 30/30 | 25/30 | 24/30 | 1 gain, 2 regressions | 5 / 11 / 7 | 20.4% / 28.4% |

GPT-4.1 gained seven net correct answers, but it called recovery more often and still missed an alias case it previously answered correctly. Two of its gains over full context were no-value cases. GPT-5.4 mini instead called recovery less often and got one fewer answer right. A stronger notice is not a model-independent safeguard. Leave live behavior unchanged. The next candidate is an explicit opt-in way to pin or restore authoritative evidence, with warm multi-turn tests before any claims about real session savings.

## Follow-up: explicit source pins on GPT-6 models

`--pinned` simulates one source pin made by the user **before** the source is read. All arms contain the same user request to pin; only the pinned arm honors it. In that arm, the runner restores exactly the selected tool-result message after the actual projection hook runs. An offline assertion checks that the rest of the wire transcript is unchanged. The unpinned control selects an unrelated source, so the real answer is still elided. This tests the effect of knowing what to retain; it does not implement a pin command, infer what to pin, alter elision budgeting, or exercise live Pi recovery.

The GPT-6 runs used the Responses API at requested `low` effort with one mocked recovery allowed. That follow-up replays any returned reasoning state in memory with `store: false`; encrypted reasoning blobs are omitted from the JSONL records. Standard 30-minute cache writes and reads are included in metered estimates. Sol and Terra ran the same 22 fresh cases. Astra ran a six-case subset, not the full suite. Raw records are in the `modern/` subdirectory of the local run directory above.

```sh
node benchmarks/projection-eval.mjs --pinned --replicas 2 --offset 8 --model gpt-6.2-sol --budget 21 --run sol.jsonl
node benchmarks/projection-eval.mjs --pinned --offset 8 --model gpt-6.1-terra --budget 6 --run terra-a.jsonl
node benchmarks/projection-eval.mjs --pinned --offset 9 --model gpt-6.1-terra --budget 6 --run terra-b.jsonl
node benchmarks/projection-eval.mjs --pinned --offset 8 --model gpt-6.2-astra --budget 24 --case old-middle --case old-authoritative --case old-by-alias --case old-unpinned --case missing-value --case recent-middle --run astra.jsonl
node benchmarks/summarize-projection-eval.mjs sol.jsonl terra-a.jsonl terra-b.jsonl astra.jsonl
```

| Model | Correct full / projected / pinned | Recoveries full / projected / pinned | Prompt tokens saved vs. full incl. recovery, projected / pinned | Metered cost full / projected / pinned |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.2 Sol | 20 / 20 / 20 of 22 | 2 / 10 / 4 | 8.5% / 23.6% | $1.113 / $0.658 / $0.725 |
| GPT-6.1 Terra | 22 / 22 / 22 of 22 | 2 / 10 / 2 | 8.5% / 29.9% | $0.557 / $0.361 / $0.326 |
| GPT-6.2 Astra | 6 / 6 / 6 of 6 | 1 / 5 / 2 | −8.8% / 18.7% | $1.224 / $0.771 / $0.883 |

Every arm got exactly the same cases right within each model. Sol ignored the same two explicit user corrections in all three arms. Pins cut recovery calls from 25 to 8, but every unpinned control still needed a recovery call under projection. Token savings are not dollar savings: pinned Sol and Astra used fewer tokens than their unpinned projected arms but cost more in this run because the unpinned arms had more cache hits. About **$6.62** metered for this round, **$13.13** across the three rounds. Keep `report` as the default. Pinning is worth exploring for known-important sources, but the next gate should measure real multi-turn cache behavior and retention when the important source is not known in advance.

## Follow-up: measure an already warm prefix

`warm-projection-eval.mjs` replays two growing transcripts through the GPT-6 Responses API. Every arm starts with its own cold cache key and unique opening text, then appends to its own prefix in order. The `apply` arm uses one instance of the real projection hook across the replay. Both arms append the same scripted assistant ACK instead of feeding their actual answers back into the next request. One tail grows by short user/assistant turns; the other also adds a fresh tool result every fourth request after the first eight. This isolates cache economics; exact ACKs are a transport check, not a retention test. No recovery calls, compaction, or context pressure override.

```sh
node benchmarks/warm-projection-eval.mjs --run warm-sol.jsonl
node benchmarks/warm-projection-eval.mjs --model gpt-6.1-terra --budget 7.5 --run warm-terra.jsonl
node benchmarks/warm-projection-eval.mjs --steps 64 --traces 1 --budget 20 --run warm-long-sol.jsonl
node benchmarks/warm-projection-eval.mjs --steps 64 --traces 1 --start-trace 1 --model gpt-6.1-terra --budget 13 --run warm-long-terra.jsonl
node benchmarks/warm-projection-eval.mjs --summarize warm-sol.jsonl --summarize warm-terra.jsonl --summarize warm-long-sol.jsonl --summarize warm-long-terra.jsonl
```

Live runs use a fresh nonce, so cached-token counts and dollar amounts can vary. Budget checks are per launch; the recorded sequential runs used about **$1.10** metered in total. Raw usage records are in the `warm/` subdirectory of the local run directory above.

| Model and trace | Requests per arm | Input tokens saved | Cost change, apply vs. full | First rewrite payback |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.2 Sol, short tail | 24 | 26.7% | +19.0% | Not observed |
| GPT-6.2 Sol, growing tool tail | 24 | 25.4% | +17.6% | Not observed |
| GPT-6.1 Terra, short tail | 24 | 26.7% | +19.0% | Not observed |
| GPT-6.1 Terra, growing tool tail | 24 | 25.5% | +17.6% | Not observed |
| GPT-6.2 Sol, short tail | 64 | 28.9% | −3.4% | Request 54 |
| GPT-6.1 Terra, growing tool tail | 64 | 24.4% | −2.8% | Request 54 |

The default gate first rewrote the prefix at request 5 in every trace. The full arm reused more than 16,000 input tokens on that request; the apply arm reused zero. Subsequent requests reused the shorter projected prefix, and no further rewrite occurred. Payback means the cumulative added cost from request 5 onward first returned to zero or below, not that every later bill is guaranteed to remain lower.

**Actionable result:** the default gate assumes cache reads cost 10% of ordinary input. The [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) and [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) standard read rates are 5%, with 30-minute writes at 125%. Using those rates with the same 30-request horizon in the offline gate would have blocked the rewrite on every tested trace. That counterfactual was not sent to the API. The 54-request crossover is specific to these replays, not a universal threshold.

The local provider-priced implementation keeps report-only as the default. The metered commands above intentionally omit model price metadata to reproduce the legacy gate. To exercise the new gate through the same request hook and serializer without spending credits:

```sh
node benchmarks/warm-projection-eval.mjs --catalog-cost --steps 64
node benchmarks/warm-projection-eval.mjs --catalog-cost --steps 64 --model gpt-6.1-terra
```

All 256 modeled steps (two traces per model) matched full-context requests except for deliberate cache-isolation fields. Even an optimistic rewrite that removed 35% of the entire request cannot break even at 5% reads and 125% writes within the current 30-request horizon. Pressure bypass remains intentionally separate. The offline result does not measure live cache cost with the patch or validate production trajectories.

## Follow-up: evidence retrieval under context pressure

`--pressure` compares full context with the actual `apply` hook at a synthetic 65% context-usage signal. Every fixture is checked offline at 64% as well: the catalog-priced gate leaves it unchanged there. The API prompts are about 20,000 input tokens by design, not actually at 65% of the remote models' context windows. No pin is supplied. Some cases require two independent old values, including values named by aliases; controls include a recent value and a preserved recovery-tool result. The model can recover up to two distinct original results, one call at a time. Follow-ups keep the first projected prefix and append the mocked results; they do not rerun the context hook or model compaction. This isolates answer quality and the overhead of sequential recovery, not whether restores fit near a real window limit.

```sh
node benchmarks/projection-eval.mjs --pressure --model gpt-6.2-sol --replicas 2 --offset 12 --budget 15 --run pressure-sol.jsonl
node benchmarks/projection-eval.mjs --pressure --model gpt-6.1-terra --replicas 2 --offset 12 --budget 9 --run pressure-terra.jsonl
node benchmarks/projection-eval.mjs --pressure --model gpt-6.2-astra --offset 12 --budget 18 --case pressure-two-old --case pressure-two-old-by-alias --case pressure-preserved-and-old --case pressure-recent --run pressure-astra.jsonl
node benchmarks/summarize-projection-eval.mjs pressure-sol.jsonl pressure-terra.jsonl pressure-astra.jsonl
```

| Model | Full / projected exact answers | Recovery reads full / projected | First-request input change | Total input change | Metered cost full / projected |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Sol | 12 / 12 of 12 | 0 / 14 | −32.8% | +53.7% | $0.602 / $0.467 |
| GPT-6.1 Terra | 12 / 12 of 12 | 0 / 14 | −32.8% | +53.7% | $0.301 / $0.233 |
| GPT-6.2 Astra | 4 / 4 of 4 | 0 / 5 | −32.8% | +60.8% | $0.803 / $0.629 |

Every expected value that was removed was recovered from the exact source, and none of the projected arms recovered an unrelated result. All 28 model/case pairs stayed correct, but only 5 projected runs answered without a reread, versus all 28 full runs. Shorter initial requests made room in the immediate context; they did not reduce total input. Cache hits on repeated projected prefixes lowered metered dollars in these cold-start trials, unlike the already-warm baseline above. Median summed API time for full vs. projected requests was 1.0 vs. 3.4 seconds on Sol and 1.4 vs. 2.5 seconds on Terra. Astra has only four cases and is too small for a useful timing comparison.

About **$3.04** metered this round. Raw usage records are in the `pressure/` subdirectory of the local run directory above. Leave the bypass and report-only default unchanged. Before relying on the bypass near a real context limit, test bounded evidence recovery, including whether two reads can be satisfied in one round trip without restoring two entire large results.

## Follow-up: batch two bounded excerpts

`--pressure --batch-recovery` adds a third arm. It uses the same projected transcript as sequential recovery, with only the recovery instruction and declared tool changed. The model may request up to two exact path/field pairs in one call. The in-memory resolver matches the requested field against the original source's lines, without access to the expected answer or filesystem. It never returns surrounding log content, does not choose between duplicate matches, and caps each line at 120 bytes and the complete tool payload at 768 bytes. This is a benchmark tool for structured fields, not a general-purpose evidence search or a production feature. Pressure is still simulated and follow-ups do not rerun projection.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --model gpt-6.2-sol --offset 16 --budget 10 --run excerpt-sol-a.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --model gpt-6.2-sol --offset 17 --budget 10 --run excerpt-sol-b.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --model gpt-6.1-terra --replicas 2 --offset 16 --budget 10 --run excerpt-terra.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --model gpt-6.2-astra --offset 16 --budget 16 --case pressure-two-old --case pressure-two-old-by-alias --case pressure-old-and-recent --run excerpt-astra.jsonl
node benchmarks/summarize-projection-eval.mjs excerpt-sol-a.jsonl excerpt-sol-b.jsonl excerpt-terra.jsonl excerpt-astra.jsonl
```

| Model | Exact answers in each arm | API requests full / sequential / batch | Max restored payload sequential / batch | Total input tokens sequential / batch | Metered cost full / sequential / batch |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Sol | 12/12 | 12 / 26 / 22 | 5,884 / 234 bytes | 369,419 / 298,213 | $0.603 / $0.467 / $0.429 |
| GPT-6.1 Terra | 12/12 | 12 / 26 / 22 | 5,884 / 234 bytes | 369,159 / 297,729 | $0.301 / $0.233 / $0.214 |
| GPT-6.2 Astra | 3/3 | 3 / 8 / 6 | 5,884 / 232 bytes | 115,558 / 81,624 | $0.604 / $0.496 / $0.436 |

Across all 27 model/case pairs there were no accuracy transitions. Both recovery modes fetched the same 33 sources. Batching cut the number of follow-up calls from 33 to 23, restored payload bytes from 97,086 to 3,933, and total input tokens by 20.7% versus sequential full-log recovery. It still used 25.4% more input than full context because it required follow-up requests. Median summed API time fell from 2.9 to 2.5 seconds on Sol and 3.2 to 3.1 seconds on Terra; do not infer a production latency guarantee from these small cohorts. The test only covers exact structured fields that are recoverable by path and field name, not open-ended excerpts, arbitrary logs, or fits near the actual context window limit.

About **$3.78** metered this round, **$21.06** across the study. Raw records are in the `excerpts/` subdirectory of the local run directory above. Bounded batching is a better recovery shape than repeating entire logs on these cases. There is still no basis here for enabling projection by default.

## Follow-up: fit near the actual API input ceiling

`window-recovery-eval.mjs` uses the real apply hook with a synthetic pressure signal and fills the outgoing Responses prompt to about 887,000 input tokens, roughly 96% of the models' published 922,000 maximum input. The filler is deliberately repetitive and the two old receipt logs are synthetic. The model must request both sources through the batch tool. The harness forks that **same** stateless recovery continuation into one with complete logs and one with exact excerpts; no truncation is permitted. The count API measures the inputs but does not guarantee that generation will admit the request. With the named-field format, count requests omit the output schema, so actual metered input is a few dozen tokens higher.

```sh
node benchmarks/window-recovery-eval.mjs  # offline construction and elision assertions
node benchmarks/window-recovery-eval.mjs --run window-luna.jsonl
node benchmarks/window-recovery-eval.mjs --model gpt-6.2-sol --skip-whole --budget 11 --run window-sol.jsonl
```

| Model, named-field prompt | Initial generation | Full-log recovery | Excerpt recovery |
| --- | ---: | --- | --- |
| GPT-6 Luna | 886,938 input tokens | Counted 1,063,033 input tokens; generation HTTP 400 `context_length_exceeded` | 887,077 input tokens; both exact receipts correct |
| GPT-6.2 Sol | 886,974 input tokens | Not sent | 887,088 input tokens; both exact receipts correct after one rate-limit retry |

Each named-field run restored just **193 bytes**. The first two Luna trials with the legacy `BLUE\|GREEN` placeholder format demonstrate why admission and correctness are separate: the 256-output-token run fit but exhausted its output allowance in reasoning, and a 2,048-token run fit and completed but returned the literal `BLUE` instead of the receipts. Named fields and a strict response schema resolved those issues in the two final runs, not enough trials to infer a reliable success rate. The first Sol attempt fit initially but its follow-up was rate-limited; the final run needed a one-minute wait. This does not establish practical throughput at this prompt size.

Metered generation cost was **$9.77** for all attempts, **$30.82** across the study. Raw results are in the `window/` subdirectory of the local run directory above. Bounded recovery can make a real difference to whether recovery fits, but it does not guarantee a correct answer or a prompt response, and it still relies on structured exact-field evidence. Nothing was added to live Pi recovery this round.

## Follow-up: replace structured fields with prose and code

`--pressure --batch-recovery --anchors` swaps out the structured-field fixtures for six synthetic note and code shapes. The model picks a case-sensitive literal substring and exact source path, then asks for up to two excerpts in one call. A unique matching line returns itself and up to two neighboring lines on either side; repeated matches return `ambiguous`, not an arbitrary result. Each excerpt is limited to 320 bytes and the complete tool payload to 768 bytes. Both controls see the same evidence, and sequential recovery can reread original results. Context pressure remains simulated, as in the other small replay fixtures.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --model gpt-6-luna --replicas 4 --offset 20 --budget 2 --run anchors-luna.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --model gpt-6.1-terra --offset 20 --budget 4.2 --run anchors-terra-a.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --model gpt-6.1-terra --offset 21 --budget 4.2 --run anchors-terra-b.jsonl
node benchmarks/summarize-projection-eval.mjs anchors-luna.jsonl anchors-terra-a.jsonl anchors-terra-b.jsonl
```

| Model | Full correct | Sequential full-log recovery | Bounded literal excerpts |
| --- | ---: | ---: | ---: |
| GPT-6 Luna | 24/24 | 18/24 | 12/24 |
| GPT-6.1 Terra | 12/12 | 12/12 | 8/12 |

Across both models literal excerpts got all 18 of the note, code and recent-control cases right. They missed **all 12** repeated-heading and distant-evidence cases, where the safe match was either ambiguous or too far from the anchor. Of the six two-source alias cases, Terra got both right and Luna got none right under either recovery method. Relative to the sequential arm, literal excerpts gained two correct answers, lost 12, and used more input on Luna, so the structured-field benefit did not transfer to this design. Do not silently substitute literal search for general recovery. A stronger candidate is a bounded list of disambiguated matches and the ability to expand a selected range, with explicit budget and ambiguity handling.

This round cost about **$0.90** metered, **$31.72** for the study. Raw results are in the `anchors/` subdirectory of the local run directory above. The harness changes do not add a tool to live Pi.

## Follow-up: preview candidates, then expand the selected passage

`--candidates` replaces fixed excerpts with a two-step tool. It returns previews of up to two literal matches per source, with line numbers and candidate IDs. The model may expand one issued candidate per source in a second call. Expansion includes up to eight lines after a match. Both responses have byte ceilings; arbitrary line numbers, unknown IDs, and unlisted source paths cannot be read. The harness does not choose the approved entry or supply target answers.

```sh
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6-luna --replicas 4 --offset 24 --budget 2.2 --run candidates-luna.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6.1-terra --offset 24 --budget 4.8 --run candidates-terra-a.jsonl
node benchmarks/projection-eval.mjs --pressure --batch-recovery --anchors --candidates --model gpt-6.1-terra --offset 25 --budget 4.4 --run candidates-terra-b.jsonl
node benchmarks/summarize-projection-eval.mjs candidates-luna.jsonl candidates-terra-a.jsonl candidates-terra-b.jsonl
```

| Model | Full correct | Sequential full-log recovery | Candidate previews and expansion | Max restored payload full-log / candidate |
| --- | ---: | ---: | ---: | ---: |
| GPT-6 Luna | 24/24 | 19/24 | 20/24 | 6,062 / 841 bytes |
| GPT-6.1 Terra | 12/12 | 12/12 | 12/12 | 6,062 / 841 bytes |

Candidates answered all 12 repeated-heading and distant-evidence cases, where the previous fixed-excerpt cohort got 0/12. Those cohorts have the same case families but different fixture variants, so that comparison is descriptive, not paired. In the new matched comparison against full-log recovery, candidates gained two repeated-heading cases and lost one two-source alias case, all on Luna. Luna still missed every two-source alias case with candidates; Terra got both. The six successful expansions were in the distant-evidence cases. Candidates cut total restored bytes from 86,161 to 11,277, but still used about 5% more total input tokens than full-log recovery across both models because of additional turns.

About **$0.90** metered for this round, **$32.62** across the study. Raw results are in the `candidates/` subdirectory of the local run directory above. The bounded preview/expand pattern is promising for recoverable passages, but model-selected source names remain a failure point. Do not treat it as a general recovery replacement or change the report-only default on this evidence.

## Real-session replay evaluation

`session-replay-eval.mjs` compares context-management arms on your own Pi session transcripts instead of synthetic fixtures. It is designed to answer the open question left above: long, tool-heavy, warm-cache retention when the important evidence was not known in advance.

How a trace is built:
- Reads the active branch from `~/.pi/agent/sessions` (or `--session <path>`); compaction checkpoints, thinking blocks, images, and `bashExecution` entries are not replayed.
- Keeps a bounded tail (`--max-messages`, `--max-tokens`) aligned to a user turn.
- Finds old `key=value` or JSON pairs in tool results that occur only once in the trace and sit before the projection horizon. A probe shows the masked line with `[VALUE]` and asks for the exact value, so the answer itself never appears in the prompt.
- Replays every arm on identical history with a neutral teacher-forced ACK, a per-arm cache key and system nonce, and one exact-answer request per step. Probe steps are followed by deterministic ACK filler steps when `--steps` exceeds the number of probes.

Arms: `full` (control), `report` (extension in report mode; offline wire-equivalence check), `apply` (production-shaped catalog gate), `apply-legacy` (default-ratio gate), `pressure` (test-only gate override forcing projection under synthetic pressure), and `paging` (research-only demand paging). An earlier `apply-relaxed` arm primed two uncached responses to model the removed gate relaxation; the recorded results below include that historical arm. In a paid run, each API response's usage is fed back to the arm's `message_end` handler so the live cache gate sees the same evidence it would see in Pi.

The `paging` arm replaces old tool results beyond the last eight messages with a compact placeholder containing the tool call id, tool arguments, and key names, never the values. It automatically restores a page when the latest user message contains an indexed term such as a key, path, or argument. This is a lexical stand-in for demand paging, not a real tool-call re-read detector, and it does not change production behavior. `paging-once` is the cache-stable variant: it decides the initial page set on the first request and does not page newly old results later, trading some token savings for fewer prefix rewrites. `paging-append` is an experimental append-only variant: it keeps placeholders and appends restored pages as new messages, which the replay harness now carries into later turns. It tests whether faulting can avoid prefix rewrites entirely.

```sh
node benchmarks/session-replay-eval.mjs --limit 4 --max-tokens 16000
node benchmarks/session-replay-eval.mjs --limit 2 --steps 4 --budget 5 --run session-replay.jsonl --allow-session-content
node benchmarks/session-replay-eval.mjs --summarize session-replay.jsonl

# or use a configured Pi provider with an OpenAI Responses model, static api_key credential, and cost metadata
node benchmarks/session-replay-eval.mjs --provider opencode-go --model gpt-6-luna \
  --limit 20 --steps 4 --max-tokens 24000 --budget 5 --run session-replay.jsonl --allow-session-content
```

`--provider openai` uses `OPENAI_API_KEY`. Other providers read the model entry (API, base URL, cost) from `~/.pi/agent/models-store.json` and a static `api_key` credential from `~/.pi/agent/auth.json`; OAuth-only providers are rejected. For providers absent from that store (for example custom extensions), pass the wire explicitly:

```sh
node benchmarks/session-replay-eval.mjs --provider tarka --model deepseek-v4.1-flash \
  --api openai-completions --base-url https://tarka.rest/v1 \
  --input-price 0.03 --output-price 0.12 --cache-read-price 0.004 --cache-write-price 0 \
  --limit 20 --steps 4 --max-tokens 24000 --budget 5 --run session-replay.jsonl --allow-session-content
```

Both `openai-responses` and `openai-completions` wires are supported. Credentials are used only in the request header and are never written to output files. Quota-exhausted responses fail fast instead of waiting on a multi-day `Retry-After`. `--output-tokens` sets the per-request output cap (default 512); raise it for reasoning models that otherwise return empty text.

`--recovery` declares the extension's `projection_unfold` tool in every arm and simulates its execution against tool results that the projected wire omitted or shortened. Up to two recovery calls per probe are followed with the projected prefix kept fixed, and restored bytes plus matched/ambiguous outcomes are recorded. This makes the projected arm a fair test with the recovery path the real extension offers, instead of forcing it to answer `UNKNOWN`.

Offline mode makes no requests. It reports deterministic probe retention, changed requests, prefix rewrites, and estimated prompt tokens per arm. `--run` sends real private session text to the selected provider, so it requires `--allow-session-content` and an explicit budget; the JSONL header records the model, rates, steps, budget, arms, output cap, token/message limits, probe count, sampling limit, and trace list, while rows contain usage, retention, exact-answer booleans, hashes, and no transcript text, expected values, or answers. Use `--summarize` to compare arms by probe correct, probe retained, UNKNOWN count, cache read share, and metered cost.

Observed results (2026-12-30/31, local run directory above):

- Offline, 300 real sessions and 596 probes: `report` and `apply` changed no requests and retained 596/596 probes. `apply-legacy` retained 594/596 and cut estimated prompt tokens 0.4%. The historical `apply-relaxed` arm and `pressure` cut estimated prompt tokens 12.8% but retained 491/596 probes; the relaxed arm has since been removed.
- After removing both automatic gate bypasses, a fresh offline 300-session run with 588 probes gave `apply` 588/588 with 0 changed requests, `apply-legacy` 586/588 with 0.4% estimated token savings, and the test-only `pressure` arm 483/588 with 12.6% estimated token savings.
- GPT-6 Luna, 40 sessions and 72 probes (`full` / `apply` / `pressure`, no recovery): exact answers were 49/72, 46/72, and 36/72. `apply` made no wire changes, so its 46 vs 49 is run-to-run noise from separate cache keys and nonces. Against `full`, `pressure` had 3 gains and 16 losses (paired sign test p=0.0044). It dropped 10 probes, where `full` answered 8/10 correctly and `pressure` answered 0/10. It cut input tokens 10.3% and cache read share from 74.9% to 67.5%, but raised metered cost 9.3% ($0.135 vs $0.123) because of more output and uncached input.
- GPT-5.6 Luna, partial run stopped by a provider usage limit at 61 complete probe pairs: exact answers were 40/61 (`full`), 36/61 (`apply`), and 31/61 (`pressure`). `pressure` had 4 gains and 13 losses (p=0.049), dropped 10 probes, cut input tokens 11.2%, and raised metered cost 5.9%. Treat this as a partial sample, not a finished cohort.
- DeepSeek V4.1 Flash via Tarka, 8 sessions and 13 probes with `--recovery` under the 512-token output cap: exact answers were 9/13 (`full`) and 5/13 (`pressure`), with 0 gains and 4 losses (p=0.125). Recovery matched the omitted source on 4/4 lost probes, but the model still failed to answer, and 7/13 projected probes returned empty text versus 2/13 for `full`. This run is confounded by empty/truncated model responses.
- DeepSeek V4.1 Flash via Tarka, 10 sessions and 18 probes with `--recovery --output-tokens 2048`: exact answers were 14/18 (`full`) and 11/18 (`pressure`), with 1 gain and 4 losses (p=0.375). All 3 probes lost by projection were answered correctly by `full` and 0/3 by `pressure`. Recovery matched all 3 lost probes (one ambiguous), but those projected answers were empty, so recovery did not rescue them. Projected probes returned empty text 4/18 times versus 0/18 for `full`.
- Offline demand paging, 300 sessions and 585 probes: `paging` retained 583/585 probes with 21.2% fewer estimated prompt tokens than `full`, while `pressure` retained 478/585 with 12.6% fewer tokens. The paging arm used 2,265 automatic faults across the sample. This is a lexical fault-in simulation, so retention is not answer accuracy or proof that live tool-call re-reads trigger the same restores.
- DeepSeek V4.1 Flash via Tarka, two partial 10-session runs with 18 probes each: in the first, exact answers were 20/21 (`full`), 16/21 (`pressure`), and 18/21 (`paging`), with paging retaining 21/21 probes and costing $0.015 versus $0.014 for `full`. In the second, answers were 14/18 (`full`), 14/18 (`pressure`), and 13/18 (`paging`), with paging retaining 18/18 and costing $0.014 versus $0.014 for `full`. Both runs were noisy, with ACK control errors and retained probes still answered incorrectly. Treat these as pilot results; a larger reliable-model run is needed.
- DeepSeek V4.1 Flash via Tarka, 20 sessions across two batches (12 traces with one interrupted probe row, then 8 complete traces): `full` answered 28/34 probes, `pressure` 22/35, and `paging` 27/35. `paging` retained 35/35 probes and `pressure` 29/35. Paging cut total input tokens 23.7% versus `full` (2.10M to 1.60M), but metered cost was slightly higher ($0.028 vs $0.024) because cache read share fell from about 74% to 51%. Total spend was $0.080. Paging was roughly accuracy-neutral against `full` on this weak model and better than `pressure`, but it has not yet shown a cost win on warm traces.
- Offline `paging-once`, 500 sessions and 998 probes: `paging-once` retained 995/998 probes, cut estimated prompt tokens 18.8% versus `full`, and reduced prefix rewrites from 932 for sliding `paging` to 275, while sliding paging cut 20.4%. A smaller 300-session sample showed the same direction: 20.0% versus 21.7% token savings, with 163 rewrites versus 570.
- DeepSeek V4.1 Flash via Tarka, 8 sessions and 14 probes (`full` / `paging` / `paging-once`): exact answers were 9/14, 8/14, and 7/14, with all arms retaining 14/14 probes. `paging-once` cut input tokens 32.9% versus `full` (1.01M to 0.68M), raised cache read share to 67% versus 57% for sliding paging, reduced prefix rewrites from 18 to 2, and cost $0.009 versus $0.011 for both `full` and sliding paging. The sample is small and accuracy differences are not meaningful; the cost direction is the useful signal.
- Offline `paging-append`, 500 sessions and 995 probes: the append-only arm reduced prefix rewrites to 4, but retained 988/995 probes and increased estimated prompt tokens 0.9% versus `full`. Restored pages persisted in later turns and broad query terms faulted many pages, so the rewrite savings did not become token savings. This naive append-only design is not a win.

The consistent result is that the production `apply` gate is effectively a no-op and safe, while forced projection under pressure loses exact old evidence and does not save money once cache misses, extra output, and recovery turns are counted. Keep `report` as the default and load projection only when explicitly testing it. Recovery has not shown a win in these runs; a larger sample on a reliable model remains the next test.

Limits: this tests the projection transform and per-request economics, not the full Pi runtime. Other extensions need an adapter in `session-replay-arms.mjs`. Offline retention is not answer accuracy; paid replays still use teacher-forced ACKs rather than live assistant replies, and real compaction is not exercised. Treat the output as a paired screening gate, then validate a winning arm in report mode on live sessions.
