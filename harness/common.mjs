import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const isWin = process.platform === 'win32';

// The 15 cases of the local suite: 8 rolldown CLI builds and 7 Vite builds of the fixtures in
// IWANABETHATGUY-reproduction/benchmarks, with `experimental.lazyBarrel` on (benchmarks.patch).
export const BENCHMARKS = {
  repo: 'https://github.com/IWANABETHATGUY-reproduction/benchmarks.git',
  commit: '344333acf8a7a82161a17a7c30494538a860804b',
  patch: 'harness/benchmarks.patch',
};

export const ALL_CASES = [
  'barrel',
  'react-1000',
  'react-3000',
  'react-5000',
  'react-10000',
  'react-dashboard',
  'rome',
  'three',
  'vite:barrel',
  'vite:react-1000',
  'vite:react-3000',
  'vite:react-5000',
  'vite:react-10000',
  'vite:react-dashboard',
  'vite:three',
];

// Real and generated projects that are not part of "all". Each one is a Vite build, set up on first
// use by setup-cases.mjs. `<project>:<n>` runs n builds back to back in one process.
export const PROJECTS = {
  // The input of rolldown#11808: 18,000 generated React modules with long source map chains.
  scb: { repo: 'https://github.com/magurotuna/sourcemap-chain-bench.git', commit: 'd68309ffdc7e73f1bdfdee0d97011ea7c5a8e764', cwd: '.', heap: 8192, install: ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], after: [['npm', 'run', 'generate']] },
  // Docmost, the client app only.
  docmost: { repo: 'https://github.com/docmost/docmost.git', commit: 'b0185ffecb9af59892fe617c32def3530f1a9d8b', cwd: 'apps/client', install: ['pnpm', 'install', '--filter', 'client...', '--ignore-scripts', '--frozen-lockfile'], after: [] },
  // LobeHub, its SPA (about 29,000 modules). It pins an old Vite, so use a current one.
  lobehub: { repo: 'https://github.com/lobehub/lobehub.git', commit: '1ce7bdcefb2816508d8ef085ee6b37dc8472fe4a', cwd: '.', outDir: 'dist/desktop', heap: 8192, edit: ['pnpm-workspace.yaml', '\noverrides:\n', '\noverrides:\n  vite: 8.4.5\n'], install: ['pnpm', 'install', '--no-frozen-lockfile'], after: [] },
};
const PROJECT_CASE = /^(scb|docmost|lobehub)(?::(\d+))?$/;
// `three:<copies>x<builds>`: back-to-back builds of N copies of three.js r108 in one process.
const THREE_CASE = /^three:(\d+)x(\d+)$/;
export const isKnownCase = (name) => ALL_CASES.includes(name) || PROJECT_CASE.test(name) || THREE_CASE.test(name);
export const projectOf = (name) => name.match(PROJECT_CASE)?.[1] ?? null;
export const isThreeMulti = (name) => THREE_CASE.test(name);

// The node arguments of one case, run in the benchmarks checkout with BENCH and PKG set.
export function caseCommand(name, pkgDir, hookUrl) {
  const three = name.match(THREE_CASE);
  if (three) return { bench: 'three', outDir: 'none', cwd: '../three-multi', args: ['--import', hookUrl, path.resolve('harness', 'three-multi.mjs'), three[1], three[2]] };
  const project = name.match(PROJECT_CASE);
  if (project) {
    const p = PROJECTS[project[1]];
    const heap = p.heap ? [`--max-old-space-size=${p.heap}`] : [];
    const vite = project[2] ? [path.resolve('harness', 'vite-multi.mjs'), project[2]] : ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'];
    return { bench: project[1], outDir: p.outDir ?? 'dist', cwd: path.join('..', 'projects', project[1], p.cwd), args: [...heap, '--import', hookUrl, ...vite] };
  }
  const bench = name.replace(/^vite:/, '');
  if (name.startsWith('vite:')) {
    return {
      bench,
      outDir: path.join('dist', bench, 'vite'),
      args: ['--import', hookUrl, 'node_modules/vite/bin/vite.js', 'build', '--config', 'vite.config.mjs', '--logLevel', 'warn'],
    };
  }
  const config = bench === 'react-dashboard' ? 'rolldown-dashboard.config.mjs' : 'rolldown.config.mjs';
  return {
    bench,
    outDir: path.join('dist', bench, 'rolldown'),
    args: ['--import', hookUrl, path.join(pkgDir, 'bin', 'cli.mjs'), '-c', config],
  };
}

// What `cargo build -p rolldown_binding` writes, and the name the rolldown loader looks for.
export const CARGO_ARTIFACT = { darwin: 'librolldown_binding.dylib', linux: 'librolldown_binding.so', win32: 'rolldown_binding.dll' };

export function bindingFileName() {
  const { platform, arch } = process;
  if (platform === 'darwin') return `rolldown-binding.darwin-${arch}.node`;
  if (platform === 'win32') return `rolldown-binding.win32-${arch}-msvc.node`;
  const musl = !process.report.getReport().header.glibcVersionRuntime;
  return `rolldown-binding.linux-${arch}-${musl ? 'musl' : 'gnu'}.node`;
}

const quote = (arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg);

// Runs a command and throws when it fails. npm and pnpm are .cmd files on Windows and need a shell.
export function run(cmd, args, { cwd, env, capture = false, allowFail = false } = {}) {
  const shell = isWin && ['npm', 'npx', 'pnpm'].includes(cmd);
  if (!capture) console.log(`$ ${cmd} ${args.join(' ')}${cwd ? `  (in ${path.basename(cwd)})` : ''}`);
  const result = spawnSync(shell ? [cmd, ...args].map(quote).join(' ') : cmd, shell ? [] : args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (result.error || result.status !== 0) {
    if (allowFail) return null;
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.error ?? `exit ${result.status}`}\n${(result.stderr ?? '').slice(-3000)}`);
  }
  return capture ? result.stdout.trim() : '';
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

// Appends `name=value` to the step outputs (or prints it outside Actions).
export function setOutput(name, value) {
  const line = `${name}=${value}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}
