// report.mjs <results.json>...: prints a markdown report of one or more bench results.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { cpuName, osName, runnerLine } from './machine.mjs';
import { compare, median } from './stats.mjs';

const METRICS = [
  { key: 'wall', title: 'Wall time, median ms', value: (s) => s.wall, digits: 0 },
  { key: 'cpu', title: 'CPU time (user + sys), median ms', value: (s) => s.user + s.sys, digits: 0 },
  { key: 'rss', title: 'Peak RSS, median MiB', value: (s) => s.rss, digits: 0 },
];

const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

function okSamples(result, name, variant) {
  return (result.cases[name]?.samples?.[variant] ?? []).filter((s) => s.code === 0);
}

function metricTable(result, metric) {
  const [base, ...others] = result.variants.map((v) => v.name);
  const rows = [`| case | ${base} | ${others.join(' | ')} |`, `|---|${'---|'.repeat(others.length + 1)}`];
  for (const name of result.caseNames) {
    const a = okSamples(result, name, base).map(metric.value).filter((x) => x != null);
    const cells = [a.length ? median(a).toFixed(metric.digits) : 'n/a'];
    for (const v of others) {
      const b = okSamples(result, name, v).map(metric.value).filter((x) => x != null);
      if (!b.length) cells.push('n/a');
      else if (!a.length) cells.push(median(b).toFixed(metric.digits));
      else {
        const c = compare(a, b);
        cells.push(`${median(b).toFixed(metric.digits)} (${c ? `${pct(c.change)}${c.significant ? ' *' : ''}` : pct(median(b) / median(a) - 1)})`);
      }
    }
    rows.push(`| ${name} | ${cells.join(' | ')} |`);
  }
  return rows.join('\n');
}

function detailTable(result) {
  const [base, ...others] = result.variants.map((v) => v.name);
  const rows = ['| case | variant | n | wall change | 95% CI | Mann-Whitney p |', '|---|---|---|---|---|---|'];
  for (const name of result.caseNames) {
    const a = okSamples(result, name, base).map((s) => s.wall);
    for (const v of others) {
      const b = okSamples(result, name, v).map((s) => s.wall);
      const c = compare(a, b);
      rows.push(c ? `| ${name} | ${v} | ${a.length}/${b.length} | ${pct(c.change)} | ${pct(c.lo)} to ${pct(c.hi)} | ${c.p.toFixed(3)} |` : `| ${name} | ${v} | ${a.length}/${b.length} | n/a | | |`);
    }
  }
  return rows.join('\n');
}

export function reportOne(result) {
  const lines = [];
  const minutes = result.elapsedSeconds ? `, ${Math.round(result.elapsedSeconds / 60)} min` : '';
  lines.push(`## ${result.label}`, '');
  lines.push(`Runner: ${runnerLine(result.runner)}. Node ${result.runner.node}. ${result.roundsDone}/${result.rounds} rounds, ${result.caseNames.length} cases${minutes}.`, '');
  lines.push(
    `Builds: ${result.builds.map((b) => `${b.name} = ${b.repo}@${b.sha.slice(0, 10)}${b.patch ? ` + ${b.patch}` : ''}${b.meta ? ` (${b.meta.version}, ${b.meta.rustc.split(' ').slice(0, 2).join(' ')}, cargo ${b.meta.cargoSeconds} s)` : ' (missing)'}`).join('; ')}.`,
    '',
  );
  lines.push(
    `Variants: ${result.variants.map((v, i) => `${v.name}${i === 0 ? ' (baseline)' : ''} = ${v.build}${Object.keys(v.env).length ? ` + ${Object.entries(v.env).map(([k, x]) => `${k}=${x}`).join(' ')}` : ''}`).join(', ')}.`,
    '',
  );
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

  for (const metric of METRICS) {
    lines.push(`**${metric.title}** (change vs ${result.variants[0].name}; * = the 95% bootstrap CI of the median change excludes 0)`, '', metricTable(result, metric), '');
  }
  lines.push('<details><summary>Wall time: 95% CI and Mann-Whitney p</summary>', '', detailTable(result), '', '</details>', '');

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
