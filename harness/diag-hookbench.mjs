// diag-hookbench.mjs <sync|async> <modules> <builds>: a build that is mostly Rust <-> JS round trips.
// Every module is virtual and tiny; resolveId, load and transform all run in JS and do almost nothing.
// One warm-up build, then <builds> measured builds in this process. Writes DIAG_OUT (JSON): the
// build times and the per-thread counters over the measured builds.
import fs from 'node:fs';
import os from 'node:os';

import { classify, groupDelta, threadStats } from './diag-stats.mjs';

const [mode = 'sync', nArg = '10000', bArg = '5'] = process.argv.slice(2);
const N = Number(nArg);
const builds = Number(bArg);
const { rolldown } = await import('rolldown');

// Module i imports 2i+1 and 2i+2 (a binary tree): N modules, N-1 edges.
function source(i) {
  const kids = [2 * i + 1, 2 * i + 2].filter((k) => k < N);
  return `${kids.map((k) => `import v${k} from 'm${k}';`).join('\n')}\nexport default ${i}${kids.map((k) => ` + v${k}`).join('')};\n`;
}
let calls = 0;
const resolve = (id) => (calls++, id.startsWith('m') ? `\0${id}` : null);
const load = (id) => (calls++, id.startsWith('\0m') ? source(Number(id.slice(2))) : null);
const transform = (code) => (calls++, { code, map: null });
const plugin =
  mode === 'async'
    ? { name: 'hooks', resolveId: async (id) => resolve(id), load: async (id) => load(id), transform: async (code) => transform(code) }
    : { name: 'hooks', resolveId: resolve, load, transform };

async function once() {
  const t = performance.now();
  const bundle = await rolldown({ input: 'm0', plugins: [plugin], logLevel: 'silent' });
  const out = await bundle.generate({ format: 'esm' });
  await bundle.close();
  if (!out.output[0].code.includes('export')) throw new Error('bad output');
  return performance.now() - t;
}

await once();
calls = 0;
const before = threadStats();
const elu0 = performance.eventLoopUtilization();
const t0 = process.hrtime.bigint();
const times = [];
for (let i = 0; i < builds; i++) times.push(await once());
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
const elu = performance.eventLoopUtilization(elu0);
const after = threadStats();
const pool = Number(process.env.ROLLDOWN_WORKER_THREADS) || os.availableParallelism();
const kinds = after ? classify(after, process.pid, pool) : new Map();
const result = {
  mode,
  modules: N,
  builds,
  callsPerBuild: calls / builds,
  times,
  ms,
  // Event loop: idle = time the JS thread waited in the poll phase for anything to do.
  elu: { idleMs: elu.idle, activeMs: elu.active, utilization: elu.utilization },
  groups: after ? groupDelta(before, after, kinds) : null,
};
if (process.env.DIAG_OUT) fs.writeFileSync(process.env.DIAG_OUT, JSON.stringify(result));
console.log(`${mode} n=${N}: ${times.map((t) => t.toFixed(1)).join(' ')} ms`);
process.exit(0);
