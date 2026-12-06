// Diagnostic runs (workflow mode `diag`). Same install, warm-up and rotation as bench.mjs, but each
// run also records where its time went: phase marks (rolldown CLI items) and, on Linux, per-thread
// CPU time, run-queue wait and context switches. Items:
//   dash       rolldown CLI, react-dashboard (JS load hook with lightningcss per CSS file)
//   r10k       rolldown CLI, react-10000 (no JS hooks; contrast)
//   hook-sync  diag-hookbench.mjs: 10000 virtual modules, sync resolveId/load/transform in JS
//   hook-async the same with async hooks
// On Linux with DIAG_WAKES=1, a last pass counts who wakes whom (bpftrace sched_waking) and the
// futex wake calls per thread, 3 runs per item and variant, outside the timed runs.
// Writes results/diag.json and results/diag.md.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bindingFileName, isWin, readJson, run, writeJson } from './common.mjs';
import { runnerInfo, runnerLine } from './machine.mjs';
import { perfCategories, threadKindOfComm } from './diag-perfcat.mjs';
import { compareRatios, median } from './stats.mjs';

// DIAG_JSON (a JSON object from the workflow input) sets DIAG_* variables.
for (const [k, v] of Object.entries(JSON.parse(process.env.DIAG_JSON || '{}'))) {
  if (/^DIAG_[A-Z_]+$/.test(k)) process.env[k] = String(v);
}

const plan = {
  builds: JSON.parse(process.env.BUILDS),
  variants: JSON.parse(process.env.VARIANTS),
  rounds: Number(process.env.ROUNDS),
  items: (process.env.DIAG_ITEMS || 'dash,r10k,hook-sync,hook-async').split(',').map((s) => s.trim()).filter(Boolean),
  hookModules: process.env.DIAG_HOOK_MODULES || '10000',
  hookBuilds: process.env.DIAG_HOOK_BUILDS || '5',
};
const label = process.env.RUNNER_LABEL ?? `${process.platform}-${process.arch}`;
const work = path.resolve('work');
const benchDir = path.join(work, 'benchmarks');
const outDir = path.resolve('results');
const logDir = path.join(outDir, 'logs');
const hookUrl = pathToFileURL(path.resolve('harness', 'hook.mjs')).href;
const preloadUrl = pathToFileURL(path.resolve('harness', 'diag-preload.mjs')).href;
const hookbench = path.resolve('harness', 'diag-hookbench.mjs');
const rtime = path.resolve('harness', 'rtime.py');
const python = isWin ? 'python' : 'python3';
fs.mkdirSync(logDir, { recursive: true });

// 1. Install each build (as bench.mjs does).
const installed = {};
const builds = [];
for (const build of plan.builds) {
  const artifact = path.resolve('pkgs', `pkg__${label}__${build.name}`);
  if (!fs.existsSync(path.join(artifact, 'meta.json'))) {
    console.log(`::warning::build ${build.name} is missing on ${label}`);
    continue;
  }
  const dir = path.join(work, 'inst', build.name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(artifact, 'rolldown.tgz'), path.join(dir, 'rolldown.tgz'));
  writeJson(path.join(dir, 'package.json'), { private: true, dependencies: { rolldown: 'file:./rolldown.tgz' } });
  run('npm', ['install', '--no-audit', '--no-fund', '--omit=optional', '--ignore-scripts'], { cwd: dir });
  const pkgDir = path.join(dir, 'node_modules', 'rolldown');
  for (const sub of ['dist', path.join('dist', 'shared')]) {
    fs.copyFileSync(path.join(artifact, 'binding.node'), path.join(pkgDir, sub, bindingFileName()));
  }
  installed[build.name] = pkgDir;
  builds.push({ ...build, meta: readJson(path.join(artifact, 'meta.json')) });
}
const variants = plan.variants.filter((v) => installed[v.build]);
if (!variants.length) throw new Error('no build is installed');

