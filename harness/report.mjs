// report.mjs <results.json>...: prints a markdown report of one or more bench results.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { cpuName, osName, runnerLine } from './machine.mjs';
import { bhAdjust, compareRatios, median } from './stats.mjs';

const METRICS = [
  { key: 'wall', name: 'Wall time', title: 'Wall time, median ms', value: (s) => s.wall },
  { key: 'cpu', name: 'CPU time', title: 'CPU time (user + sys), median ms', value: (s) => s.user + s.sys },
  { key: 'rss', name: 'Peak RSS', title: 'Peak RSS, median MiB', value: (s) => s.rss },
];
const MIN_PAIRS = 5; // fewer paired rounds than this never get a star
const FDR = 0.05;

const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const short = (hash) => (hash ? hash.slice(0, 12) : '');
const envText = (v) => (Object.keys(v.env).length ? ` + ${Object.entries(v.env).map(([k, x]) => `${k}=${x}`).join(' ')}` : '');

// Round -> value of one variant on one case, failed runs left out.
function byRound(result, name, variant, metric) {
  const samples = (result.cases[name]?.samples?.[variant] ?? []).filter((s) => s.code === 0);
  return new Map(samples.map((s) => [s.round, metric.value(s)]).filter(([, x]) => x != null));
}

// The baseline first, then the A/A control, then the other variants.
function ordered(result) {
  const [base, ...others] = result.variants;
  return [base, ...others.filter((v) => v.aa), ...others.filter((v) => !v.aa)];
}

const ALL = 'all cases';

// Every paired comparison of one runner: one per metric, compared variant and case, plus one over
// all cases (per round, the median ratio over the cases), which shows a bias that hits every case.
// Benjamini-Hochberg runs over all tests of the compared variants, so the stars keep a 5% false
// discovery rate. The A/A control has its own two families, its "all cases" rows and its case rows,
// each at 2.5%: when the setup is clean all A/A tests are null, so a false A/A star comes in at most
// 5% of runs, however many real changes the other variants have.
function comparisons(result) {
  const [base, ...others] = ordered(result);
  const cells = [];
  const add = (metric, variant, name, c) => c && cells.push({ metric, variant, name, ...c, q: null, star: false });
  for (const metric of METRICS) {
    for (const v of others) {
      const perRound = new Map(); // round -> log ratios of all cases
      for (const name of result.caseNames) {
        const a = byRound(result, name, base.name, metric);
        const pairs = [...byRound(result, name, v.name, metric)].filter(([round]) => a.has(round)).map(([round, x]) => [round, x / a.get(round)]);
        for (const [round, ratio] of pairs) perRound.set(round, [...(perRound.get(round) ?? []), Math.log(ratio)]);
        add(metric, v, name, compareRatios(pairs.map(([, ratio]) => ratio)));
      }
      if (result.caseNames.length > 1) add(metric, v, ALL, compareRatios([...perRound.values()].map((xs) => Math.exp(median(xs)))));
    }
  }
  const families = [
    [cells.filter((c) => !c.variant.aa), FDR],
    [cells.filter((c) => c.variant.aa && c.name === ALL), FDR / 2],
    [cells.filter((c) => c.variant.aa && c.name !== ALL), FDR / 2],
  ];
  for (const [family, level] of families) {
    const tested = family.filter((c) => c.n >= MIN_PAIRS);
    bhAdjust(tested.map((c) => c.p)).forEach((q, i) => {
      tested[i].q = q;
      tested[i].star = q <= level;
    });
  }
  return cells;
}

const find = (cells, metric, variant, name) => cells.find((c) => c.metric === metric && c.variant === variant && c.name === name);
const header = (v) => `${v.name}${v.aa ? ' (A/A)' : ''}`;
const changeText = (c) => `${pct(c.change)}${c.star ? ' *' : ''}`;

