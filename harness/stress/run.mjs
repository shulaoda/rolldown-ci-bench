// run.mjs <packages/rolldown> <seconds per part>: process exits, worker kills and concurrent builds at random times.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
const [dir, seconds] = process.argv.slice(2);
const pkg = pathToFileURL(path.resolve(dir, 'dist/index.mjs')).href;
const input = fs.mkdtempSync(path.join(os.tmpdir(), 'stress-'));
const COUNT = 600;
for (let i = 0; i < COUNT; i++) {
  const body = Array.from({ length: 25 }, (_, j) => `function f${j}(a, b) { const o = { a, b, k: [a, b, ${i * j}] }; return a > b ? o.k.map((x) => x + ${j}) : { ...o, t: \`v\${a}-${i}\` }; }`).join('\n');
  fs.writeFileSync(path.join(input, `m${i}.js`), `${body}\nexport const v${i} = [${Array.from({ length: 25 }, (_, j) => `f${j}`).join(', ')}];\n`);
}
const entry = path.join(input, 'entry.js');
fs.writeFileSync(entry, Array.from({ length: COUNT }, (_, i) => `export * from './m${i}.js';`).join('\n'));
const { rolldown } = await import(pkg);
let t = performance.now();
const bundle = await rolldown({ input: entry, logLevel: 'silent' });
await bundle.generate();
await bundle.close();
t = performance.now() - t;
let failed = false;
const lanes = (n, fn) => { const end = Date.now() + seconds * 1000; return Promise.all(Array.from({ length: n }, async () => { while (Date.now() < end) await fn(end); })); };

const exits = {};
await lanes(3, () => new Promise((ok) => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'build.mjs'), pkg, entry, String(Math.random() * t * 3)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '', hung = false;
  child.stderr.on('data', (x) => (err += x));
  const timer = setTimeout(() => { hung = true; child.kill('SIGKILL'); }, 60000);
  child.on('close', (code, signal) => { clearTimeout(timer); const k = hung ? 'hang' : signal ?? `code ${code}`; exits[k] = (exits[k] ?? 0) + 1; if (k !== 'code 0') { failed = true; console.log(k, err.slice(0, 500)); } ok(); });
}));
console.log(`one build ${t.toFixed(0)} ms; process.exit during builds: ${JSON.stringify(exits)}`);

for (const kill of [true, false]) {
  let builds = 0, killed = 0, errors = 0;
  const outputs = new Set();
  await lanes(3, () => new Promise((ok) => {
    const worker = new Worker(path.join(import.meta.dirname, 'worker.mjs'), { workerData: { pkg, entry } });
    let timer;
    if (kill) worker.once('online', () => { timer = setTimeout(() => { killed++; worker.terminate(); }, Math.random() * t * 3); });
    worker.on('message', (hash) => { builds++; outputs.add(hash); });
    worker.on('error', (e) => { errors++; console.log(String(e).slice(0, 300)); });
    worker.on('exit', () => { clearTimeout(timer); ok(); });
  }));
  if (errors || outputs.size > 1) failed = true;
  console.log(`${kill ? 'terminated workers' : 'concurrent workers'}: builds ${builds}, killed ${killed}, errors ${errors}, different outputs ${outputs.size}`);
}
process.exitCode = failed ? 1 : 0;