// 2. Config wrappers that add phase marks to the CLI cases.
const phasePlugin = `{
  name: 'rd-diag',
  buildStart() { globalThis.__rdDiag?.mark('buildStart'); },
  buildEnd() { globalThis.__rdDiag?.mark('buildEnd'); },
  renderStart() { globalThis.__rdDiag?.mark('renderStart'); },
  generateBundle() { globalThis.__rdDiag?.mark('generateBundle'); },
  writeBundle() { globalThis.__rdDiag?.mark('writeBundle'); },
  closeBundle() { globalThis.__rdDiag?.mark('closeBundle'); },
}`;
for (const [file, base] of [['diag-dashboard.config.mjs', 'rolldown-dashboard.config.mjs'], ['diag-wrap.config.mjs', 'rolldown.config.mjs']]) {
  fs.writeFileSync(
    path.join(benchDir, file),
    `import config from './${base}';\nexport default { ...config, plugins: [...[config.plugins ?? []].flat(), ${phasePlugin}] };\n`,
  );
}

const ITEMS = {
  dash: { env: { BENCH: 'react-dashboard' }, args: (pkg) => ['--import', hookUrl, '--import', preloadUrl, path.join(pkg, 'bin', 'cli.mjs'), '-c', 'diag-dashboard.config.mjs'] },
  r10k: { env: { BENCH: 'react-10000' }, args: (pkg) => ['--import', hookUrl, '--import', preloadUrl, path.join(pkg, 'bin', 'cli.mjs'), '-c', 'diag-wrap.config.mjs'] },
  'hook-sync': { env: {}, args: () => ['--import', hookUrl, hookbench, 'sync', plan.hookModules, plan.hookBuilds] },
  'hook-async': { env: {}, args: () => ['--import', hookUrl, hookbench, 'async', plan.hookModules, plan.hookBuilds] },
};
for (const item of plan.items) if (!ITEMS[item]) throw new Error(`unknown diag item ${item}`);

const result = {
  version: 1,
  kind: 'diag',
  label,
  date: new Date().toISOString(),
  runner: runnerInfo(),
  builds,
  variants,
  plan,
  samples: Object.fromEntries(plan.items.map((item) => [item, Object.fromEntries(variants.map((v) => [v.name, []]))])),
  wakes: null,
};

// Per-call timing from builds with patches/napi-trace.patch (NAPI_HOOK_TRACE). Columns are ns
// stamps; 0 = not reached. The first 1/(builds+1) of the calls (the warm-up build) is dropped.
const TRACE_SEGMENTS = {
  submitCost: (r) => r.queued - r.submit, // worker: napi_call_threadsafe_function
  queueWait: (r) => r.dispatch - r.submit, // until the JS thread starts the call
  args: (r) => r.js_call - r.dispatch, // JS thread: arguments to JS values
  js: (r) => r.js_ret - r.js_call, // the JS function (sync part)
  convert: (r) => r.send - r.js_ret, // return value to Rust (a promise: then/catch set up)
  wake: (r) => r.sent - r.send, // JS thread: oneshot send + waking the task
  wakeToReady: (r) => r.ready - r.sent, // until a worker polls the task and sees the value
  thenWake: (r) => (r.then ? r.then_sent - r.then : null), // async: the promise's then -> wake
  thenToReady: (r) => (r.then && r.pready ? r.pready - r.then_sent : null), // async: until a worker sees it
};
const pctl = (xs, q) => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))];
function analyzeTrace(file, builds) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8').split('\n');
  const threads = text.filter((l) => l.startsWith('# thread ')).map((l) => l.slice(9));
  const head = text.find((l) => l.startsWith('id,')).split(',');
  let rows = [];
  for (const line of text) {
    if (!line || line.startsWith('#') || line.startsWith('id,')) continue;
    const v = line.split(',').map(Number);
    const r = Object.fromEntries(head.map((h, i) => [h, v[i]]));
    if (r.submit && r.dispatch && r.sent && r.ready) rows.push(r);
  }
  const all = rows.length;
  if (builds) rows = rows.filter((r) => r.id > all / (builds + 1));
  const segs = {};
  for (const [name, f] of Object.entries(TRACE_SEGMENTS)) {
    const xs = rows.map(f).filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
    if (!xs.length) continue;
    const sum = xs.reduce((a, b) => a + b, 0);
    segs[name] = { n: xs.length, p50: pctl(xs, 0.5), p90: pctl(xs, 0.9), p99: pctl(xs, 0.99), mean: sum / xs.length, sumMs: sum / 1e6 };
  }
  // JS thread: union of [dispatch, sent] and [then, then_sent]; the rest of the span is the time
  // the JS thread spent outside our calls (idle, other callbacks, GC).
  const iv = [];
  for (const r of rows) {
    iv.push([r.dispatch, r.sent]);
    if (r.then && r.then_sent) iv.push([r.then, r.then_sent]);
  }
  iv.sort((a, b) => a[0] - b[0]);
  let busy = 0;
  let end = 0;
  for (const [a, b] of iv) {
    if (b <= end) continue;
    busy += b - Math.max(a, end);
    end = b;
  }
  const span = iv.length ? end - iv[0][0] : 0;
  const sameThread = rows.filter((r) => (r.threads & 0xffff) === ((r.threads >> 16) & 0xffff)).length;
  return { calls: rows.length, droppedWarmup: all - rows.length, segs, jsBusyMs: busy / 1e6, jsSpanMs: span / 1e6, readyOnSubmitThread: rows.length ? sameThread / rows.length : null, threads };
}

