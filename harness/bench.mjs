// Installs the builds made for this runner, then runs every variant on every case, interleaved like
// the local suite: per round and case one dropped warm-up (round 1: one per variant, and its output
// is hashed), then every variant once, in a Williams order that changes every round.
// Writes results/results.json after every round, and results/results.md at the end.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BENCHMARKS, bindingFileName, caseCommand as baseCaseCommand, isWin, readJson, run, writeJson } from './common.mjs';
import { extraCaseCommand } from './extra-cases.mjs';
import { runnerInfo } from './machine.mjs';
import { reportOne } from './report.mjs';

const plan = {
  builds: JSON.parse(process.env.BUILDS),
  variants: JSON.parse(process.env.VARIANTS),
  cases: JSON.parse(process.env.CASES),
  rounds: Number(process.env.ROUNDS),
};
const label = process.env.RUNNER_LABEL ?? `${process.platform}-${process.arch}`;
const maxMinutes = Number(process.env.MAX_MINUTES ?? 200);
const work = path.resolve('work');
const benchDir = path.join(work, 'benchmarks');
const outDir = path.resolve('results');
const logDir = path.join(outDir, 'logs');
const hookUrl = pathToFileURL(path.resolve('harness', 'hook.mjs')).href;
const rtime = path.resolve('harness', 'rtime.py');
const python = isWin ? 'python' : 'python3';
const started = Date.now();
const caseCommand = (name, pkgDir, hook) => extraCaseCommand(name, hook, pkgDir) ?? baseCaseCommand(name, pkgDir, hook);
fs.mkdirSync(logDir, { recursive: true });

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// 1. Install each build into its own directory: its packed package plus its own native binding.
// The A/A control gets a second install of its build. Each install is checked against the sha256
// values the build recorded, once, before the timed runs.
// download-artifact unpacks a lone matching artifact straight into pkgs/, not into its own folder.
if (plan.builds.length === 1 && fs.existsSync(path.resolve('pkgs', 'meta.json'))) {
  const only = path.resolve('pkgs', `pkg__${label}__${plan.builds[0].name}`);
  fs.mkdirSync(only, { recursive: true });
  for (const entry of fs.readdirSync('pkgs')) {
    if (path.resolve('pkgs', entry) !== only) fs.renameSync(path.resolve('pkgs', entry), path.join(only, entry));
  }
}
const metas = {};
for (const build of plan.builds) {
  const file = path.resolve('pkgs', `pkg__${label}__${build.name}`, 'meta.json');
  if (fs.existsSync(file)) metas[build.name] = readJson(file);
  else console.log(`::warning::build ${build.name} is missing on ${label}, its variants are skipped`);
}
const builds = plan.builds.map((build) => ({ ...build, meta: metas[build.name] ?? null }));

const installs = [];
function install(dir, buildName) {
  const artifact = path.resolve('pkgs', `pkg__${label}__${buildName}`);
  const meta = metas[buildName];
  const check = (file, expected) => {
    const actual = sha256(fs.readFileSync(file));
    if (actual !== expected) throw new Error(`${file} has sha256 ${actual}, build ${buildName} recorded ${expected}`);
  };
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(artifact, 'rolldown.tgz'), path.join(dir, 'rolldown.tgz'));
  check(path.join(dir, 'rolldown.tgz'), meta.tarballSha256);
  writeJson(path.join(dir, 'package.json'), { private: true, dependencies: { rolldown: 'file:./rolldown.tgz' } });
  run('npm', ['install', '--no-audit', '--no-fund', '--omit=optional', '--ignore-scripts'], { cwd: dir });
  const pkgDir = path.join(dir, 'node_modules', 'rolldown');
  // The loader looks in dist/ on some platforms and in dist/shared/ on others.
  for (const sub of ['dist', path.join('dist', 'shared')]) {
    const target = path.join(pkgDir, sub, bindingFileName());
    fs.copyFileSync(path.join(artifact, 'binding.node'), target);
    check(target, meta.bindingSha256);
  }
  installs.push({ dir: path.relative(work, dir).split(path.sep).join('/'), build: buildName, bindingSha256: meta.bindingSha256 });
  return pkgDir;
}
const buildDirs = {};
for (const build of plan.builds) if (metas[build.name]) buildDirs[build.name] = install(path.join(work, 'inst', build.name), build.name);
const pkgDirs = {}; // variant name -> the package it runs
for (const v of plan.variants) {
  if (metas[v.build]) pkgDirs[v.name] = v.aa ? install(path.join(work, 'inst-aa', v.name), v.build) : buildDirs[v.build];
}

