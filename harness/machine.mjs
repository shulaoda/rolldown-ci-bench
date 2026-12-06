// What the results need to say about the runner: CPU model, vCPU count, memory, OS and image.
import fs from 'node:fs';
import os from 'node:os';

import { run } from './common.mjs';

const get = (cmd, args) => run(cmd, args, { capture: true, allowFail: true });
const powershell = (command) => get('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);

export function runnerInfo() {
  const info = {
    label: process.env.RUNNER_LABEL ?? null,
    image: process.env.ImageOS ? `${process.env.ImageOS} ${process.env.ImageVersion ?? ''}`.trim() : null,
    platform: `${process.platform}-${process.arch}`,
    osRelease: os.release(),
    osVersion: os.version(),
    cpuModel: os.cpus()[0]?.model?.trim() ?? null,
    vcpus: os.availableParallelism(),
    memoryGiB: Number((os.totalmem() / 2 ** 30).toFixed(1)),
    node: process.version,
    details: {},
  };
  const d = info.details;
  if (process.platform === 'linux') {
    d.nproc = get('nproc', []);
    d.lscpu = get('lscpu', [])
      ?.split('\n')
      .filter((line) => /^(Model name|CPU\(s\)|Thread\(s\) per core|Core\(s\) per socket|Socket\(s\)|Hypervisor vendor|L3 cache)/.test(line))
      .map((line) => line.replace(/\s+/g, ' '));
    d.os = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]*)/m)?.[1] ?? null;
    d.virtualization = get('systemd-detect-virt', []);
  } else if (process.platform === 'darwin') {
    for (const key of ['machdep.cpu.brand_string', 'hw.ncpu', 'hw.physicalcpu', 'hw.perflevel0.physicalcpu', 'hw.perflevel1.physicalcpu', 'hw.memsize', 'kern.hv_vmm_present']) {
      d[key] = get('sysctl', ['-n', key]);
    }
    d.os = `macOS ${get('sw_vers', ['-productVersion'])} (${get('sw_vers', ['-buildVersion'])})`;
  } else if (process.platform === 'win32') {
    d.processor = powershell('Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors | ConvertTo-Json -Compress');
    d.os = powershell('(Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version | ConvertTo-Json -Compress)');
    d.memoryBytes = powershell('(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory');
    d.defenderRealtime = powershell('try { (Get-MpComputerStatus).RealTimeProtectionEnabled } catch { "unknown" }');
  }
  return info;
}

export function osName(info) {
  const os = typeof info.details?.os === 'string' && !info.details.os.startsWith('{') ? info.details.os : info.osVersion;
  return `${os}${info.image ? ` (image ${info.image})` : ''}`;
}

// os.cpus() says "unknown" on Linux arm64; lscpu has the name there.
export function cpuName(info) {
  if (info.cpuModel && info.cpuModel !== 'unknown') return info.cpuModel;
  const line = info.details?.lscpu?.find((entry) => entry.startsWith('Model name: '));
  return line ? line.slice('Model name: '.length) : 'unknown';
}

// One line for tables, e.g. "AMD EPYC 7763, 4 vCPU, 15.6 GiB, Ubuntu 24.04.3 LTS".
export function runnerLine(info) {
  return `${cpuName(info)}, ${info.vcpus} vCPU, ${info.memoryGiB} GiB, ${osName(info)}`;
}