function runOnce(item, variant, round, kind) {
  const pkgDir = installed[variant.build];
  const usageFile = path.join(work, 'usage.json');
  const diagFile = path.join(work, 'diag-run.json');
  const logFile = path.join(work, 'last.log');
  const traceFile = path.join(work, 'trace.csv');
  for (const f of [usageFile, diagFile, traceFile]) fs.rmSync(f, { force: true });
  const traceEnv = process.env.DIAG_TRACE === '1' ? { NAPI_HOOK_TRACE: traceFile } : {};
  // Runtime event counters from builds with patches/r101-rt-diag.patch (NAPI_RT_STATS).
  const statsFile = path.join(work, 'rtstats.txt');
  fs.rmSync(statsFile, { force: true });
  if (process.env.DIAG_RTSTATS === '1') traceEnv.NAPI_RT_STATS = statsFile;
  const fd = fs.openSync(logFile, 'w');
  const child = spawnSync(python, [rtime, usageFile, process.execPath, ...ITEMS[item].args(pkgDir)], {
    cwd: benchDir,
    env: { ...process.env, ...ITEMS[item].env, PKG: pkgDir, DIAG_OUT: diagFile, ...traceEnv, ...variant.env },
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const sample = child.status === 0 && fs.existsSync(usageFile) ? readJson(usageFile) : { code: -1 };
  sample.round = round;
  if (sample.code === 0 && fs.existsSync(diagFile)) sample.diag = readJson(diagFile);
  if (sample.code === 0 && fs.existsSync(statsFile)) {
    // "<thread name prefix>\t<counter>\t<value>" lines; summed over thread kinds here.
    const stats = {};
    for (const line of fs.readFileSync(statsFile, 'utf8').split('\n')) {
      const [who, name, value] = line.split('\t');
      if (!name) continue;
      const kind = who.startsWith('rolldown-runtim') ? 'pool' : who.startsWith('rolldown-io') ? 'io' : 'other';
      (stats[kind] ??= {})[name] = ((stats[kind] ?? {})[name] ?? 0) + Number(value);
      stats.all = stats.all ?? {};
      stats.all[name] = (stats.all[name] ?? 0) + Number(value);
    }
    sample.rtstats = stats;
  }
  if (sample.code === 0 && fs.existsSync(traceFile)) {
    sample.trace = analyzeTrace(traceFile, item.startsWith('hook') ? Number(plan.hookBuilds) : 0);
    // Keep one raw trace per item and variant.
    const keep = path.join(outDir, 'traces', `${item}.${variant.name}.csv`);
    if (kind === 'run' && !fs.existsSync(keep)) {
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.copyFileSync(traceFile, keep);
    }
  }
  if (sample.code !== 0) {
    fs.copyFileSync(logFile, path.join(logDir, `${item}.${variant.name}.r${round}.${kind}.log`));
    console.log(`::warning::${item} / ${variant.name} round ${round} (${kind}) failed`);
    console.log(fs.readFileSync(logFile, 'utf8').split('\n').slice(-30).join('\n'));
  }
  return sample;
}

// 3. Timed rounds: round 1 warms every variant, later rounds warm the first; the order rotates.
const n = variants.length;
for (let round = 1; round <= plan.rounds; round++) {
  for (const item of plan.items) {
    for (const v of round === 1 ? variants : variants.slice(0, 1)) runOnce(item, v, round, 'warmup');
    const line = [];
    for (let k = 0; k < n; k++) {
      const v = variants[(k + round) % n];
      const s = runOnce(item, v, round, 'run');
      result.samples[item][v.name].push(s);
      line.push(`${v.name} ${s.code === 0 ? Math.round(s.wall) : 'FAILED'}`);
    }
    console.log(`round ${round} ${item}: ${line.join(', ')}`);
  }
  writeJson(path.join(outDir, 'diag.json'), result);
}

// 4. Who wakes whom (Linux, bpftrace), outside the timed runs.
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function wakesPass() {
  if (process.platform !== 'linux' || process.env.DIAG_WAKES !== '1') return null;
  if (run('bash', ['-c', 'command -v bpftrace || (sudo apt-get update -q && sudo apt-get install -y -q bpftrace) > /dev/null'], { allowFail: true, capture: true }) === null) {
    console.log('::warning::bpftrace is not available, no wake counts');
    return null;
  }
  const script = path.join(work, 'wakes.bt');
  fs.writeFileSync(
    script,
    [
      'tracepoint:sched:sched_waking { @w[pid, tid == pid, comm, args->comm] = count(); }',
      'tracepoint:syscalls:sys_enter_futex /(args->op & 127) == 1 || (args->op & 127) == 10/ { @fw[pid, tid == pid, comm] = count(); }',
      'tracepoint:syscalls:sys_enter_futex /(args->op & 127) == 0 || (args->op & 127) == 9/ { @fs[pid, tid == pid, comm] = count(); }',
      '',
    ].join('\n'),
  );
  const out = path.join(work, 'wakes.txt');
  fs.rmSync(out, { force: true });
  const bt = spawn('sudo', ['bpftrace', '-q', '-o', out, script], { stdio: 'inherit' });
  sleep(8000);
  const runs = [];
  for (const item of plan.items) {
    for (const v of variants) {
      for (let i = 0; i < 3; i++) {
        const r = spawnSync(process.execPath, ITEMS[item].args(installed[v.build]), {
          cwd: benchDir,
          env: { ...process.env, ...ITEMS[item].env, PKG: installed[v.build], ...v.env },
          stdio: 'ignore',
        });
        runs.push({ item, variant: v.name, pid: r.pid, code: r.status });
      }
    }
  }
  run('sudo', ['pkill', '-INT', '-x', 'bpftrace'], { allowFail: true });
  for (let i = 0; i < 60 && bt.exitCode === null; i++) sleep(500);
  const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  fs.copyFileSync(out, path.join(outDir, 'wakes.txt'));
  const rows = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^@(w|fw|fs)\[(\d+), (\d+), (.*)\]: (\d+)$/);
    if (!m) continue;
    const [, map, pid, isMain, rest, count] = m;
    const parts = rest.split(', ');
    rows.push({ map, pid: Number(pid), js: isMain === '1', comm: parts[0], wakee: parts[1] ?? null, count: Number(count) });
  }
  return { runs, rows };
}
result.wakes = wakesPass();