const skippedVariants = [];
const variants = plan.variants.filter((v) => {
  if (!pkgDirs[v.name]) skippedVariants.push({ name: v.name, reason: `build ${v.build} is missing on this runner` });
  else if ((v.cpus || v.cpuQuota) && process.platform !== 'linux') skippedVariants.push({ name: v.name, reason: 'CPU limits work on Linux only' });
  else return true;
  return false;
});
if (variants.length === 0) throw new Error('no build is installed, nothing to run');

// CPU limits (Linux): `cpus` pins a variant's runs to those CPUs, like `taskset -c`; `cpuQuota` runs
// them in a cgroup v2 with that CPU quota (harness/cgroup.sh). rtime.py applies both before node starts.
const limitEnv = (v) => ({
  ...(v.cpus && { RTIME_CPUS: v.cpus }),
  ...(v.cpuQuota && { RTIME_CGROUP: `/sys/fs/cgroup/rcb/q${v.cpuQuota}` }),
});
const limited = variants.filter((v) => v.cpus || v.cpuQuota);
const quotas = [...new Set(limited.map((v) => v.cpuQuota).filter(Boolean))];
if (quotas.length) run('sudo', ['sh', path.resolve('harness', 'cgroup.sh'), String(process.pid), String(os.userInfo().uid), ...quotas.map(String)]);

const result = {
  version: 2,
  label,
  date: new Date().toISOString(),
  runner: { ...runnerInfo(), python: run(python, ['--version'], { capture: true, allowFail: true }) },
  benchmarks: BENCHMARKS,
  builds,
  installs,
  variants,
  skippedVariants,
  rounds: plan.rounds,
  roundsDone: 0,
  caseNames: plan.cases,
  cases: Object.fromEntries(
    plan.cases.map((name) => [
      name,
      { hashes: {}, samples: Object.fromEntries(variants.map((v) => [v.name, []])), failures: Object.fromEntries(variants.map((v) => [v.name, 0])) },
    ]),
  ),
  loads: [],
  elapsedSeconds: 0,
};
console.log(JSON.stringify(result.runner, null, 2));

// What a limited run sees: the CPU count of nproc, Node and Rust (rolldown sizes its pools from
// Rust's available_parallelism), and the CPU time per wall time of 4 busy threads for 1 s.
const limitLines = [];
if (limited.length) {
  const src = path.join(work, 'cpu-probe.rs');
  const bin = path.join(work, 'cpu-probe');
  fs.writeFileSync(
    src,
    `use std::time::{Duration, Instant};
fn main() {
  println!("{}", std::thread::available_parallelism().map_or(0, |n| n.get()));
  let end = Instant::now() + Duration::from_secs(1);
  let busy: Vec<_> = (0..4).map(|_| std::thread::spawn(move || while Instant::now() < end { std::hint::spin_loop() })).collect();
  busy.into_iter().for_each(|t| t.join().unwrap());
}
`,
  );
  const hasRust = run('rustc', ['-O', src, '-o', bin], { capture: true, allowFail: true }) !== null;
  const probe = (v, cmd) => {
    const usageFile = path.join(work, 'probe-usage.json');
    const out = spawnSync(python, [rtime, usageFile, ...cmd], { env: { ...process.env, ...limitEnv(v) }, encoding: 'utf8' });
    const usage = out.status === 0 && fs.existsSync(usageFile) ? readJson(usageFile) : null;
    return { text: out.status === 0 && usage?.code === 0 ? out.stdout.trim() : `failed: ${(out.stderr ?? '').trim().slice(-200)}`, usage };
  };
  result.limits = {};
  limitLines.push('', '### CPU limits: what a run sees', '', '| variant | limit | nproc | Node availableParallelism | Rust available_parallelism | 4 busy threads: CPU / wall |', '|---|---|---|---|---|---|');
  for (const v of [{ name: '(no limit)', env: {} }, ...limited]) {
    const rust = hasRust ? probe(v, [bin]) : { text: 'no rustc', usage: null };
    const info = {
      limit: v.cpus ? `CPUs ${v.cpus}` : v.cpuQuota ? `quota ${v.cpuQuota} CPUs` : 'none',
      nproc: probe(v, ['nproc']).text,
      node: probe(v, [process.execPath, '-p', 'require("os").availableParallelism()']).text,
      rust: rust.text,
      busy: rust.usage?.code === 0 ? Number(((rust.usage.user + rust.usage.sys) / rust.usage.wall).toFixed(2)) : null,
    };
    result.limits[v.name] = info;
    limitLines.push(`| ${v.name} | ${info.limit} | ${info.nproc} | ${info.node} | ${info.rust} | ${info.busy ?? '-'} |`);
  }
  console.log(limitLines.join('\n'));
}