function metricTable(result, cells, metric) {
  const [base, ...others] = ordered(result);
  const rows = [`| case | ${base.name} | ${others.map(header).join(' | ')} |`, `|---|${'---|'.repeat(others.length + 1)}`];
  for (const name of result.caseNames) {
    const cellsOfRow = [base, ...others].map((v) => {
      const values = [...byRound(result, name, v.name, metric).values()];
      if (!values.length) return 'n/a';
      const c = v === base ? null : find(cells, metric, v, name);
      return `${median(values).toFixed(0)}${c ? ` (${changeText(c)})` : ''}`;
    });
    rows.push(`| ${name} | ${cellsOfRow.join(' | ')} |`);
  }
  if (result.caseNames.length > 1) {
    const changes = others.map((v) => find(cells, metric, v, ALL)).map((c) => (c ? changeText(c) : 'n/a'));
    rows.push(`| ${ALL} | | ${changes.join(' | ')} |`);
  }
  return rows.join('\n');
}

function detailTable(result, cells, metric) {
  const rows = ['| variant | case | rounds | change | 95% CI | Wilcoxon p | BH q (star at 0.05, A/A at 0.025) |', '|---|---|---|---|---|---|---|'];
  for (const v of ordered(result).slice(1)) {
    for (const name of [...result.caseNames, ...(result.caseNames.length > 1 ? [ALL] : [])]) {
      const c = find(cells, metric, v, name);
      rows.push(
        c
          ? `| ${header(v)} | ${name} | ${c.n} | ${changeText(c)} | ${pct(c.lo)} to ${pct(c.hi)} | ${c.p.toFixed(4)} | ${c.q === null ? `fewer than ${MIN_PAIRS} rounds` : c.q.toFixed(4)} |`
          : `| ${header(v)} | ${name} | | n/a | | | |`,
      );
    }
  }
  return rows.join('\n');
}

function buildTable(result) {
  const rows = [
    '| build | commit | version | binding sha256 | package sha256 | built at | build image | C compiler | rustc |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const b of result.builds) {
    const m = b.meta;
    const commit = `${b.repo}@${b.sha.slice(0, 10)}${b.patch ? ` + ${b.patch}` : ''}`;
    rows.push(
      m
        ? `| ${b.name} | ${commit} | ${m.version} | ${short(m.bindingSha256)} | ${short(m.tarballSha256)} | ${m.builtAt ?? ''} | ${m.image ?? ''} | ${m.ccVersion ?? m.cc ?? ''} | ${m.rustc ?? ''} |`
        : `| ${b.name} | ${commit} | missing | | | | | | |`,
    );
  }
  return rows.join('\n');
}