// 5. Where the CPU goes (Linux, DIAG_PERF=1): perf record (cpu-clock, 1999 Hz, no call graph) of 3 runs
// per item (DIAG_PERF_ITEMS, default dash) and variant; samples per thread kind and per symbol. Needs
// builds with symbols (build env CARGO_PROFILE_RELEASE_STRIP=none).
function perfPass() {
  if (process.platform !== 'linux' || process.env.DIAG_PERF !== '1') return null;
  const ok = run('bash', ['-c', 'command -v perf > /dev/null && perf --version > /dev/null 2>&1 || (sudo apt-get update -q > /dev/null && sudo apt-get install -y -q linux-tools-$(uname -r) linux-tools-generic > /dev/null 2>&1); perf --version'], { allowFail: true, capture: true });
  if (ok === null) {
    console.log('::warning::perf is not available');
    return null;
  }
  run('sudo', ['sysctl', '-w', 'kernel.perf_event_paranoid=-1'], { allowFail: true });
  run('sudo', ['sysctl', '-w', 'kernel.kptr_restrict=0'], { allowFail: true });
  const items = (process.env.DIAG_PERF_ITEMS || 'dash').split(',');
  const out = {};
  for (const item of items) {
    out[item] = {};
    for (const v of variants) {
      const acc = { runs: 0, comm: {}, sym: {}, cat: {} };
      const cg = process.env.DIAG_PERF_CG === '1';
      for (let i = 0; i < 3; i++) {
        const data = path.join(work, 'perf.data');
        fs.rmSync(data, { force: true });
        const marksFile = path.join(work, 'perf-marks.json');
        fs.rmSync(marksFile, { force: true });
        const r = spawnSync('perf', ['record', '-q', '-F', cg ? '999' : '1999', '-e', 'cpu-clock', '-k', 'CLOCK_MONOTONIC', ...(cg ? ['-g'] : []), '-o', data, '--', process.execPath, ...ITEMS[item].args(installed[v.build])], {
          cwd: benchDir,
          env: { ...process.env, ...ITEMS[item].env, PKG: installed[v.build], DIAG_OUT: marksFile, ...v.env },
          stdio: 'ignore',
        });
        if (r.status !== 0) continue;
        const rep = spawnSync('perf', ['report', '-i', data, '--stdio', '--no-children', '-n', '--sort', 'comm,dso,sym', '-t', '^'], { encoding: 'utf8', maxBuffer: 1 << 28 });
        acc.runs++;
        if (cg) {
          // Call graphs: samples per thread kind and scheduler category (diag-perfcat.mjs).
          const script = spawnSync('perf', ['script', '-i', data, '-F', 'comm,time,ip,sym', '--no-inline'], { encoding: 'utf8', maxBuffer: 1 << 30 });
          // The scan phase (buildStart -> buildEnd marks) of the CLI items, if the marks are there.
          const marks = fs.existsSync(marksFile) ? (readJson(marksFile).marks ?? []) : [];
          const at = (name) => marks.find((m) => m.name === name)?.s;
          const scan = at('buildStart') !== undefined && at('buildEnd') !== undefined ? [at('buildStart'), at('buildEnd')] : null;
          for (const [prefix, window] of [['', null], ...(scan ? [['scan: ', scan]] : [])]) {
            const cats = perfCategories(script.stdout ?? '', threadKindOfComm, window);
            for (const [kind, byCat] of Object.entries(cats)) {
              for (const [cat, n] of Object.entries(byCat)) {
                const key = `${prefix}${kind}\t${cat}`;
                acc.cat[key] = (acc.cat[key] ?? 0) + n;
              }
            }
          }
          if (i === 0) fs.writeFileSync(path.join(outDir, `perf-script.${item}.${v.name}.txt`), (script.stdout ?? '').slice(0, 64 << 20));
        }
        for (const line of (rep.stdout ?? '').split('\n')) {
          if (!line || line.startsWith('#')) continue;
          const f = line.split('^').map((x) => x.trim());
          if (f.length < 5) continue;
          const n = Number(f[1]);
          if (!Number.isFinite(n)) continue;
          const comm = f[2].replace(/\d+$/, '');
          const sym = `${f[3]} ${f[4]}`.replace(/\[[.k]\] /, '');
          acc.comm[comm] = (acc.comm[comm] ?? 0) + n;
          acc.sym[sym] = (acc.sym[sym] ?? 0) + n;
        }
      }
      out[item][v.name] = acc;
    }
  }
  return out;
}
result.perf = perfPass();
writeJson(path.join(outDir, 'diag.json'), result);

