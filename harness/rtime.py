# rtime.py <out.json> <cmd...>: runs cmd once and writes what it cost to out.json:
#   wall (ms, spawn to exit), user and sys CPU (ms), rss (peak resident memory, MiB), code (exit code).
# POSIX reads the child's rusage from wait4. Windows asks the process handle after the exit:
# GetProcessTimes for CPU and PeakWorkingSetSize for memory.
import json
import os
import subprocess
import sys
import time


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
    proc = subprocess.Popen(cmd)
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
    with open(out, 'w') as f:
        json.dump({'wall': round(wall, 2), 'user': round(user, 1), 'sys': round(system, 1), 'rss': rss and round(rss, 1), 'code': code}, f)


main()
