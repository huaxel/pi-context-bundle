import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
assert.ok(files.length, "pass one or more run JSONL files");
const groups = new Map();
const totals = () => ({ requests: 0, prompt: 0, firstPrompt: 0, cached: 0, written: 0, output: 0, usd: 0, uncachedUsd: 0 });
function meter(into, [inputRate, cacheRate, outputRate, writeRate], calls) {
  for (const [i, { usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details } }] of calls.entries()) {
    const cached = prompt_tokens_details?.cached_tokens ?? 0;
    const written = prompt_tokens_details?.cache_write_tokens ?? 0;
    assert.ok(cached + written <= input);
    assert.ok(!written || writeRate);
    assert.ok(!prompt_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens, "unexpected twelve-hour cache writes");
    into.requests++;
    into.prompt += input;
    if (!i) into.firstPrompt += input;
    into.cached += cached;
    into.written += written;
    into.output += output;
    into.usd += ((input - cached - written) * inputRate + cached * cacheRate + written * (writeRate ?? 0) + output * outputRate) / 1e6;
    into.uncachedUsd += (input * inputRate + output * outputRate) / 1e6;
  }
}
for (const path of files) {
  const [header, ...rows] = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(header.type, "run");
  const experiment = header.experiment ?? "original";
  assert.ok(["original", "targeted-notice-v1", "explicit-pin-v1", "pressure-bypass-v1", "batch-excerpt-v1",
    "literal-anchor-v1", "candidate-expand-v1", "source-hint-v1", "bound-source-v1"].includes(experiment));
  const label = `${header.model} / ${experiment}`;
  const extra = { "explicit-pin-v1": "pinned", "targeted-notice-v1": "targeted", "batch-excerpt-v1": "excerpted",
    "literal-anchor-v1": "excerpted", "candidate-expand-v1": "excerpted" }[experiment];
  const treatments = ["full", "projected", ...(extra ? [extra] : []),
    ...(experiment === "source-hint-v1" ? ["excerpted", "hinted"] : experiment === "bound-source-v1" ? ["excerpted", "bound"] : [])];
  if (!groups.has(label)) groups.set(label, { cases: new Map(), spend: totals(), skipped: 0, treatments, experiment });
  const g = groups.get(label);
  for (const row of rows) {
    assert.equal(row.type, "result");
    meter(g.spend, header.rates, row.calls);
    if (row.error) { g.skipped++; continue; }
    if (!g.cases.has(row.id)) g.cases.set(row.id, { rates: header.rates });
    const entry = g.cases.get(row.id);
    assert.ok(treatments.includes(row.treatment));
    assert.ok(!entry[row.treatment], `duplicate ${label} ${row.id} ${row.treatment}`);
    entry[row.treatment] = row;
  }
}
for (const [label, { cases, spend, skipped, treatments, experiment }] of groups) {
  const complete = [...cases.values()].filter((entry) => treatments.every((treatment) => entry[treatment]));
  const summary = [];
  for (const treatment of treatments) {
    const usage = totals();
    const rows = complete.map((p) => { meter(usage, p.rates, p[treatment].calls); return p[treatment]; });
    summary.push({ treatment, correct: rows.filter((r) => r.correct).length,
      directCorrect: rows.filter((r) => r.correct && r.calls.length === 1).length,
      recoveries: rows.reduce((count, r) => count + (r.recoveredPaths?.length ?? Number(!!r.recoveredPath)), 0),
      ...(experiment === "candidate-expand-v1" && { expansions: rows.filter((r) => r.expanded).length }),
      ...(rows.some((r) => r.recoveryBytes !== undefined) && {
        maxRecoveryBytes: Math.max(...rows.map((r) => r.recoveryBytes)),
        totalRecoveryBytes: rows.reduce((sum, r) => sum + r.recoveryBytes, 0),
      }),
      recoveriesOfElidedAnswer: rows.reduce((count, r) => {
        if (treatment === "full" || (treatment === "pinned" && r.pinCoversTarget)) return count;
        const hidden = r.hiddenPaths ?? (r.hidden ? [r.target] : []);
        const paths = r.recoveredPaths ?? [r.recoveredPath];
        return count + paths.filter((path) => hidden.includes(path)).length;
      }, 0),
      ...usage,
      usd: usage.usd.toFixed(3), uncachedUsd: usage.uncachedUsd.toFixed(3) });
  }
  console.log(`\n${label}: ${complete.length} matched cases, ${cases.size - complete.length} unmatched, ${skipped} errored attempts; total metered $${spend.usd.toFixed(3)}`);
  console.table(summary);
  const compare = (baseline, treatment) => {
    const failures = complete.filter((entry) => entry[baseline].correct && !entry[treatment].correct);
    const wins = complete.filter((entry) => !entry[baseline].correct && entry[treatment].correct);
    console.log(`${baseline} → ${treatment}: ${failures.length} regressions, ${wins.length} gains`);
    for (const [direction, rows] of [["regression", failures], ["gain", wins]]) {
      for (const entry of rows) {
        const r = entry[treatment];
        console.log(`  ${direction} ${r.id}: expected ${r.expected}, got ${r.value ?? "(invalid or no answer)"}; recovery ${r.recoveredPath ?? "none"}`);
      }
    }
  };
  compare("full", "projected");
  if (treatments.includes("hinted")) compare("excerpted", "hinted");
  if (treatments.includes("bound")) compare("excerpted", "bound");
  for (const alternate of treatments.slice(2)) { compare("projected", alternate); compare("full", alternate); }
}