// 5. Report.
const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const PHASE = { buildStart: 'start', buildEnd: 'scan', renderStart: 'link', generateBundle: 'render', writeBundle: 'write', closeBundle: 'close', exit: 'exit' };
const ok = (item, v) => result.samples[item][v.name].filter((s) => s.code === 0 && s.diag);
const lines = [`## Diagnostics on ${label}`, '', `Runner: ${runnerLine(result.runner)}. Rounds: ${plan.rounds}.`, ''];
lines.push(`Variants (first = baseline): ${variants.map((v) => `${v.name} = ${v.build}${Object.keys(v.env).length ? ` + ${JSON.stringify(v.env)}` : ''}`).join(', ')}`, '');
lines.push('Changes are paired: median of the per-round ratios to the baseline, * = its 95% bootstrap interval over rounds excludes 0 (no multiple-comparison correction in this diagnostic table).', '');
lines.push('Per thread kind: run = on CPU, wait = runnable but waiting for a CPU, sleep = wall - run - wait (JS thread only), vcs / nvcs = voluntary / involuntary context switches. pool = the PR runtime workers, or main\'s first N tokio workers.', '');

function row(name, values, digits = 1, withChange = true) {
  const base = values[0];
  const cells = values.map((xs, i) => {
    if (!xs.length) return 'n/a';
    const m = median(xs);
    if (i === 0 || !withChange || !base.length) return m.toFixed(digits);
    // Paired: the samples of every variant are in round order, one per round.
    const ratios = xs.map((x, k) => x / base[k]).filter((r) => Number.isFinite(r) && r > 0);
    const c = compareRatios(ratios);
    return `${m.toFixed(digits)} (${c ? `${pct(c.change)}${c.lo > 0 || c.hi < 0 ? '*' : ''}` : pct(m / median(base) - 1)})`;
  });
  return `| ${name} | ${cells.join(' | ')} |`;
}
const header = () => [`| metric | ${variants.map((v) => v.name).join(' | ')} |`, `|---|${'---|'.repeat(variants.length)}`];
const g = (groups, kind, field) => groups?.[kind]?.[field] ?? 0;