// Hash of every output file, by path relative to the output directory.
function hashDir(dir) {
  const files = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, entry.name);
      if (entry.isDirectory()) walk(file);
      else files.push([path.relative(dir, file).split(path.sep).join('/'), file]);
    }
  };
  walk(dir);
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let bytes = 0;
  const lines = files.map(([rel, file]) => {
    const data = fs.readFileSync(file);
    bytes += data.length;
    return `${rel}\0${sha256(data)}`;
  });
  return { hash: sha256(lines.join('\n')), files: files.length, bytes };
}

function runOnce(name, variant, round, kind) {
  const pkgDir = pkgDirs[variant.name];
  const cmd = caseCommand(name, pkgDir, hookUrl);
  const output = path.join(benchDir, cmd.outDir);
  if (kind === 'hash') fs.rmSync(output, { recursive: true, force: true });
  const usageFile = path.join(work, 'usage.json');
  const logFile = path.join(work, 'last.log');
  fs.rmSync(usageFile, { force: true });
  const fd = fs.openSync(logFile, 'w');
  const start = Math.round((Date.now() - started) / 100) / 10; // seconds since the bench started
  const child = spawnSync(python, [rtime, usageFile, process.execPath, ...cmd.args], {
    cwd: benchDir,
    env: { ...process.env, BENCH: cmd.bench, PKG: pkgDir, ...cmd.env, ...variant.env, ...limitEnv(variant) },
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const sample =
    child.status === 0 && fs.existsSync(usageFile)
      ? readJson(usageFile)
      : { wall: null, user: null, sys: null, rss: null, code: -1, error: String(child.error ?? `rtime exited with ${child.status}`) };
  sample.round = round;
  sample.start = start;
  if (sample.code !== 0) {
    const kept = path.join(logDir, `${name.replace(':', '_')}.${variant.name}.r${round}.${kind}.log`);
    fs.copyFileSync(logFile, kept);
    console.log(`::warning::${name} / ${variant.name}, round ${round} (${kind}) failed with code ${sample.code}`);
    console.log(fs.readFileSync(logFile, 'utf8').split('\n').slice(-30).join('\n'));
  } else if (kind === 'hash') {
    result.cases[name].hashes[variant.name] = fs.existsSync(output) ? hashDir(output) : { hash: 'no-output', files: 0, bytes: 0 };
  }
  return sample;
}

// The busiest processes right now, to see what else runs on the runner between our runs.
function topProcesses() {
  const args = { darwin: ['-Ao', 'pcpu=,comm=', '-r'], linux: ['-eo', 'pcpu=,comm=', '--sort=-pcpu'] }[process.platform];
  const text = args && run('ps', args, { capture: true, allowFail: true });
  return text ? text.split('\n').slice(0, 6).map((line) => line.trim().replace(/\s+/, ' ').replace(/ \/.*\//, ' ')) : null;
}

// Williams order of the variants in one round: over n rounds (2n when n is odd) every variant
// runs in every slot equally often and right after every other variant equally often.
function order(n, round) {
  const first = Array.from({ length: n }, (_, k) => (k % 2 ? (k + 1) / 2 : (n - k / 2) % n));
  const r = (round - 1) % (n % 2 ? 2 * n : n);
  const row = first.map((v) => (v + r) % n);
  return r < n ? row : row.reverse();
}

// 2. Rounds.
const dead = new Set(); // case and variant pairs whose first run failed
const key = (name, v) => `${name}\0${v.name}`;
const n = variants.length;
let roundSeconds = 0;
for (let round = 1; round <= plan.rounds; round++) {
  const minutes = (Date.now() - started) / 60000;
  if (round > 1 && minutes + roundSeconds / 60 > maxMinutes) {
    console.log(`::warning::stopped after ${round - 1} rounds to stay within ${maxMinutes} minutes`);
    break;
  }
  const roundStart = Date.now();
  if (!isWin) result.loads.push({ round, load1: Number(os.loadavg()[0].toFixed(2)), top: topProcesses() });
  for (const name of plan.cases) {
    const c = result.cases[name];
    if (round === 1) {
      for (const v of variants) {
        if (runOnce(name, v, round, 'hash').code === 0) continue;
        dead.add(key(name, v));
        c.failures[v.name]++;
      }
    }
    const sequence = order(n, round).map((i) => variants[i]).filter((v) => !dead.has(key(name, v)));
    // The warm-up runs the variant of the first slot, so it rotates with the order.
    if (round > 1 && sequence.length) runOnce(name, sequence[0], round, 'warmup');
    const line = [];
    for (const [slot, v] of sequence.entries()) {
      const sample = runOnce(name, v, round, 'run');
      sample.slot = slot;
      c.samples[v.name].push(sample);
      if (sample.code !== 0) c.failures[v.name]++;
      line.push(`${v.name} ${sample.code === 0 ? Math.round(sample.wall) : 'FAILED'}`);
    }
    console.log(`round ${round} ${name}: ${line.join(', ')}`);
  }
  roundSeconds = (Date.now() - roundStart) / 1000;
  result.roundsDone = round;
  result.elapsedSeconds = Math.round((Date.now() - started) / 1000);
  writeJson(path.join(outDir, 'results.json'), result);
  console.log(`round ${round}/${plan.rounds} took ${Math.round(roundSeconds)} s`);
}

// 3. Thread probe, not timed: each variant runs the probe cases twice more while rtime.py counts the
// threads of the build process every 5 ms. A reader pool that knows ROLLDOWN_TEST_IO_STATS also logs
// its reader starts, growth and exits.
// r106: every case is probed, and a runtime that knows NAPI_RUNTIME_SPIN_STATS prints its idle spin counts.
// r107: no probe (the builds have no spin stats; it only adds time).
const PROBE_CASES = [];
const probeEnv = { RTIME_THREADS: '1', ROLLDOWN_TEST_IO_STATS: '1', NAPI_RUNTIME_SPIN_STATS: '1' };
result.threads = {};
const probeLines = ['', '### Threads seen during the build (probe runs, not timed)', '', '| case | variant | threads max | rolldown-io max | reader starts | grow events | reader exits |', '|---|---|---|---|---|---|---|'];
for (const name of PROBE_CASES) {
  result.threads[name] = {};
  for (const v of variants.filter((x) => !x.aa && !dead.has(key(name, x)))) {
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const sample = runOnce(name, { ...v, env: { ...v.env, ...probeEnv } }, 0, 'probe');
      const io = fs.readFileSync(path.join(work, 'last.log'), 'utf8').split('\n').filter((line) => line.startsWith('rolldown-io: '));
      runs.push({ wall: sample.wall, code: sample.code, series: sample.threads ?? [], io });
    }
    result.threads[name][v.name] = runs;
    const col = (f) => runs.map(f).join(' / ');
    const max = (r, k) => Math.max(0, ...r.series.map((x) => x[k]));
    const count = (r, text) => r.io.filter((line) => line.includes(text)).length;
    probeLines.push(`| ${name} | ${v.name} | ${col((r) => max(r, 1))} | ${col((r) => max(r, 2))} | ${col((r) => count(r, 'start reader'))} | ${col((r) => count(r, 'grow to'))} | ${col((r) => count(r, 'exits'))} |`);
  }
}
writeJson(path.join(outDir, 'results.json'), result);
console.log(probeLines.join('\n'));

fs.writeFileSync(path.join(outDir, 'results.md'), `${reportOne(result)}\n${[...limitLines, ...probeLines].join('\n')}\n`);
const failed = Object.values(result.cases).some((c) => Object.values(c.failures).some((count) => count > 0));
if (failed || skippedVariants.length) {
  console.log('::error::some runs failed or some variants were skipped, see the summary');
  process.exitCode = 1;
}
