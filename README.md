# rolldown-ci-bench

A/B timing of rolldown builds on GitHub-hosted runners (Linux x64, Linux arm64, macOS, Windows).

## Run it

```sh
gh workflow run ab.yml -R shulaoda/rolldown-ci-bench \
  -f title='main vs #10268' \
  -f builds='[{"name":"main","sha":"717c5eea67"},{"name":"pr","pr":10268}]' \
  -f variants='[{"name":"main","build":"main"},{"name":"pr","build":"pr"},{"name":"pr-readers4","build":"pr","env":{"ROLLDOWN_MAX_BLOCKING_THREADS":"4"}}]' \
  -f os='["ubuntu-24.04"]'
```

Inputs:

- `builds`: JSON list. Each build has a `name` (letters, digits, `.` and `-`), a `sha` (sha, short sha or branch) or a `pr` number (its current head), an optional `repo` (default `rolldown/rolldown`) and an optional `patch` (a file under `patches/` in this repo, applied with `git apply`).
- `variants`: JSON list of `{name, build, env}`. One build can run under several env settings. The first variant is the baseline. Empty means one variant per build.
- `cases`: `all` (default) or a comma-separated list.
- `rounds`: measured runs per case and variant (default 10).
- `os`: JSON list of runner labels (default `["ubuntu-24.04","ubuntu-24.04-arm","macos-15","windows-2025"]`).

The run summary shows one table per runner. The `results__<runner>` artifacts keep every sample (`results.json`), the tables (`results.md`) and the logs of failed runs. The `report` artifact has all runners in one file.

## What it does

1. **plan** turns every build into a full commit sha and a cache key (runner, commit, patch hash).
2. **build** (one job per build and runner) builds the release binding with `cargo build -p rolldown_binding --release`, with the release profile as shipped (fat LTO, one codegen unit) and `TARGET_CC=clang` like the official release builds. Then it builds the JS glue with that binding and packs the package with `pnpm pack`. The result is cached, so a later run with the same build skips this job's work.
3. **bench** (one job per runner) installs each build into its own directory with its own binding, then runs the cases. A build that failed on this runner only drops its variants.
4. **report** merges the tables of all runners.

## Cases

The 15 cases of the local suite, all set up in CI: the fixtures of [IWANABETHATGUY-reproduction/benchmarks](https://github.com/IWANABETHATGUY-reproduction/benchmarks) at `344333acf8`, with `experimental.lazyBarrel` turned on in the three configs (`harness/benchmarks.patch`). Setup is one shallow clone and `npm ci`.

- rolldown CLI (`rolldown -c`): `barrel`, `react-1000`, `react-3000`, `react-5000`, `react-10000`, `react-dashboard`, `rome`, `three`
- Vite (`vite build`): `vite:barrel`, `vite:react-1000`, `vite:react-3000`, `vite:react-5000`, `vite:react-10000`, `vite:react-dashboard`, `vite:three`

All of them write minified output with source maps.

## How it measures

- **Order.** For each round and case: one warm-up run that is dropped, then every variant once. The order of the variants rotates every round. Round 1 warms up every variant, so no build's first load lands in the data. The first run after a switch of case is slower, so a fixed order would favor the variants that run later.
- **One run** is one new Node.js process (Node 26.14.0). `harness/rtime.py` starts it and records wall time (start to exit), user and system CPU time and peak resident memory. On Linux and macOS this comes from `wait4`, on Windows from `GetProcessTimes` and the peak working set.
- **Right build.** `harness/hook.mjs` points every `rolldown` import (also the one inside Vite) at the build under test, and fails the run if the native binding it loaded is not the one of that build.
- **Same output.** The output of each variant's first run is hashed. The report says when two variants wrote different files.
- **Statistics.** Medians, the change against the baseline, a 95% bootstrap interval of the change of the median (marked `*` when it does not include 0) and a Mann-Whitney U p value. With 15 cases, about one case in 20 is marked by chance, so run the flagged cases again before you trust them.
- **Runner.** CPU model, vCPU count, memory, OS and image version are saved with the results.

Hosted runners are shared VMs, so their noise is larger than on an idle machine. Before you trust a change of a few percent, run an A/A check: the same build as two variants.

Noise seen on 2026-12-06 (spread of one variant over 10 rounds, as a coefficient of variation):

| runner | hardware | noise |
|---|---|---|
| ubuntu-24.04 | 4 vCPU, Intel Xeon 6975P-C or AMD EPYC 9V45 (changes between runs) | 1 to 4% |
| ubuntu-24.04-arm | 4 vCPU, Neoverse-N2 | 0.5 to 5% |
| windows-2025 | 4 vCPU (2 cores), AMD EPYC 9V74 | 2 to 11% |
| macos-15 | 3 vCPU, Apple M1 (Virtual), 7 GiB | 9 to 26% with Spotlight off (20 to 41% with it on) |

So the macOS runner cannot show a change under about 15%. The bench turns Spotlight indexing off there and records the busiest processes at the start of each round (`loads` in `results.json`): other system jobs on the VM (for example `provjobd`, `trustd`, `spindump`) take whole cores at random times. The runner hardware can change between runs, so compare variants only inside one run.