for (const item of plan.items) {
  lines.push(`### ${item}`, '', ...header());
  const per = variants.map((v) => ok(item, v));
  lines.push(row('wall ms (process)', per.map((ss) => ss.map((s) => s.wall)), 0));
  lines.push(row('CPU ms (process)', per.map((ss) => ss.map((s) => s.user + s.sys)), 0));
  if (item.startsWith('hook')) {
    const b = Number(plan.hookBuilds);
    lines.push(row('build ms (median in process)', per.map((ss) => ss.map((s) => median(s.diag.times)))));
    lines.push(row('hook calls per build', per.map((ss) => ss.map((s) => s.diag.callsPerBuild)), 0, false));
    lines.push(row('JS run ms / build', per.map((ss) => ss.map((s) => g(s.diag.groups, 'js', 'runMs') / b))));
    lines.push(row('JS wait ms / build', per.map((ss) => ss.map((s) => g(s.diag.groups, 'js', 'waitMs') / b))));
    lines.push(row('JS sleep ms / build', per.map((ss) => ss.map((s) => (s.diag.ms - g(s.diag.groups, 'js', 'runMs') - g(s.diag.groups, 'js', 'waitMs')) / b))));
    lines.push(row('JS loop idle ms / build (ELU)', per.map((ss) => ss.map((s) => s.diag.elu.idleMs / b))));
    lines.push(row('JS vcs / build', per.map((ss) => ss.map((s) => g(s.diag.groups, 'js', 'vcs') / b)), 0));
    lines.push(row('JS nvcs / build', per.map((ss) => ss.map((s) => g(s.diag.groups, 'js', 'nvcs') / b)), 0));
    for (const kind of ['pool', 'worker-other', 'io']) {
      lines.push(row(`${kind} run ms / build`, per.map((ss) => ss.map((s) => g(s.diag.groups, kind, 'runMs') / b))));
      lines.push(row(`${kind} wait ms / build`, per.map((ss) => ss.map((s) => g(s.diag.groups, kind, 'waitMs') / b))));
      lines.push(row(`${kind} vcs / build`, per.map((ss) => ss.map((s) => g(s.diag.groups, kind, 'vcs') / b)), 0));
      lines.push(row(`${kind} nvcs / build`, per.map((ss) => ss.map((s) => g(s.diag.groups, kind, 'nvcs') / b)), 0));
    }
  } else {
    const phaseOf = (s, to) => s.diag.phases.find((p) => p.to === to);
    for (const [to, name] of Object.entries(PHASE)) {
      const has = per.some((ss) => ss.some((s) => phaseOf(s, to)));
      if (!has) continue;
      const pick = (f) => per.map((ss) => ss.map((s) => phaseOf(s, to)).filter(Boolean).map(f));
      lines.push(row(`**${name}** ms`, pick((p) => p.ms)));
      if (process.platform === 'linux') {
        lines.push(row(`${name}: JS run ms`, pick((p) => g(p.groups, 'js', 'runMs'))));
        lines.push(row(`${name}: JS wait ms`, pick((p) => g(p.groups, 'js', 'waitMs'))));
        lines.push(row(`${name}: JS sleep ms`, pick((p) => p.ms - g(p.groups, 'js', 'runMs') - g(p.groups, 'js', 'waitMs'))));
        lines.push(row(`${name}: pool run ms`, pick((p) => g(p.groups, 'pool', 'runMs'))));
        lines.push(row(`${name}: pool wait ms`, pick((p) => g(p.groups, 'pool', 'waitMs'))));
        lines.push(row(`${name}: pool vcs`, pick((p) => g(p.groups, 'pool', 'vcs')), 0));
        lines.push(row(`${name}: pool minor faults`, pick((p) => g(p.groups, 'pool', 'minflt')), 0));
        lines.push(row(`${name}: io minor faults`, pick((p) => g(p.groups, 'io', 'minflt')), 0));
        lines.push(row(`${name}: other workers run ms`, pick((p) => g(p.groups, 'worker-other', 'runMs'))));
        lines.push(row(`${name}: io run ms`, pick((p) => g(p.groups, 'io', 'runMs'))));
        lines.push(row(`${name}: io wait ms`, pick((p) => g(p.groups, 'io', 'waitMs'))));
      }
    }
  }
  lines.push('');
}

