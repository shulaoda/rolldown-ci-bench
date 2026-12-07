// hookbench.mjs <sync|async> <modules> <builds>: a build that is mostly Rust <-> JS round trips (from the
// r100 diag hook benchmark). Every module is virtual and tiny; resolveId, load and transform all run in JS
// and do almost nothing. One warm-up build, then <builds> builds in this process; the bench times the
// whole process like any other case.
const [mode = 'sync', nArg = '10000', bArg = '5'] = process.argv.slice(2);
const N = Number(nArg);
const builds = Number(bArg);
const { rolldown } = await import('rolldown');

// Module i imports 2i+1 and 2i+2 (a binary tree): N modules, N-1 edges.
function source(i) {
  const kids = [2 * i + 1, 2 * i + 2].filter((k) => k < N);
  return `${kids.map((k) => `import v${k} from 'm${k}';`).join('\n')}\nexport default ${i}${kids.map((k) => ` + v${k}`).join('')};\n`;
}
const resolve = (id) => (id.startsWith('m') ? `\0${id}` : null);
const load = (id) => (id.startsWith('\0m') ? source(Number(id.slice(2))) : null);
const transform = (code) => ({ code, map: null });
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
const times = [];
for (let i = 0; i < builds; i++) times.push(await once());
console.log(`hook-${mode} n=${N}: ${times.map((t) => t.toFixed(1)).join(' ')} ms`);
