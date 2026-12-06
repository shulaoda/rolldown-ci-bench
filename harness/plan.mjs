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

const builds = [];
for (const raw of parseList('builds', process.env.INPUT_BUILDS)) {
  const build = { name: raw.name, repo: raw.repo ?? 'rolldown/rolldown', sha: raw.sha ?? null, pr: raw.pr ?? null, patch: raw.patch ?? null };
  if (!NAME.test(build.name ?? '')) fail(`build name ${JSON.stringify(build.name)} must match ${NAME}`);
  if (builds.some((b) => b.name === build.name)) fail(`build name ${build.name} is used twice`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(build.repo)) fail(`build ${build.name}: bad repo ${build.repo}`);
  if (build.pr !== null && !Number.isInteger(build.pr)) fail(`build ${build.name}: pr must be a number`);
  if (!build.sha && build.pr === null) fail(`build ${build.name} needs sha or pr`);
  if (build.patch !== null) {
    if (!/^patches\/[\w./-]+$/.test(build.patch) || build.patch.includes('..')) fail(`build ${build.name}: patch must be a path under patches/`);
    if (!fs.existsSync(build.patch)) fail(`build ${build.name}: ${build.patch} does not exist in this repo`);
  }
  // A sha, a short sha or a branch name. Without one, the current head of the PR.
  const commit = build.sha
    ? await github(`repos/${build.repo}/commits/${encodeURIComponent(build.sha)}`)
    : { sha: (await github(`repos/${build.repo}/pulls/${build.pr}`)).head.sha };
  build.ref = build.sha ?? `pull/${build.pr}/head`;
  build.sha = commit.sha;
  build.patchSha256 = build.patch ? crypto.createHash('sha256').update(fs.readFileSync(build.patch)).digest('hex') : null;
  build.key = `${build.sha}-${build.patchSha256 ? build.patchSha256.slice(0, 16) : 'nopatch'}`;
  builds.push(build);
}

const variantInput = (process.env.INPUT_VARIANTS ?? '').trim();
const variants = variantInput
  ? parseList('variants', variantInput).map((raw) => ({ name: raw.name, build: raw.build ?? raw.name, env: raw.env ?? {} }))
  : builds.map((b) => ({ name: b.name, build: b.name, env: {} }));
for (const v of variants) {
  if (!NAME.test(v.name ?? '')) fail(`variant name ${JSON.stringify(v.name)} must match ${NAME}`);
  if (variants.filter((x) => x.name === v.name).length > 1) fail(`variant name ${v.name} is used twice`);
  if (!builds.some((b) => b.name === v.build)) fail(`variant ${v.name}: no build named ${v.build}`);
  if (typeof v.env !== 'object' || Object.values(v.env).some((x) => typeof x !== 'string')) fail(`variant ${v.name}: env values must be strings`);
}

const caseInput = (process.env.INPUT_CASES ?? 'all').trim();
const cases = caseInput === 'all' || caseInput === '' ? ALL_CASES : caseInput.split(',').map((c) => c.trim()).filter(Boolean);
for (const c of cases) if (!ALL_CASES.includes(c)) fail(`unknown case ${c}. Known: ${ALL_CASES.join(', ')}`);

const rounds = Number(process.env.INPUT_ROUNDS ?? 10);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) fail('rounds must be 1 to 100');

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
    `Variants (the first is the baseline): ${variants.map((v) => `${v.name} = ${v.build}${Object.keys(v.env).length ? ` + ${Object.entries(v.env).map(([k, x]) => `${k}=${x}`).join(' ')}` : ''}`).join(', ')}`,
    '',
    `Cases: ${cases.length} (${cases.join(', ')}). Rounds: ${rounds}. Runners: ${os.join(', ')}.`,
    '',
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}