// Runtime event counters (patches/r101-rt-diag.patch builds), median per run, all threads.
for (const item of plan.items) {
  const withStats = variants.filter((v) => ok(item, v).some((s) => s.rtstats));
  if (!withStats.length) continue;
  const names = [...new Set(withStats.flatMap((v) => ok(item, v).flatMap((s) => Object.keys(s.rtstats?.all ?? {}))))];
  lines.push(`### ${item}: runtime counters per run (median; all threads / pool threads)`, '', `| counter | ${withStats.map((v) => v.name).join(' | ')} |`, `|---|${'---|'.repeat(withStats.length)}`);
  for (const name of names) {
    const cell = (v) => {
      const ss = ok(item, v).filter((s) => s.rtstats);
      return `${median(ss.map((s) => s.rtstats.all?.[name] ?? 0)).toFixed(0)} / ${median(ss.map((s) => s.rtstats.pool?.[name] ?? 0)).toFixed(0)}`;
    };
    lines.push(`| ${name} | ${withStats.map(cell).join(' | ')} |`);
  }
  lines.push('');
}

const traced = plan.items.filter((item) => variants.some((v) => ok(item, v).some((s) => s.trace)));
for (const item of traced) {
  lines.push(`### ${item}: per-call segments (napi trace), medians over runs of the per-run value, ns`, '', ...header());
  const per = variants.map((v) => ok(item, v).filter((s) => s.trace));
  lines.push(row('traced calls per run', per.map((ss) => ss.map((s) => s.trace.calls)), 0, false));
  for (const seg of Object.keys(TRACE_SEGMENTS)) {
    for (const stat of ['p50', 'p90', 'mean']) {
      const vals = per.map((ss) => ss.map((s) => s.trace.segs[seg]?.[stat]).filter((x) => x != null));
      if (vals.some((x) => x.length)) lines.push(row(`${seg} ${stat}`, vals, 0));
    }
    const sums = per.map((ss) => ss.map((s) => s.trace.segs[seg]?.sumMs).filter((x) => x != null));
    if (sums.some((x) => x.length)) lines.push(row(`${seg} sum ms/run`, sums, 1));
  }
  lines.push(row('JS busy in calls ms/run', per.map((ss) => ss.map((s) => s.trace.jsBusyMs))));
  lines.push(row('JS span ms/run', per.map((ss) => ss.map((s) => s.trace.jsSpanMs))));
  lines.push(row('JS outside calls ms/run', per.map((ss) => ss.map((s) => s.trace.jsSpanMs - s.trace.jsBusyMs))));
  lines.push(row('ready on submit thread', per.map((ss) => ss.map((s) => s.trace.readyOnSubmitThread)), 2, false));
  lines.push('');
}

