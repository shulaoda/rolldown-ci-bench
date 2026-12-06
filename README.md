# rolldown-ci-bench

A/B timing of rolldown builds on GitHub-hosted runners (Linux x64, Linux arm64, macOS, Windows).

## Run it

```sh
gh workflow run ab.yml -R shulaoda/rolldown-ci-bench \
  -f title='main vs #10268' \
  -f builds='[{"name":"main","sha":"717c5eea67"},{"name":"pr","pr":10268}]' \
  -f variants='[{"name":"main","build":"main"},{"name":"pr","build":"pr"},{"name":"pr-readers4","build":"pr","env":{"ROLLDOWN_MAX_BLOCKING_THREADS":"4"}}]' \
  -f rounds='12 balanced' \
  -f os='["ubuntu-24.04"]'
```

Inputs:

- `builds`: JSON list. Each build has a `name` (letters, digits, `.` and `-`), a `sha` (sha, short sha or branch) or a `pr` number (its current head), an optional `repo` (default `rolldown/rolldown`) and an optional `patch` (a file under `patches/` in this repo, applied with `git apply`).
  An optional `deps` list builds crates from another source: `{"crate":"napi","version":"3.16.3","patches":[{"file":"patches/x.patch"}]}` (from crates.io) or `{"repo":"owner/name","sha":"<40 hex>","patches":[{"file":"patches/x.patch","dir":"crates/napi"}],"crates":{"napi":"crates/napi"}}` (a public git commit). They reach cargo as `[patch.crates-io]` paths.
- `mode`: `bench` (default) or `diag`: `harness/diag.mjs` records where the time goes (phase marks, per-thread run-queue wait and context switches on Linux, a JS hook benchmark, optional wake counts and per-call napi traces). `diag` takes `DIAG_*` settings as a JSON object.
- `variants`: JSON list of `{name, build, env}`. One build can run under several env settings. The first variant is the baseline. Empty means one variant per build.
- `cases`: `all` (default) or a comma-separated list.
- `rounds`: measured runs per case and variant (default 10). `balanced` or `<number> balanced` rounds the number up to a full order period (see Order below): the variant count, or twice that when it is odd.
- `aa`: `true` (default) adds the A/A control, `false` leaves it out.
- `os`: JSON list of runner labels (default `["ubuntu-24.04","ubuntu-24.04-arm","macos-15","windows-2025"]`).

The run summary shows one table per runner. The `results__<runner>` artifacts keep every sample (`results.json`), the tables (`results.md`) and the logs of failed runs. The `report` artifact has all runners in one file.

## What it does

1. **plan** turns every build into a full commit sha and a cache key: commit, patch hash and a hash of the build recipe (`harness/build.mjs`, `harness/common.mjs` and the build job of `ab.yml`). The build job adds the runner label and the runner image version, so a new image or a changed recipe builds again.
2. **build** (one job per build and runner) builds the release binding with `cargo build -p rolldown_binding --release`, with the release profile as shipped (fat LTO, one codegen unit) and `TARGET_CC=clang` like the official release builds. Then it builds the JS glue with that binding and packs the package with `pnpm pack`. `meta.json` records the sha256 of the binding and of the package, the runner image and the C compiler version. The result is cached, so a later run with the same build skips this job's work.
3. **bench** (one job per runner) installs each build into its own directory with its own binding, plus a second install of the baseline build for the A/A control. Before the timed runs it checks the sha256 of every installed package and binding against `meta.json`. Then it runs the cases. A build that failed on this runner only drops its variants.
4. **report** merges the tables of all runners.

## Cases

