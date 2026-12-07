// Cases that only this branch knows (kept out of common.mjs, whose hash is part of the build cache key).
// hook-sync / hook-async: harness/hookbench.mjs, 10000 virtual modules, 1 warm-up + 5 builds per process.
import path from 'node:path';

export const EXTRA_CASES = ['hook-sync', 'hook-async'];

export function extraCaseCommand(name, hookUrl) {
  if (!EXTRA_CASES.includes(name)) return null;
  return {
    bench: 'hook',
    outDir: path.join('dist', 'no-output', name),
    args: ['--import', hookUrl, path.resolve('harness', 'hookbench.mjs'), name.slice('hook-'.length), '10000', '5'],
  };
}
