#!/bin/sh
# sudo sh harness/cgroup.sh <bench pid> <bench uid> <quota>...
# Makes the cgroup v2 subtree /sys/fs/cgroup/rcb: `free` (no limit) and one `q<N>` per quota N, with
# `cpu.max` = N CPUs. Gives the subtree to the bench user and moves the bench into `free`. Then
# rtime.py can start a run inside `q<N>` without sudo: a process may move between two cgroups of a
# subtree its user owns (cgroup v2 delegation).
set -eu
pid=$1
uid=$2
shift 2
cg=/sys/fs/cgroup
[ "$(stat -fc %T $cg)" = cgroup2fs ] || { echo "no cgroup v2 at $cg" >&2; exit 1; }
grep -qw cpu $cg/cgroup.subtree_control || echo +cpu > $cg/cgroup.subtree_control
mkdir -p $cg/rcb/free
echo +cpu > $cg/rcb/cgroup.subtree_control
for n in "$@"; do
  mkdir -p "$cg/rcb/q$n"
  echo "$((n * 100000)) 100000" > "$cg/rcb/q$n/cpu.max"
  echo "q$n cpu.max: $(cat "$cg/rcb/q$n/cpu.max")"
done
chown -R "$uid" $cg/rcb
echo "$pid" > $cg/rcb/free/cgroup.procs
echo "bench $pid is in $(cat /proc/$pid/cgroup)"
