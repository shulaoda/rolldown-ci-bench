// Sorts perf call-graph samples (perf script -F comm,ip,sym) into scheduler categories.
// For each sample the frames are read from the leaf up; the first frame that names a scheduler
// part or task code decides. Allocator, libc, std and kernel frames do not decide, so a
// malloc called by the spawn path counts as spawn bookkeeping, and one called by a parser
// counts as work. Builds need symbols; frame pointers give the deeper frames.

// Order matters only inside one frame: the first rule that matches the frame wins.
const RULES = [
  // PR runtime (napi-async-runtime)
  ['rt spawn/complete', /try_register_async|GenerationWorkGuard|spawn_registered|RegisteredTaskFuture|AbortHandle|TaskDependency.*new_task|fast_register|try_spawn_tracked/],
  ['rt wake path', /WeakRuntimeExecutor|wake_for_new_work|push_to_queue_and_wake|wake_one_counted|ensure_drainer|resolve_wake_in_flight|DriverParker.*unpark|schedule_submission/],
  ['rt spin', /spin_for_work/],
  ['rt linger park', /park_timeout|register_linger|ParkedDrivers.*deregister|DrainLinger|take_counted_wake/],
  ['rt claim/queue', /steal_one|claim_runnable|claim_fifo_runnable|take_blocking|has_queued_work_for_role|has_queued_runnable|runnable_claim_guard|run_one_fair|run_one_runnable|run_one_blocking|crossbeam_deque/],
  ['rt frame exit/respawn', /finish_draining|flush_lifo_slot|ThreadPool.*yield_now|rayon_core.*yield_now/],
  ['rt drain loop', /MultiThreadExecutor.*drain/],
  // rayon
  ['rayon spawn/inject', /wake_specific_thread|notify_worker_latch|rayon_core.*spawn|rayon_core.*inject|Registry.*inject|new_injected_jobs|new_internal_jobs|wake_any_threads|tickle/],
  ['rayon idle/sleep', /rayon_core.*sleep|wait_until_cold|wait_until_out_of_work|no_work_found|find_work|rayon_core.*main_loop|rayon_core.*steal|IdleState|Sleep::/],
  // tokio (main)
  ['tokio park/unpark', /tokio.*park|tokio.*Parker|tokio.*Unparker|tokio.*notify_parked|tokio.*Condvar|tokio.*transition_worker_to_parked|tokio.*transition_worker_from_searching/],
  ['tokio queue/schedule', /tokio.*schedule|tokio.*inject|tokio.*steal|tokio.*run_queue|tokio.*Local.*push|tokio.*next_task|tokio.*OwnedTasks|tokio.*bind|tokio.*release|tokio.*Idle/],
  ['tokio task poll', /tokio.*Harness|tokio.*poll_future|tokio.*Core.*poll|tokio.*run_task/],
  // the reader pool hand-off (shared code) and its channel
  ['reader hand-off', /io_pool|read_on_io_pool|mpmc|mpsc/],
  // task code
  ['work', /rolldown|oxc|RawTask.*run|async_task.*raw|swc|lightningcss|sourcemap|string_wizard|napi::|v8::|node::|Builtins|Builtin:/],
];
// Frames that never decide: allocator, libc, std sync primitives, kernel.
const SKIP = /^(mi_|_mi_|__libc|__GI|__pthread|pthread_|futex|syscall|__futex|__lll|lll_|malloc|free|memcpy|memmove|memset|__memcpy|__memmove|__memset|\[unknown\]|std::sys|std::sync|std::thread|core::|alloc::|_ZN4core|_ZN5alloc|_ZN3std|__aarch64|__cas|__ldadd|__swp|el0|do_|__do|__x64|entry_|x64_sys|__arm64|invoke_syscall|schedule|__schedule|try_to_wake|ttwu|finish_task|_raw_spin|raw_spin|hrtimer|irq|__irq|gic_|arch_|ret_from|asm_|exc_|sysvec|el1|cpuidle|default_idle)/;

export function categorize(frames) {
  for (const sym of frames) {
    if (SKIP.test(sym)) continue;
    for (const [name, re] of RULES) if (re.test(sym)) return name;
  }
  // Nothing decided: name the leaf's area.
  const leaf = frames[0] ?? '';
  if (/^(futex|__futex|syscall|do_|__x64|entry_|el0|invoke_syscall|schedule|__schedule|try_to_wake|_raw_spin)/.test(leaf)) return 'kernel/syscall (no owner frame)';
  if (/^(mi_|_mi_|malloc|free)/.test(leaf)) return 'allocator (no owner frame)';
  return 'other';
}

// Parse `perf script -F comm,time,ip,sym` (or comm,ip,sym) output into
// { [threadKind]: { [category]: samples } }. With `window` = [from, to] (seconds, the clock perf
// recorded with), samples outside it are left out.
export function perfCategories(text, kindOf, window = null) {
  const out = {};
  let comm = null;
  let time = null;
  let frames = [];
  const flush = () => {
    if (comm === null) return;
    if (!window || (time !== null && time >= window[0] && time <= window[1])) {
      const kind = kindOf(comm);
      const cat = categorize(frames);
      const k = (out[kind] ??= {});
      k[cat] = (k[cat] ?? 0) + 1;
    }
    comm = null;
    time = null;
    frames = [];
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (!/^\s/.test(line)) {
      flush();
      const head = line.trim().match(/^(\S+)(?:\s+(\d+\.\d+):)?/);
      comm = head?.[1] ?? '';
      time = head?.[2] ? Number(head[2]) : null;
      continue;
    }
    // "\t    ffff8000 symbol+0x12 (dso)" or "\t ffff8000 symbol+0x12"
    const m = line.trim().match(/^[0-9a-f]+\s+(.*?)(?:\+0x[0-9a-f]+)?(?:\s+\(.*\))?$/);
    if (m) frames.push(m[1]);
  }
  flush();
  return out;
}

export function threadKindOfComm(comm) {
  if (comm.startsWith('rolldown-runtim')) return 'pool';
  if (comm === 'rolldown-worker') return 'pool+rayon (main)';
  if (comm.startsWith('rolldown-io')) return 'io';
  if (comm === 'node' || comm === 'MainThread') return 'js';
  return 'other';
}
