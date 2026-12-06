// Builds one rolldown version the way it ships: the release binding (the release profile as is,
// fat LTO) and the JS glue, packed with `pnpm pack`. The workflow has checked out the commit
// (and applied the patch) in src/. Writes out/rolldown.tgz, out/binding.node and out/meta.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CARGO_ARTIFACT, bindingFileName, readJson, run, writeJson } from './common.mjs';

const build = JSON.parse(process.env.BUILD);
const src = path.resolve('src');
const out = path.resolve('out');
const pkg = path.join(src, 'packages', 'rolldown');
fs.mkdirSync(out, { recursive: true });

const head = run('git', ['-C', src, 'rev-parse', 'HEAD'], { capture: true });
if (head !== build.sha) throw new Error(`src is at ${head}, expected ${build.sha}`);

const packageManager = readJson(path.join(src, 'package.json')).packageManager ?? '';
const pnpmVersion = packageManager.match(/^pnpm@([^+]+)/)?.[1];
if (!pnpmVersion) throw new Error(`no pnpm version in packageManager (${packageManager})`);
run('npm', ['install', '-g', '--no-audit', '--no-fund', `pnpm@${pnpmVersion}`]);

const jsEnv = { CI: 'true', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
run('pnpm', ['install', '--frozen-lockfile'], { cwd: src, env: jsEnv });

// The toolchain of rust-toolchain.toml. Newer rustup does not install it on first use.
const toolchain = fs.readFileSync(path.join(src, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/m)?.[1];
if (toolchain) run('rustup', ['toolchain', 'install', toolchain, '--profile', 'minimal', '--no-self-update']);

// The official release builds set TARGET_CC=clang (for mimalloc).
const cargoEnv = run('clang', ['--version'], { capture: true, allowFail: true }) === null ? {} : { TARGET_CC: 'clang' };
// Extra cargo settings of this build, e.g. CARGO_PROFILE_RELEASE_STRIP=none for a profile with symbols.
Object.assign(cargoEnv, build.env ?? {});
// Crates from another source (see plan.mjs): fetched next to src/, patched, and given to cargo as
// [patch.crates-io] paths, which take precedence over the [patch] table of Cargo.toml.
const cargoConfig = [];
for (const [i, dep] of (build.deps ?? []).entries()) {
  const dir = path.resolve(`dep${i}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (dep.crate) {
    run('bash', ['-c', `curl -sSfL "https://static.crates.io/crates/${dep.crate}/${dep.crate}-${dep.version}.crate" | tar xz -C "${dir}" --strip-components=1`]);
    // Its own repository, so `git apply` takes the patch paths from here, not from this repo.
    run('git', ['init', '-q', dir]);
  } else {
    run('git', ['init', '-q', dir]);
    run('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/${dep.repo}.git`]);
    run('git', ['-C', dir, 'fetch', '-q', '--depth', '1', 'origin', dep.sha]);
    run('git', ['-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD']);
  }
  for (const p of dep.patches ?? []) {
    run('git', ['apply', '--whitespace=nowarn', ...(p.dir ? [`--directory=${p.dir}`] : []), path.resolve(p.file)], { cwd: dir });
  }
  for (const [crate, sub] of Object.entries(dep.crates ?? { [dep.crate]: '.' })) {
    cargoConfig.push('--config', `patch.crates-io.${crate}.path=${JSON.stringify(path.join(dir, sub).split(path.sep).join('/'))}`);
  }
}
const started = Date.now();
run('cargo', [...cargoConfig, 'build', '-p', 'rolldown_binding', '--release'], { cwd: src, env: cargoEnv });
const cargoSeconds = Math.round((Date.now() - started) / 1000);

const binding = path.join(out, 'binding.node');
fs.copyFileSync(path.join(src, 'target', 'release', CARGO_ARTIFACT[process.platform]), binding);
// rolldown bundles its own JS, so the JS build needs the new binding in src/, like `just build-rolldown`.
fs.copyFileSync(binding, path.join(pkg, 'src', bindingFileName()));
fs.rmSync(path.join(pkg, 'dist'), { recursive: true, force: true });
run('pnpm', ['run', 'build-node'], { cwd: pkg, env: jsEnv });

const packDir = path.join(out, 'pack');
fs.mkdirSync(packDir);
run('pnpm', ['pack', '--pack-destination', packDir], { cwd: pkg });
const tarball = fs.readdirSync(packDir).find((file) => file.endsWith('.tgz'));
fs.renameSync(path.join(packDir, tarball), path.join(out, 'rolldown.tgz'));
fs.rmSync(packDir, { recursive: true });

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const meta = {
  ...build,
  version: readJson(path.join(pkg, 'package.json')).version,
  rustc: run('rustc', ['-V'], { cwd: src, capture: true }),
  cc: cargoEnv.TARGET_CC ?? 'default',
  ccVersion: run(cargoEnv.TARGET_CC ?? 'cc', ['--version'], { capture: true, allowFail: true })?.split('\n')[0] ?? null,
  image: process.env.ImageOS ? `${process.env.ImageOS} ${process.env.ImageVersion ?? ''}`.trim() : null,
  node: process.version,
  pnpm: pnpmVersion,
  platform: `${process.platform}-${process.arch}`,
  runner: process.env.RUNNER_LABEL ?? null,
  cargoSeconds,
  bindingBytes: fs.statSync(binding).size,
  bindingSha256: sha256(binding),
  tarballSha256: sha256(path.join(out, 'rolldown.tgz')),
  builtAt: new Date().toISOString(),
};
writeJson(path.join(out, 'meta.json'), meta);
console.log(JSON.stringify(meta, null, 2));
