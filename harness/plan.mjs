// Checks the workflow inputs, turns every build into a full commit sha and a cache key,
// and passes the plan to the other jobs as step outputs.
import crypto from 'node:crypto';
import fs from 'node:fs';

import { ALL_CASES, setOutput, writeJson } from './common.mjs';

const NAME = /^[A-Za-z0-9][A-Za-z0-9.-]*$/; // no `_`: artifact names use `__` as a separator
const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

function parseList(name, text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail(`input ${name} is not JSON: ${error.message}`);
  }
  if (!Array.isArray(value) || value.length === 0) fail(`input ${name} must be a non-empty JSON list`);
  return value;
}

async function github(url) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'rolldown-ci-bench' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/${url}`, { headers });
  if (!response.ok) fail(`GET ${url}: ${response.status} ${await response.text()}`);
  return response.json();
}

// What decides the build output besides the commit and patch: the build script and the build job.
const workflow = fs.readFileSync('.github/workflows/ab.yml', 'utf8');
const recipe = crypto
  .createHash('sha256')
  .update(fs.readFileSync('harness/build.mjs'))
  .update(fs.readFileSync('harness/common.mjs'))
  .update(workflow.slice(workflow.indexOf('\n  build:'), workflow.indexOf('\n  bench:')))
  .digest('hex')
  .slice(0, 16);

const builds = [];
for (const raw of parseList('builds', process.env.INPUT_BUILDS)) {
  const build = { name: raw.name, repo: raw.repo ?? 'rolldown/rolldown', sha: raw.sha ?? null, pr: raw.pr ?? null, patch: raw.patch ?? null, deps: raw.deps ?? [], env: raw.env ?? {} };
  if (typeof build.env !== 'object' || Object.entries(build.env).some(([k, v]) => !/^CARGO_[A-Z0-9_]+$/.test(k) || typeof v !== 'string')) fail(`build ${build.name}: env takes CARGO_* string values only`);
  if (!NAME.test(build.name ?? '')) fail(`build name ${JSON.stringify(build.name)} must match ${NAME}`);
  if (builds.some((b) => b.name === build.name)) fail(`build name ${build.name} is used twice`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(build.repo)) fail(`build ${build.name}: bad repo ${build.repo}`);
  if (build.pr !== null && !Number.isInteger(build.pr)) fail(`build ${build.name}: pr must be a number`);
  if (!build.sha && build.pr === null) fail(`build ${build.name} needs sha or pr`);
  if (build.patch !== null) {
    if (!/^patches\/[\w./-]+$/.test(build.patch) || build.patch.includes('..')) fail(`build ${build.name}: patch must be a path under patches/`);
    if (!fs.existsSync(build.patch)) fail(`build ${build.name}: ${build.patch} does not exist in this repo`);
  }
  // Crates built from another source than the lockfile's: a crates.io version or a public git
  // commit, each with optional patch files, passed to cargo as [patch.crates-io] paths.
  const patchFile = (file) => /^patches\/[\w./-]+$/.test(file ?? '') && !file.includes('..') && fs.existsSync(file);
  if (!Array.isArray(build.deps)) fail(`build ${build.name}: deps must be a list`);
  for (const dep of build.deps) {
    const fromCrate = typeof dep.crate === 'string' && /^[\w-]+$/.test(dep.crate) && /^[\w.+-]+$/.test(dep.version ?? '');
    const fromGit = /^[\w.-]+\/[\w.-]+$/.test(dep.repo ?? '') && /^[0-9a-f]{40}$/.test(dep.sha ?? '') && typeof dep.crates === 'object';
    if (!fromCrate && !fromGit) fail(`build ${build.name}: a dep needs {crate, version} or {repo, sha (40 hex), crates}`);
    for (const p of dep.patches ?? []) {
      if (!patchFile(p.file)) fail(`build ${build.name}: dep patch ${p.file} must be a file under patches/`);
      if (p.dir !== undefined && !/^[\w./-]*$/.test(p.dir)) fail(`build ${build.name}: bad patch dir ${p.dir}`);
    }
    for (const [crate, dir] of Object.entries(dep.crates ?? {})) {
      if (!/^[\w-]+$/.test(crate) || !/^[\w./-]+$/.test(dir) || dir.includes('..')) fail(`build ${build.name}: bad crate path ${crate}=${dir}`);
    }
  }
  // A sha, a short sha or a branch name. Without one, the current head of the PR.
  const commit = build.sha
    ? await github(`repos/${build.repo}/commits/${encodeURIComponent(build.sha)}`)
    : { sha: (await github(`repos/${build.repo}/pulls/${build.pr}`)).head.sha };
  build.ref = build.sha ?? `pull/${build.pr}/head`;
  build.sha = commit.sha;
  build.patchSha256 = build.patch ? crypto.createHash('sha256').update(fs.readFileSync(build.patch)).digest('hex') : null;
  build.key = `${build.sha}-${build.patchSha256 ? build.patchSha256.slice(0, 16) : 'nopatch'}-${recipe}`;
  if (Object.keys(build.env).length) {
    build.key += `-env-${crypto.createHash('sha256').update(JSON.stringify(build.env)).digest('hex').slice(0, 12)}`;
  }
  if (build.deps.length) {
    const hash = crypto.createHash('sha256').update(JSON.stringify(build.deps));
    for (const dep of build.deps) for (const p of dep.patches ?? []) hash.update(fs.readFileSync(p.file));
    build.key += `-deps-${hash.digest('hex').slice(0, 16)}`;
  }
  builds.push(build);
}

const variantInput = (process.env.INPUT_VARIANTS ?? '').trim();
const variants = variantInput
  ? parseList('variants', variantInput).map((raw) => ({ name: raw.name, build: raw.build ?? raw.name, env: raw.env ?? {} }))
  : builds.map((b) => ({ name: b.name, build: b.name, env: {} }));
// A/A control: the baseline again, from a second install of the same build. It shows any bias of
// the setup (install, order, runner) that would look like a change.
if ((process.env.INPUT_AA ?? 'true').trim() !== 'false') {
  variants.splice(1, 0, { ...variants[0], name: `${variants[0].name}-aa`, aa: true });
}
for (const v of variants) {
  if (!NAME.test(v.name ?? '')) fail(`variant name ${JSON.stringify(v.name)} must match ${NAME}`);
  if (variants.filter((x) => x.name === v.name).length > 1) fail(`variant name ${v.name} is used twice`);
  if (!builds.some((b) => b.name === v.build)) fail(`variant ${v.name}: no build named ${v.build}`);
  if (typeof v.env !== 'object' || Object.values(v.env).some((x) => typeof x !== 'string')) fail(`variant ${v.name}: env values must be strings`);
}

const caseInput = (process.env.INPUT_CASES ?? 'all').trim();
const cases = caseInput === 'all' || caseInput === '' ? ALL_CASES : caseInput.split(',').map((c) => c.trim()).filter(Boolean);
for (const c of cases) if (!ALL_CASES.includes(c)) fail(`unknown case ${c}. Known: ${ALL_CASES.join(', ')}`);

// "12", "balanced" or "12 balanced". Balanced rounds up to a full Williams period (the variant
// count, twice that when it is odd), so every variant sits in every slot and follows every other
// variant equally often.
const roundsInput = (process.env.INPUT_ROUNDS || '10').trim().match(/^(\d+)?\s*(balanced)?$/);
if (!roundsInput || (!roundsInput[1] && !roundsInput[2])) fail('rounds must be a number, "balanced" or "<number> balanced"');
let rounds = Number(roundsInput[1] ?? 10);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) fail('rounds must be 1 to 100');
if (roundsInput[2]) {
  const period = variants.length % 2 ? 2 * variants.length : variants.length;
  rounds = Math.ceil(rounds / period) * period;
}

const os = parseList('os', process.env.INPUT_OS);
for (const label of os) if (!/^[a-z0-9.-]+$/.test(label)) fail(`bad runner label ${label}`);

const plan = { builds, variants, cases, rounds, os };
writeJson('plan.json', plan);
console.log(JSON.stringify(plan, null, 2));
for (const [name, value] of Object.entries(plan)) setOutput(name, JSON.stringify(value));

if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [
    '### Plan',
    '',
    '| build | commit | patch |',
    '|---|---|---|',
    ...builds.map((b) => `| ${b.name} | ${b.repo}@${b.sha.slice(0, 10)} (${b.ref}) | ${b.patch ?? ''} |`),
    '',
    `Variants (the first is the baseline): ${variants.map((v) => `${v.name}${v.aa ? ' (A/A control, second install)' : ''} = ${v.build}${Object.keys(v.env).length ? ` + ${Object.entries(v.env).map(([k, x]) => `${k}=${x}`).join(' ')}` : ''}`).join(', ')}`,
    '',
    `Cases: ${cases.length} (${cases.join(', ')}). Rounds: ${rounds}${roundsInput[2] ? ' (balanced)' : ''}. Runners: ${os.join(', ')}. Build recipe: ${recipe}.`,
    '',
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}
