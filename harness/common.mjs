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

// The node arguments of one case, run in the benchmarks checkout with BENCH and PKG set.
export function caseCommand(name, pkgDir, hookUrl) {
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
