// Installs the builds made for this runner, then runs every variant on every case, interleaved like
// the local suite: per round and case one dropped warm-up (round 1: one per variant, and its output
// is hashed), then every variant once, in an order that rotates every round.
// Writes results/results.json after every round, and results/results.md at the end.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { BENCHMARKS, bindingFileName, caseCommand, isWin, readJson, run, writeJson } from './common.mjs';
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
fs.mkdirSync(logDir, { recursive: true });

// 1. Install each build: its packed package plus its own native binding.
const installed = {};
const builds = [];
for (const build of plan.builds) {
  const artifact = path.resolve('pkgs', `pkg__${label}__${build.name}`);
  if (!fs.existsSync(path.join(artifact, 'meta.json'))) {
    console.log(`::warning::build ${build.name} is missing on ${label}, its variants are skipped`);
    builds.push({ ...build, meta: null });
    continue;
  }
  const dir = path.join(work, 'inst', build.name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(artifact, 'rolldown.tgz'), path.join(dir, 'rolldown.tgz'));
  writeJson(path.join(dir, 'package.json'), { private: true, dependencies: { rolldown: 'file:./rolldown.tgz' } });
  run('npm', ['install', '--no-audit', '--no-fund', '--omit=optional', '--ignore-scripts'], { cwd: dir });
  const pkgDir = path.join(dir, 'node_modules', 'rolldown');
  // The loader looks in dist/ on some platforms and in dist/shared/ on others.
  for (const sub of ['dist', path.join('dist', 'shared')]) {
    fs.copyFileSync(path.join(artifact, 'binding.node'), path.join(pkgDir, sub, bindingFileName()));
  }
  installed[build.name] = pkgDir;
  builds.push({ ...build, meta: readJson(path.join(artifact, 'meta.json')) });
}

const skippedVariants = [];
const variants = plan.variants.filter((v) => {
  if (installed[v.build]) return true;
  skippedVariants.push({ name: v.name, reason: `build ${v.build} is missing on this runner` });
  return false;
});
if (variants.length === 0) throw new Error('no build is installed, nothing to run');

const result = {
  version: 1,
  label,
  date: new Date().toISOString(),
  runner: { ...runnerInfo(), python: run(python, ['--version'], { capture: true, allowFail: true }) },
  benchmarks: BENCHMARKS,
  builds,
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

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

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
  const pkgDir = installed[variant.build];
  const cmd = caseCommand(name, pkgDir, hookUrl);
  const output = path.join(benchDir, cmd.outDir);
  if (kind === 'hash') fs.rmSync(output, { recursive: true, force: true });
  const usageFile = path.join(work, 'usage.json');
  const logFile = path.join(work, 'last.log');
  fs.rmSync(usageFile, { force: true });
  const fd = fs.openSync(logFile, 'w');
  const child = spawnSync(python, [rtime, usageFile, process.execPath, ...cmd.args], {
    cwd: benchDir,
    env: { ...process.env, BENCH: cmd.bench, PKG: pkgDir, ...variant.env },
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const sample =
    child.status === 0 && fs.existsSync(usageFile)
      ? readJson(usageFile)
      : { wall: null, user: null, sys: null, rss: null, code: -1, error: String(child.error ?? `rtime exited with ${child.status}`) };
  sample.round = round;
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
    const alive = variants.filter((v) => !dead.has(key(name, v)));
    for (const v of round === 1 ? variants : alive.slice(0, 1)) {
      const sample = runOnce(name, v, round, round === 1 ? 'hash' : 'warmup');
      if (round === 1 && sample.code !== 0) {
        dead.add(key(name, v));
        c.failures[v.name]++;
      }
    }
    const line = [];
    for (let k = 0; k < n; k++) {
      const v = variants[(k + round) % n];
      if (dead.has(key(name, v))) continue;
      const sample = runOnce(name, v, round, 'run');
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

fs.writeFileSync(path.join(outDir, 'results.md'), `${reportOne(result)}\n`);
const failed = Object.values(result.cases).some((c) => Object.values(c.failures).some((count) => count > 0));
if (failed || skippedVariants.length) {
  console.log('::error::some runs failed or some variants were skipped, see the summary');
  process.exitCode = 1;
}
