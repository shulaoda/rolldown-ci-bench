// Cases that only this branch knows (kept out of common.mjs, whose hash is part of the build cache key).
// hook-sync / hook-async: harness/hookbench.mjs, 10000 virtual modules, 1 warm-up + 5 builds per process.
// mix:<bench> (r107): the rolldown CLI case of <bench> plus one cheap JS transform hook per module
// (harness/mix.config.mjs), with every file read delayed by 500 us (ROLLDOWN_TEST_READ_DELAY_US, a bench
// hook in the -dl builds). So fast JS hook answers and slow reads mix in one build.
import fs from 'node:fs';
import path from 'node:path';

const MIX_BENCHES = ['barrel', 'react-1000', 'react-3000', 'react-5000', 'react-10000', 'react-dashboard', 'rome', 'three'];

// many / many-inline / many-map (r112chk): rolldown CLI, one entry with one dynamic import per .js file of
// benches/three/src/copy1..copy10 (3701 imports, about 3700 chunks); no sourcemap / inline / file sourcemaps.
const MANY_CASES = ['many', 'many-inline', 'many-map'];

export const EXTRA_CASES = ['hook-sync', 'hook-async', ...MIX_BENCHES.map((b) => `mix:${b}`), ...MANY_CASES];

function ensureManyEntry() {
  const benchDir = path.resolve('work', 'benchmarks');
  const entry = path.join(benchDir, 'many', 'entry.js');
  if (fs.existsSync(entry)) return;
  const src = path.join(benchDir, 'benches', 'three', 'src');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(path.relative(path.dirname(entry), p).split(path.sep).join('/'));
    }
  };
  for (const d of fs.readdirSync(src).filter((d) => d.startsWith('copy')).sort()) walk(path.join(src, d));
  files.sort();
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `export const loaders = [\n${files.map((f) => `  () => import('${f}'),`).join('\n')}\n];\n`);
  console.log(`many: entry with ${files.length} dynamic imports`);
}

export function extraCaseCommand(name, hookUrl, pkgDir) {
  if (!EXTRA_CASES.includes(name)) return null;
  if (MANY_CASES.includes(name)) {
    ensureManyEntry();
    return {
      bench: name,
      outDir: path.join('dist', 'many', name),
      args: ['--import', hookUrl, path.join(pkgDir, 'bin', 'cli.mjs'), '-c', path.resolve('harness', 'many.config.mjs')],
    };
  }
  if (name.startsWith('mix:')) {
    const bench = name.slice('mix:'.length);
    return {
      bench,
      outDir: path.join('dist', bench, 'rolldown'),
      args: ['--import', hookUrl, path.join(pkgDir, 'bin', 'cli.mjs'), '-c', path.resolve('harness', 'mix.config.mjs')],
      env: { ROLLDOWN_TEST_READ_DELAY_US: '500' },
    };
  }
  return {
    bench: 'hook',
    outDir: path.join('dist', 'no-output', name),
    args: ['--import', hookUrl, path.resolve('harness', 'hookbench.mjs'), name.slice('hook-'.length), '10000', '5'],
  };
}