if (result.wakes) {
  lines.push('### Wakes (bpftrace, mean per run, 3 runs each)', '', '| item | variant | JS wakes issued | JS futex wakes | JS futex waits | pool wakes issued | all wakes in process | JS woken by |', '|---|---|---|---|---|---|---|---|');
  for (const item of plan.items) {
    for (const v of variants) {
      const pids = new Set(result.wakes.runs.filter((r) => r.item === item && r.variant === v.name).map((r) => r.pid));
      const rows = result.wakes.rows.filter((r) => pids.has(r.pid));
      const sum = (f) => rows.filter(f).reduce((a, r) => a + r.count, 0) / Math.max(1, pids.size);
      const isPool = (c) => c.startsWith('rolldown-runtim') || c === 'rolldown-worker';
      const wokeJs = {};
      for (const r of rows.filter((r) => r.map === 'w' && r.wakee === 'node')) wokeJs[r.js ? 'js' : r.comm] = (wokeJs[r.js ? 'js' : r.comm] ?? 0) + r.count / pids.size;
      lines.push(
        `| ${item} | ${v.name} | ${sum((r) => r.map === 'w' && r.js).toFixed(0)} | ${sum((r) => r.map === 'fw' && r.js).toFixed(0)} | ${sum((r) => r.map === 'fs' && r.js).toFixed(0)} | ${sum((r) => r.map === 'w' && isPool(r.comm)).toFixed(0)} | ${sum((r) => r.map === 'w').toFixed(0)} | ${Object.entries(wokeJs).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, c]) => `${k} ${c.toFixed(0)}`).join(', ')} |`,
      );
    }
  }
  lines.push('', '"JS woken by" counts wakes of threads named node (the JS thread and unnamed threads).', '');
}

if (result.perf) {
  for (const [item, byVariant] of Object.entries(result.perf)) {
    const base = variants[0].name;
    const per = (acc, key, field) => (acc && acc.runs ? (acc[field][key] ?? 0) / acc.runs : 0);
    const hz = process.env.DIAG_PERF_CG === '1' ? 999 : 1999;
    lines.push(`### perf ${item}: cpu-clock samples per run (${hz} Hz, so 1 sample ~ ${(1000 / hz).toFixed(1)} ms)`, '');
    const cats = [...new Set(Object.values(byVariant).flatMap((acc) => Object.keys(acc.cat ?? {})))].sort();
    if (cats.length) {
      lines.push('Samples per thread kind and scheduler category (call graphs, see harness/diag-perfcat.mjs):', '');
      lines.push(`| thread kind | category | ${variants.map((v) => v.name).join(' | ')} |`, `|---|---|${'---|'.repeat(variants.length)}`);
      for (const c of cats) {
        const [kind, cat] = c.split('\t');
        lines.push(`| ${kind} | ${cat} | ${variants.map((v) => per(byVariant[v.name], c, 'cat').toFixed(0)).join(' | ')} |`);
      }
      lines.push('');
    }
    const comms = [...new Set(Object.values(byVariant).flatMap((acc) => Object.keys(acc.comm)))].sort();
    lines.push(`| thread | ${variants.map((v) => v.name).join(' | ')} |`, `|---|${'---|'.repeat(variants.length)}`);
    for (const c of comms) lines.push(`| ${c} | ${variants.map((v) => per(byVariant[v.name], c, 'comm').toFixed(0)).join(' | ')} |`);
    for (const v of variants.slice(1)) {
      const syms = new Set([...Object.keys(byVariant[base]?.sym ?? {}), ...Object.keys(byVariant[v.name]?.sym ?? {})]);
      const diffs = [...syms].map((k) => [k, per(byVariant[v.name], k, 'sym') - per(byVariant[base], k, 'sym'), per(byVariant[base], k, 'sym')]);
      diffs.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
      lines.push('', `Largest symbol changes, ${v.name} minus ${base} (samples per run; base value in brackets):`, '');
      for (const [k, d, b] of diffs.slice(0, 40)) lines.push(`- ${d >= 0 ? '+' : ''}${d.toFixed(1)} (${b.toFixed(1)}) \`${k.slice(0, 160)}\``);
    }
    lines.push('');
  }
}
fs.writeFileSync(path.join(outDir, 'diag.md'), `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
