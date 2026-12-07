# rtime.py <out.json> <cmd...>: runs cmd once and writes what it cost to out.json:
#   wall (ms, spawn to exit), user and sys CPU (ms), rss (peak resident memory, MiB), code (exit code).
# POSIX reads the child's rusage from wait4. Windows asks the process handle after the exit:
# GetProcessTimes for CPU and PeakWorkingSetSize for memory.
# With RTIME_THREADS set (probe runs only, never timed ones), a second thread counts the child's
# threads every 5 ms, in total and those named rolldown-io*, and adds them as `threads`.
# Linux only: RTIME_CPUS ("0-1" or "0,2") pins the child to those CPUs, like `taskset -c`, and
# RTIME_CGROUP moves it into that cgroup, both before it starts, so it sizes its thread pools under
# the limit.
import json
import os
import subprocess
import sys
import threading
import time


def linux_threads(pid):
    total = readers = 0
    for tid in os.listdir(f'/proc/{pid}/task'):
        total += 1
        try:
            with open(f'/proc/{pid}/task/{tid}/comm') as f:
                readers += f.read().startswith('rolldown-io')
        except OSError:
            pass
    return total, readers


def windows_threads(pid):
    import ctypes
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [('dwSize', wintypes.DWORD), ('cntUsage', wintypes.DWORD), ('th32ThreadID', wintypes.DWORD),
                    ('th32OwnerProcessID', wintypes.DWORD), ('tpBasePri', wintypes.LONG), ('tpDeltaPri', wintypes.LONG),
                    ('dwFlags', wintypes.DWORD)]

    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.OpenThread.restype = wintypes.HANDLE
    k32.GetThreadDescription.argtypes = [wintypes.HANDLE, ctypes.POINTER(ctypes.c_wchar_p)]
    snap = k32.CreateToolhelp32Snapshot(4, 0)  # TH32CS_SNAPTHREAD
    entry = Entry()
    entry.dwSize = ctypes.sizeof(Entry)
    total = readers = 0
    ok = k32.Thread32First(snap, ctypes.byref(entry))
    while ok:
        if entry.th32OwnerProcessID == pid:
            total += 1
            handle = k32.OpenThread(0x0800, False, entry.th32ThreadID)  # THREAD_QUERY_LIMITED_INFORMATION
            if handle:
                name = ctypes.c_wchar_p()
                if k32.GetThreadDescription(handle, ctypes.byref(name)) >= 0 and name.value:
                    readers += name.value.startswith('rolldown-io')
                    k32.LocalFree(name)
                k32.CloseHandle(handle)
        ok = k32.Thread32Next(snap, ctypes.byref(entry))
    k32.CloseHandle(snap)
    return total, readers


def sample_threads(pid, start, stop, series):
    count = windows_threads if os.name == 'nt' else linux_threads
    last = None
    while not stop.is_set():
        try:
            now = count(pid)
        except OSError:
            now = None
        if now and now != last:
            series.append([round((time.perf_counter() - start) * 1e3), *now])
            last = now
        stop.wait(0.005)


def cpu_set(text):
    cpus = set()
    for part in text.split(','):
        first, _, last = part.partition('-')
        cpus.update(range(int(first), int(last or first) + 1))
    return cpus


def limit_child():
    if os.environ.get('RTIME_CPUS'):
        os.sched_setaffinity(0, cpu_set(os.environ['RTIME_CPUS']))
    if os.environ.get('RTIME_CGROUP'):
        with open(os.path.join(os.environ['RTIME_CGROUP'], 'cgroup.procs'), 'w') as f:
            f.write('0')  # 0: the writing process


def windows_usage(handle):
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    times = [wintypes.FILETIME() for _ in range(4)]  # creation, exit, kernel, user
    k32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    if not k32.GetProcessTimes(int(handle), *[ctypes.byref(t) for t in times]):
        raise ctypes.WinError(ctypes.get_last_error())
    ms = lambda t: ((t.dwHighDateTime << 32) | t.dwLowDateTime) / 1e4  # 100 ns units

    class Counters(ctypes.Structure):
        _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [
            (name, ctypes.c_size_t)
            for name in (
                'PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage',
                'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage',
            )
        ]

    counters = Counters()
    counters.cb = ctypes.sizeof(Counters)
    k32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    ok = k32.K32GetProcessMemoryInfo(int(handle), ctypes.byref(counters), counters.cb)
    rss = counters.PeakWorkingSetSize / 2**20 if ok and counters.PeakWorkingSetSize else None
    return ms(times[3]), ms(times[2]), rss


def main():
    out, cmd = sys.argv[1], sys.argv[2:]
    start = time.perf_counter()
    limited = os.name != 'nt' and (os.environ.get('RTIME_CPUS') or os.environ.get('RTIME_CGROUP'))
    proc = subprocess.Popen(cmd, preexec_fn=limit_child if limited else None)
    series, stop = [], threading.Event()
    if os.environ.get('RTIME_THREADS'):
        sampler = threading.Thread(target=sample_threads, args=(proc.pid, start, stop, series), daemon=True)
        sampler.start()
    if os.name == 'nt':
        code = proc.wait()
        wall = (time.perf_counter() - start) * 1e3
        user, system, rss = windows_usage(proc._handle)
    else:
        _, status, usage = os.wait4(proc.pid, 0)
        wall = (time.perf_counter() - start) * 1e3
        code = os.waitstatus_to_exitcode(status)
        proc.returncode = code
        user, system = usage.ru_utime * 1e3, usage.ru_stime * 1e3
        rss = usage.ru_maxrss / (2**20 if sys.platform == 'darwin' else 2**10)
    stop.set()
    result = {'wall': round(wall, 2), 'user': round(user, 1), 'sys': round(system, 1), 'rss': rss and round(rss, 1), 'code': code}
    if os.environ.get('RTIME_THREADS'):
        result['threads'] = series  # [ms since start, threads, rolldown-io threads], on change
    with open(out, 'w') as f:
        json.dump(result, f)


main()
