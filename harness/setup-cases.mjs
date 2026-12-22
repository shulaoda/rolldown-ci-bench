// Checks out the benchmark fixtures at the pinned commit, applies benchmarks.patch and installs
// their locked dependencies (Vite and the libraries the fixtures import).
import fs from 'node:fs';
import path from 'node:path';

import { BENCHMARKS, PROJECTS, isThreeMulti, projectOf, readJson, run } from './common.mjs';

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
// react-dashboard does not commit its sources; its generator writes them (deterministic).
run(process.execPath, [path.join('benches', 'react-dashboard', 'generate.mjs')], { cwd: dir });
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'benches', 'react-dashboard', 'src', 'generated', 'manifest.json'), 'utf8'));
if (manifest.runtimeModules !== 24122) console.log(`::warning::react-dashboard has ${manifest.runtimeModules} generated modules, the local suite has 24122`);
console.log(`fixtures ready in ${dir}`);

// Projects and three.js copies, only when a case of this run needs them.
const cases = process.env.CASES ? JSON.parse(process.env.CASES) : [];
function checkout(target, repo, commit) {
  fs.mkdirSync(target, { recursive: true });
  run('git', ['init', '-q'], { cwd: target });
  run('git', ['fetch', '-q', '--depth', '1', repo, commit], { cwd: target });
  run('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: target });
}
for (const name of new Set(cases.map(projectOf).filter(Boolean))) {
  const p = PROJECTS[name];
  const target = path.resolve('work', 'projects', name);
  checkout(target, p.repo, p.commit);
  if (p.edit) {
    const [file, from, to] = p.edit;
    const text = fs.readFileSync(path.join(target, file), 'utf8');
    if (!text.includes(from)) throw new Error(`${name}/${file} has no ${JSON.stringify(from)}`);
    fs.writeFileSync(path.join(target, file), text.replace(from, to));
  }
  const pnpm = (readJson(path.join(target, 'package.json')).packageManager ?? '').match(/^pnpm@([^+]+)/)?.[1];
  if (p.install[0] === 'pnpm') run('npm', ['install', '-g', '--no-audit', '--no-fund', `pnpm@${pnpm ?? 'latest'}`]);
  for (const [cmd, ...args] of [p.install, ...p.after]) run(cmd, args, { cwd: target, env: { CI: 'true' } });
}
if (cases.some(isThreeMulti)) {
  const clone = path.resolve('work', 'three-r108');
  checkout(clone, 'https://github.com/mrdoob/three.js.git', 'refs/tags/r108');
  const target = path.resolve('work', 'three-multi');
  for (let i = 1; i <= 80; i++) fs.cpSync(path.join(clone, 'src'), path.join(target, `copy${i}`), { recursive: true });
}