export function reportOne(result) {
  const lines = [];
  const minutes = result.elapsedSeconds ? `, ${Math.round(result.elapsedSeconds / 60)} min` : '';
  lines.push(`## ${result.label}`, '');
  lines.push(`Runner: ${runnerLine(result.runner)}. Node ${result.runner.node}. ${result.roundsDone}/${result.rounds} rounds, ${result.caseNames.length} cases${minutes}.`, '');
  lines.push(buildTable(result), '');
  const images = new Set(result.builds.map((b) => b.meta?.image).filter(Boolean));
  if (images.size > 1) lines.push(`**Warning:** the builds come from different runner images (${[...images].join(', ')}), so their toolchains can differ.`, '');
  lines.push(
    `Variants: ${result.variants.map((v, i) => `${v.name}${i === 0 ? ' (baseline)' : ''}${v.aa ? ' (A/A control: a second install of the same build)' : ''} = ${v.build}${envText(v)}`).join(', ')}.`,
    '',
  );
  if (result.installs) lines.push(`Installs: ${result.installs.map((i) => `${i.dir} = ${i.build} (${short(i.bindingSha256)})`).join(', ')}. The package and binding of every install matched the sha256 of its build before the timed runs.`, '');
  for (const s of result.skippedVariants ?? []) lines.push(`Skipped variant ${s.name}: ${s.reason}.`, '');

  const mismatched = result.caseNames.filter((name) => new Set(Object.values(result.cases[name]?.hashes ?? {}).map((h) => h.hash)).size > 1);
  const hashed = result.caseNames.filter((name) => Object.keys(result.cases[name]?.hashes ?? {}).length === result.variants.length);
  if (mismatched.length === 0 && hashed.length === result.caseNames.length) {
    lines.push(`Output check: every variant wrote the same files on all ${hashed.length} cases.`, '');
  } else if (mismatched.length === 0) {
    lines.push(`Output check: every variant wrote the same files on ${hashed.length} cases. ${result.caseNames.length - hashed.length} case(s) were not checked because a variant failed.`, '');
  } else {
    lines.push(`Output check: **${mismatched.length} case(s) differ** (${hashed.length} of ${result.caseNames.length} cases hashed for every variant).`, '');
    for (const name of mismatched) {
      lines.push(`- ${name}: ${Object.entries(result.cases[name].hashes).map(([v, h]) => `${v} ${h.hash.slice(0, 12)} (${h.files} files, ${h.bytes} bytes)`).join(', ')}`);
    }
    lines.push('');
  }

  const cells = comparisons(result);
  const tested = cells.filter((c) => c.q !== null && !c.variant.aa);
  const few = cells.filter((c) => c.q === null).length;
  lines.push(
    `Statistics: each run is paired with the baseline run of the same case and round. Change = median of the per-round ratios; \`${ALL}\` = per round, the median ratio over the cases. \`*\` = Wilcoxon signed-rank test significant after Benjamini-Hochberg over the ${tested.length} tests of the compared variants on this runner (5% false discovery rate): ${tested.filter((c) => c.star).length} stars. The A/A control is tested apart (two families at 2.5% each), so a clean setup gets a false A/A star in at most 5% of runs.${few ? ` ${few} tests have fewer than ${MIN_PAIRS} paired rounds and get no star.` : ''}`,
    '',
  );
  for (const aa of result.variants.filter((v) => v.aa)) {
    const own = cells.filter((c) => c.variant === aa);
    const starred = own.filter((c) => c.star);
    const all = METRICS.map((m) => own.find((c) => c.metric === m && c.name === ALL)).filter(Boolean);
    const wall = own.filter((c) => c.metric.key === 'wall' && c.name !== ALL).map((c) => c.change);
    const sizes = [...all.map((c) => `${ALL} ${c.metric.key} ${pct(c.change)}`), ...(wall.length ? [`case rows wall ${pct(Math.min(...wall))} to ${pct(Math.max(...wall))}`] : [])];
    lines.push(
      starred.length
        ? `**Warning: the A/A control is not clean.** ${aa.name} runs the same build as ${result.variants[0].name}, so its ${starred.length} star(s) show a bias of the setup, not a real change: ${starred.map((c) => `${c.metric.key} ${c.name} ${pct(c.change)}`).join(', ')}. Do not trust changes of this size on this runner.`
        : `A/A control ${aa.name} vs ${result.variants[0].name}: ${sizes.join(', ')}; no star.`,
      '',
    );
  }

  for (const metric of METRICS) lines.push(`**${metric.title}** (change vs ${result.variants[0].name})`, '', metricTable(result, cells, metric), '');
  for (const metric of METRICS) {
    lines.push(`<details><summary>${metric.name}: 95% CI, Wilcoxon p and BH q</summary>`, '', detailTable(result, cells, metric), '', '</details>', '');
  }

  const failures = result.caseNames.flatMap((name) =>
    Object.entries(result.cases[name]?.failures ?? {}).filter(([, n]) => n > 0).map(([v, n]) => `${name} / ${v}: ${n}`),
  );
  if (failures.length) lines.push(`Failed runs (left out): ${failures.join(', ')}. Logs are in the results artifact.`, '');
  return lines.join('\n');
}

export function report(results) {
  const lines = [];
  if (results.length > 1) {
    lines.push('# A/B results', '', '| runner | CPU | vCPU | memory | OS |', '|---|---|---|---|---|');
    for (const r of results) lines.push(`| ${r.label} | ${cpuName(r.runner)} | ${r.runner.vcpus} | ${r.runner.memoryGiB} GiB | ${osName(r.runner)} |`);
    lines.push('');
  }
  for (const r of results) lines.push(reportOne(r));
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = process.argv.slice(2).filter((file) => fs.existsSync(file)).map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  if (results.length === 0) {
    console.log('No results.');
  } else {
    console.log(report(results));
  }
}
