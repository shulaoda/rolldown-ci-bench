// Loaded with `node --import` in diagnostic runs. `globalThis.__rdDiag.mark(name)` records the
// time and the per-thread counters; at exit the phases between marks go to DIAG_OUT as JSON.
import fs from 'node:fs';
import os from 'node:os';

import { classify, groupDelta, threadStats } from './diag-stats.mjs';

const out = process.env.DIAG_OUT;
if (out) {
  const marks = [];
  const mark = (name) => marks.push({ name, t: process.hrtime.bigint(), threads: threadStats() });
  mark('start');
  globalThis.__rdDiag = { mark };
  process.on('exit', () => {
    mark('exit');
    const pool = Number(process.env.ROLLDOWN_WORKER_THREADS) || os.availableParallelism();
    const last = marks[marks.length - 1].threads;
    const kinds = last ? classify(last, process.pid, pool) : new Map();
    const phases = [];
    for (let i = 1; i < marks.length; i++) {
      phases.push({
        from: marks[i - 1].name,
        to: marks[i].name,
        ms: Number(marks[i].t - marks[i - 1].t) / 1e6,
        groups: last ? groupDelta(marks[i - 1].threads, marks[i].threads, kinds) : null,
      });
    }
    const total = {
      ms: Number(marks[marks.length - 1].t - marks[0].t) / 1e6,
      groups: last ? groupDelta(marks[0].threads, last, kinds) : null,
    };
    const threads = last ? last.map((t) => ({ ...t, kind: kinds.get(t.tid) })) : null;
    // Absolute CLOCK_MONOTONIC seconds of each mark, to cut perf samples (perf record -k CLOCK_MONOTONIC).
    const at = marks.map((m) => ({ name: m.name, s: Number(m.t) / 1e9 }));
    fs.writeFileSync(out, JSON.stringify({ phases, total, threads, marks: at }));
  });
}