The 15 cases of the local suite, all set up in CI: the fixtures of [IWANABETHATGUY-reproduction/benchmarks](https://github.com/IWANABETHATGUY-reproduction/benchmarks) at `344333acf8`, with `experimental.lazyBarrel` turned on in the three configs (`harness/benchmarks.patch`). Setup is one shallow clone and `npm ci`.

- rolldown CLI (`rolldown -c`): `barrel`, `react-1000`, `react-3000`, `react-5000`, `react-10000`, `react-dashboard`, `rome`, `three`
- Vite (`vite build`): `vite:barrel`, `vite:react-1000`, `vite:react-3000`, `vite:react-5000`, `vite:react-10000`, `vite:react-dashboard`, `vite:three`

All of them write minified output with source maps.

## How it measures

- **Order.** For each round and case: one warm-up run that is dropped, then every variant once. The order is a Williams design: over one period (the variant count, or twice that when it is odd) every variant runs in every slot equally often and right after every other variant equally often. The warm-up runs the variant of the first slot, so it rotates too. Round 1 warms up every variant, so no build's first load lands in the data. Every sample keeps its `slot` and its `start` (seconds since the bench started). The first run after a switch of case is slower, so a fixed order would favor the variants that run later.
- **One run** is one new Node.js process (Node 26.14.0). `harness/rtime.py` starts it and records wall time (start to exit), user and system CPU time and peak resident memory. On Linux and macOS this comes from `wait4`, on Windows from `GetProcessTimes` and the peak working set.
- **Right build.** The bench checks the sha256 of each install against the build. `harness/hook.mjs` points every `rolldown` import (also the one inside Vite) at the build under test, and fails the run if the native binding it loaded is not inside that install. The report lists the hashes, the build time, the build image and the compiler of every build, and warns when the builds come from different images.
- **Same output.** The output of each variant's first run is hashed. The report says when two variants wrote different files.
- **Statistics.** The runs of one case and round run back to back, so each run is paired with the baseline run of the same round. The change is the median of the per-round ratios (variant / baseline), with a 95% bootstrap interval over rounds, for wall time, CPU time and RSS. The `all cases` row takes, per round, the median ratio over the cases. The p value is an exact Wilcoxon signed-rank test of the log ratios, and `*` comes from that same test after Benjamini-Hochberg over all tests of the compared variants on one runner (5% false discovery rate: of the starred cells, about 5% or fewer are false). Cells with fewer than 5 paired rounds get no star. With 10 rounds the smallest p is 0.002, so one change alone among about 90 tests cannot get a star. Use 12 or more rounds when you look for a single change.
- **A/A control.** The variant `<baseline>-aa` runs the baseline build again from a second install, so it should show no change. It is the first column after the baseline. Its tests are kept apart from the others (its `all cases` rows and its case rows, at 2.5% each), so a clean setup gets a false A/A star in at most 5% of runs, however many real changes the other variants have. When an A/A cell has a star, the report warns: the setup has a bias of that size (for example the macOS run on 2026-12-06 with Spotlight on, where the first install was about 20% slower in every case), and changes of that size on that runner are not real.
- **Runner.** CPU model, vCPU count, memory, OS and image version are saved with the results.

Hosted runners are shared VMs, so their noise is larger than on an idle machine. Check the A/A line of each runner before you trust a change of a few percent.

Noise seen on 2026-12-06 (spread of one variant over 10 rounds, as a coefficient of variation):

| runner | hardware | noise |
|---|---|---|
| ubuntu-24.04 | 4 vCPU, Intel Xeon 6975P-C or AMD EPYC 9V45 (changes between runs) | 1 to 4% |
| ubuntu-24.04-arm | 4 vCPU, Neoverse-N2 | 0.5 to 5% |
| windows-2025 | 4 vCPU (2 cores), AMD EPYC 9V74 | 2 to 11% |
| macos-15 | 3 vCPU, Apple M1 (Virtual), 7 GiB | 9 to 26% with Spotlight off (20 to 41% with it on) |

So the macOS runner cannot show a change under about 15%. The bench turns Spotlight indexing off there and records the busiest processes at the start of each round (`loads` in `results.json`): other system jobs on the VM (for example `provjobd`, `trustd`, `spindump`) take whole cores at random times. The runner hardware can change between runs, so compare variants only inside one run.
