// Per-thread counters of this process, read from /proc (Linux only; elsewhere null).
// For each thread: run_ns (on CPU), wait_ns (runnable but waiting for a CPU), slices,
// voluntary switches (it slept) and involuntary switches (it was preempted).
import fs from 'node:fs';

export function threadStats() {
  if (process.platform !== 'linux') return null;
  const out = [];
  for (const tid of fs.readdirSync('/proc/self/task')) {
    const base = `/proc/self/task/${tid}`;
    try {
      const comm = fs.readFileSync(`${base}/comm`, 'utf8').trim();
      const [run, wait, slices] = fs.readFileSync(`${base}/schedstat`, 'utf8').trim().split(/\s+/).map(Number);
      const status = fs.readFileSync(`${base}/status`, 'utf8');
      const vcs = Number(status.match(/^voluntary_ctxt_switches:\s+(\d+)/m)?.[1] ?? 0);
      const nvcs = Number(status.match(/^nonvoluntary_ctxt_switches:\s+(\d+)/m)?.[1] ?? 0);
      // Minor page faults (field 10 of stat, counted after the comm field, which may hold spaces).
      const stat = fs.readFileSync(`${base}/stat`, 'utf8');
      const minflt = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[7] ?? 0);
      out.push({ tid: Number(tid), comm, run, wait, slices, vcs, nvcs, minflt });
    } catch {
      // The thread exited while we read it.
    }
  }
  return out;
}

// Thread kind. On main, tokio workers and the threads they start without a name (the global
// Rayon pool, tokio blocking threads) all show as "rolldown-worker"; the first `pool` of them
// by tid are the tokio workers, which are started first.
export function classify(threads, pid = process.pid, pool = 0) {
  const early = new Set(
    threads
      .filter((t) => t.comm === 'rolldown-worker')
      .map((t) => t.tid)
      .sort((a, b) => a - b)
      .slice(0, pool),
  );
  const kind = (t) => {
    if (t.tid === pid) return 'js';
    const c = t.comm;
    if (c.startsWith('rolldown-runtim')) return 'pool';
    if (c === 'rolldown-worker') return early.has(t.tid) ? 'pool' : 'worker-other';
    if (c.startsWith('rolldown-io')) return 'io';
    if (c.startsWith('libuv-worker')) return 'uv';
    if (c.startsWith('V8') || c.startsWith('v8')) return 'v8';
    return `other:${c.replace(/\d+$/, '')}`;
  };
  return new Map(threads.map((t) => [t.tid, kind(t)]));
}

const FIELDS = ['run', 'wait', 'slices', 'vcs', 'nvcs', 'minflt'];

// Sum of (after - before) per kind. A thread missing in `before` started in between.
export function groupDelta(before, after, kinds) {
  const prev = new Map((before ?? []).map((t) => [t.tid, t]));
  const groups = {};
  for (const t of after ?? []) {
    const k = kinds.get(t.tid) ?? 'unknown';
    const g = (groups[k] ??= { threads: 0, run: 0, wait: 0, slices: 0, vcs: 0, nvcs: 0, minflt: 0 });
    const p = prev.get(t.tid);
    g.threads++;
    for (const f of FIELDS) g[f] += (t[f] ?? 0) - (p ? (p[f] ?? 0) : 0);
  }
  for (const g of Object.values(groups)) {
    g.runMs = g.run / 1e6;
    g.waitMs = g.wait / 1e6;
    delete g.run;
    delete g.wait;
  }
  return groups;
}
