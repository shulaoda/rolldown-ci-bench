// Cases that only this branch knows (kept out of common.mjs, whose hash is part of the build cache key).
// hook-sync / hook-async: harness/hookbench.mjs, 10000 virtual modules, 1 warm-up + 5 builds per process.
// mix:<bench> (r107): the rolldown CLI case of <bench> plus one cheap JS transform hook per module
// (harness/mix.config.mjs), with every file read delayed by 500 us (ROLLDOWN_TEST_READ_DELAY_US, a bench
// hook in the -dl builds). So fast JS hook answers and slow reads mix in one build.
import path from 'node:path';

const MIX_BENCHES = ['barrel', 'react-1000', 'react-3000', 'react-5000', 'react-10000', 'react-dashboard', 'rome', 'three'];

export const EXTRA_CASES = ['hook-sync', 'hook-async', ...MIX_BENCHES.map((b) => `mix:${b}`)];

export function extraCaseCommand(name, hookUrl, pkgDir) {
  if (!EXTRA_CASES.includes(name)) return null;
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
