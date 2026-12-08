#!/usr/bin/env bash
# r118chk: same as r118-plan.sh, logs go to $LOGDIR (default logs) so a job can run it before and
# after a real workflow step.
# Runs the steps of one r118 disk job in the rolldown checkout (the current dir).
# STEPS: JSON list of {label, sha?, patch?, cmd, zsize?}. A step with a sha checks that commit
# out (plus the patch, committed) and touches every tracked file under crates/ and tasks/, so
# cargo rebuilds the workspace crates as after a fresh checkout in CI. cmd `clean-ws` is the
# cleanup step of the fix. Disk numbers are for the Dev Drive ($DEV_DRIVE).
set -uo pipefail
H="$GITHUB_WORKSPACE/../rcb-harness"
LOGDIR="${LOGDIR:-logs}"
export LOGDIR
mkdir -p "$LOGDIR"
DRIVE="${DEV_DRIVE:-E:}"
node -e '
const fs=require("fs");const d=process.argv[1]+"\\";
setInterval(()=>{try{const s=fs.statfsSync(d);fs.appendFileSync(process.env.LOGDIR+"/free.txt",`${Date.now()} ${s.bavail*s.bsize} ${s.blocks*s.bsize}\n`)}catch{}},1000);
' "$DRIVE" &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null' EXIT

gib() { awk -v b="$1" 'BEGIN{printf "%.2f", b/1073741824}'; }
free_now() { node -e 'const s=require("fs").statfsSync(process.argv[1]+"\\");console.log(s.bavail*s.bsize, s.blocks*s.bsize)' "$DRIVE"; }
min_free_since() { awk -v t="$1" '$1>=t{if(m==""||$2<m)m=$2}END{print m+0}' $LOGDIR/free.txt; }

read -r F0 CAP < <(free_now)
{
  echo "runner: $RUNNER_OS $(node -p 'require("os").availableParallelism()') cpus; dev drive $DRIVE capacity $(gib "$CAP") GiB, free at start $(gib "$F0") GiB"
  echo
  echo "| step | rc | s | crates | E: used GiB (end) | E: min free GiB (during) | target GiB | .cargo | .rustup | .pnpm |"
  echo "|---|---|---|---|---|---|---|---|---|---|"
} > $LOGDIR/steps.md
echo > $LOGDIR/detail.md

n=$(node -e 'console.log(JSON.parse(process.env.STEPS).length)')
for i in $(seq 0 $((n - 1))); do
  get() { node -e 'const s=JSON.parse(process.env.STEPS)[+process.argv[1]];const v=s[process.argv[2]];console.log(v===undefined?"":v)' "$i" "$1"; }
  label=$(get label); sha=$(get sha); patch=$(get patch); cmd=$(get cmd); zsize=$(get zsize)
  echo "::group::step $label"
  if [ -n "$sha" ]; then
    git checkout -q -f --detach "$sha" || { echo "checkout $sha failed"; exit 1; }
    if [ -n "$patch" ]; then
      git apply --whitespace=nowarn "$GITHUB_WORKSPACE/../rcb-patches/${patch#patches/}" || { echo "patch failed"; exit 1; }
      git add -A && git -c user.name=rcb -c user.email=rcb@localhost commit -qm "$patch"
    fi
    git ls-files -z crates tasks Cargo.toml Cargo.lock | xargs -0 touch
    git log -1 --format='%H %s'
  fi
  t0=$(node -p 'Date.now()')
  s=$(date +%s)
  if [ "$cmd" = clean-ws ]; then
    cargo clean $(cargo metadata --no-deps --format-version 1 | jq -j '.packages[] | " -p " + .name') > "$LOGDIR/$label.log" 2>&1
  else
    bash -c "$cmd" > "$LOGDIR/$label.log" 2>&1
  fi
  rc=$?
  e=$(date +%s)
  tail -25 "$LOGDIR/$label.log"
  crates=$(grep -a -c ' Compiling ' "$LOGDIR/$label.log" || true)
  read -r F CAP < <(free_now)
  MF=$(min_free_since "$t0")
  [ "$MF" = 0 ] && MF=$F
  sz() { du -sb "$1" 2>/dev/null | cut -f1; }
  T=$(sz "$DRIVE/target"); C=$(sz "$DRIVE/.cargo"); R=$(sz "$DRIVE/.rustup"); P=$(sz "$DRIVE/.pnpm")
  echo "| $label | $rc | $((e - s)) | $crates | $(gib $((CAP - F))) | $(gib "$MF") | $(gib "${T:-0}") | $(gib "${C:-0}") | $(gib "${R:-0}") | $(gib "${P:-0}") |" | tee -a $LOGDIR/steps.md
  members=$(cargo metadata --no-deps --format-version 1 2>/dev/null | jq -r '[.packages[].name] | join(",")' | tr -d '\r')
  {
    echo "### $label (rc $rc)"
    node "$H/r118-du.mjs" "$DRIVE/target" "$members" "$LOGDIR/$label-du.json"
    grep -a -E '^test result:|error(\[|:)|LNK[0-9]+|no space' "$LOGDIR/$label.log" | awk '/^test result:/{ok++; split($0,a," "); p+=a[4]; f+=a[6]; next} {print} END{if(ok) print "test results: " ok " binaries, " p " passed, " f " failed"}' | head -20
    if [ "$zsize" = true ]; then
      zs=$(tar -cf - -C "$DRIVE/" target .cargo/registry .cargo/git .cargo/bin 2>/dev/null | zstd -T0 --long=30 -3 -c | wc -c)
      echo "compressed (tar | zstd -3 --long=30, target + .cargo registry/git/bin, like rust-cache): $(awk -v b="$zs" 'BEGIN{printf "%.0f", b/1048576}') MiB"
    fi
    echo
  } 2>&1 | tee -a $LOGDIR/detail.md
  echo "::endgroup::"
done
