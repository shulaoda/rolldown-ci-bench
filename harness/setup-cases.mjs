// Checks out the benchmark fixtures at the pinned commit, applies benchmarks.patch and installs
// their locked dependencies (Vite and the libraries the fixtures import).
import fs from 'node:fs';
import path from 'node:path';

import { BENCHMARKS, run } from './common.mjs';

const dir = path.resolve('work', 'benchmarks');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
run('git', ['init', '-q'], { cwd: dir });
run('git', ['remote', 'add', 'origin', BENCHMARKS.repo], { cwd: dir });
run('git', ['fetch', '-q', '--depth', '1', 'origin', BENCHMARKS.commit], { cwd: dir });
run('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: dir });
run('git', ['apply', path.resolve(BENCHMARKS.patch)], { cwd: dir });
// No install scripts: nothing the cases run needs them.
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
console.log(`fixtures ready in ${dir}`);
