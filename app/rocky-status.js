// Rocky status (fork): real laptop numbers for Rock, no estimates.
// RAM/CPU/battery/running apps. Windows reads Win32 via koffi
// (GlobalMemoryStatusEx, GetSystemTimes, GetSystemPowerStatus, psapi);
// anywhere else, or if koffi/Win32 fails, it falls back to node:os and
// reports battery/apps as unknown (null / []) instead of guessing.
const os = require("node:os");

const MB = 1024 * 1024;
const RAM_STUCK_PERCENT = 92;
const CPU_STUCK_PERCENT = 95;
// CPU counts as stuck only when high for this many status() samples in
// a row, so one brief spike does not raise the alarm. RAM has no such
// grace: at 92%+ the laptop is already swapping.
const CPU_STUCK_SAMPLES = 3;
const TOP_APPS = 30;

const clampPercent = (n) =>
  Number.isFinite(n)
    ? Math.min(100, Math.max(0, Math.round(n * 10) / 10))
    : null;

// --- Pure helpers (unit-tested, no Win32) ---

// SYSTEM_POWER_STATUS is 12 bytes: ACLineStatus, BatteryFlag,
// BatteryLifePercent, SystemStatusFlag, then two DWORD lifetimes.
// 255 means "unknown" for AC/percent; BatteryFlag 128 = no battery,
// 255 = unknown, bit 3 (8) = charging.
function parsePowerStatus(bytes) {
  const unknown = { batteryPercent: null, charging: null };
  if (!bytes || bytes.length < 3) return unknown;
  const flag = bytes[1];
  if (flag === 128) return unknown; // desktop / no system battery
  const percent = bytes[2];
  return {
    batteryPercent: percent <= 100 ? percent : null,
    charging: flag === 255 ? null : Boolean(flag & 8),
  };
}

// MEMORYSTATUSEX (64 bytes): dwLength, dwMemoryLoad, then DWORDLONGs
// ullTotalPhys at 8 and ullAvailPhys at 16.
function parseMemoryStatus(buf) {
  if (!buf || buf.length < 24) return null;
  const total = Number(buf.readBigUInt64LE(8));
  const avail = Number(buf.readBigUInt64LE(16));
  if (!total || avail > total) return null;
  return {
    ramTotalMB: Math.round(total / MB),
    ramUsedMB: Math.round((total - avail) / MB),
    ramPercent: clampPercent(buf.readUInt32LE(4)),
  };
}

// CPU busy % between two cumulative samples {idle, total} (same units).
// Null when there is no usable interval yet (first sample, no time
// passed, counters went backwards).
function cpuPercentBetween(prev, cur) {
  if (!prev || !cur) return null;
  const total = cur.total - prev.total;
  const idle = cur.idle - prev.idle;
  if (!(total > 0) || idle < 0 || idle > total) return null;
  return clampPercent((1 - idle / total) * 100);
}

function isStuck({ ramPercent, cpuPercent, cpuSamples = 0 } = {}) {
  if (ramPercent != null && ramPercent >= RAM_STUCK_PERCENT) return true;
  return (
    cpuPercent != null &&
    cpuPercent >= CPU_STUCK_PERCENT &&
    cpuSamples >= CPU_STUCK_SAMPLES
  );
}

// Group raw processes [{name, ramMB}] into apps: same exe (any case,
// with or without path/.exe) merges, RAM sums, biggest first.
function groupApps(list, limit = TOP_APPS) {
  const byName = new Map();
  for (const item of list || []) {
    const name = String(item?.name || "")
      .split(/[\\/]/)
      .at(-1)
      .trim()
      .replace(/\.exe$/i, "");
    const ramMB = Number(item?.ramMB);
    if (!name || !Number.isFinite(ramMB) || ramMB < 0) continue;
    const key = name.toLowerCase();
    const app = byName.get(key) || { name, ramMB: 0, processes: 0 };
    app.ramMB += ramMB;
    app.processes += 1;
    byName.set(key, app);
  }
  return [...byName.values()]
    .map((app) => ({ ...app, ramMB: Math.round(app.ramMB) }))
    .sort((a, b) => b.ramMB - a.ramMB || a.name.localeCompare(b.name))
    .slice(0, limit);
}

// --- Win32 layer (koffi, same pattern as windows-nav.js) ---
// Loaded lazily and once; any failure leaves api null and callers use
// the os fallback. Never throws.
let api;
let apiTried = false;
function win32() {
  if (apiTried) return api;
  apiTried = true;
  if (process.platform !== "win32") return null;
  try {
    const ffi = require("koffi");
    const kernel = ffi.load("kernel32.dll");
    const psapi = ffi.load("psapi.dll");
    api = {
      memory: kernel.func("int GlobalMemoryStatusEx(void *)"),
      systemTimes: kernel.func("int GetSystemTimes(void *, void *, void *)"),
      power: kernel.func("int GetSystemPowerStatus(void *)"),
      enumProcesses: psapi.func(
        "int EnumProcesses(void *, uint32_t, _Out_ uint32_t *)",
      ),
      processMemory: psapi.func(
        "int GetProcessMemoryInfo(void *, void *, uint32_t)",
      ),
      open: kernel.func("void *OpenProcess(uint32_t, int, uint32_t)"),
      closeHandle: kernel.func("int CloseHandle(void *)"),
      image: kernel.func(
        "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
      ),
    };
  } catch {
    api = null;
  }
  return api;
}

function winMemory(w) {
  const buf = Buffer.alloc(64);
  buf.writeUInt32LE(64, 0); // dwLength must be set before the call
  return w.memory(buf) ? parseMemoryStatus(buf) : null;
}

function osMemory() {
  const total = os.totalmem();
  const used = total - os.freemem();
  return {
    ramTotalMB: Math.round(total / MB),
    ramUsedMB: Math.round(used / MB),
    ramPercent: total ? clampPercent((used / total) * 100) : null,
  };
}

// Cumulative CPU counters. Win32 FILETIMEs are 100ns ticks and kernel
// time already includes idle, so total = kernel + user. The os
// fallback sums per-core times (ms); only deltas matter, units cancel.
function cpuSample(w) {
  if (w) {
    const idle = Buffer.alloc(8);
    const kernel = Buffer.alloc(8);
    const user = Buffer.alloc(8);
    if (w.systemTimes(idle, kernel, user)) {
      const idleTicks = Number(idle.readBigUInt64LE(0));
      const total =
        Number(kernel.readBigUInt64LE(0)) + Number(user.readBigUInt64LE(0));
      if (total > 0) return { idle: idleTicks, total };
    }
  }
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, n) => sum + n, 0);
  }
  return total > 0 ? { idle, total } : null;
}

let prevCpu = null;
let lastCpuPercent = null;
let cpuHighSamples = 0;

function status() {
  const w = win32();
  let memory = null;
  let power = { batteryPercent: null, charging: null };
  try {
    if (w) memory = winMemory(w);
  } catch {
    memory = null;
  }
  try {
    if (w) {
      const buf = Buffer.alloc(12);
      if (w.power(buf)) power = parsePowerStatus(buf);
    }
  } catch {
    // battery stays unknown
  }
  if (!memory) memory = osMemory();

  let sample = null;
  try {
    sample = cpuSample(w);
  } catch {
    sample = null;
  }
  const cpuPercent = cpuPercentBetween(prevCpu, sample);
  if (cpuPercent != null) {
    prevCpu = sample;
    lastCpuPercent = cpuPercent;
  } else if (!prevCpu) {
    prevCpu = sample; // first sample: cpuPercent stays null this call
  }
  // Too-close calls keep the last real value instead of flashing null.
  const cpu = cpuPercent ?? lastCpuPercent;
  // Only fresh samples move the streak; a stale value repeated by
  // too-close calls must not fake "sustained".
  if (cpuPercent != null)
    cpuHighSamples = cpuPercent >= CPU_STUCK_PERCENT ? cpuHighSamples + 1 : 0;

  return {
    ...memory,
    cpuPercent: cpu,
    batteryPercent: power.batteryPercent,
    charging: power.charging,
    uptimeSec: Math.floor(os.uptime()),
    stuck: isStuck({
      ramPercent: memory.ramPercent,
      cpuPercent: cpu,
      cpuSamples: cpuHighSamples,
    }),
    foreground: null, // filled by windows-nav in the caller, not here
  };
}

// --- Running apps (Windows only; [] elsewhere) ---

function processIds(w) {
  for (let capacity = 4096; capacity <= 65536; capacity *= 2) {
    const buf = Buffer.alloc(capacity * 4);
    const returned = [0];
    if (!w.enumProcesses(buf, buf.length, returned)) return [];
    if (returned[0] < buf.length) {
      const ids = [];
      for (let offset = 0; offset + 4 <= returned[0]; offset += 4)
        ids.push(buf.readUInt32LE(offset));
      return ids;
    }
    // Buffer was exactly full: there may be more, retry bigger.
  }
  return [];
}

// PROCESS_MEMORY_COUNTERS: cb, PageFaultCount, then SIZE_T fields;
// WorkingSetSize is the second one. 64-bit: 72 bytes, offset 16.
// 32-bit: 40 bytes, offset 12.
const IS_64 = ["x64", "arm64"].includes(process.arch);
const PMC_SIZE = IS_64 ? 72 : 40;
const WORKING_SET_OFFSET = IS_64 ? 16 : 12;
// PROCESS_QUERY_INFORMATION | PROCESS_VM_READ (what
// GetProcessMemoryInfo asks for); limited-information as a fallback.
const PROCESS_ACCESS = [0x0400 | 0x0010, 0x1000];

function processApp(w, pid) {
  let proc = null;
  for (const access of PROCESS_ACCESS) {
    proc = w.open(access, 0, pid);
    if (proc) break;
  }
  if (!proc) return null; // protected/system process: skip, not an error
  try {
    const counters = Buffer.alloc(PMC_SIZE);
    counters.writeUInt32LE(PMC_SIZE, 0);
    if (!w.processMemory(proc, counters, PMC_SIZE)) return null;
    const workingSet = IS_64
      ? Number(counters.readBigUInt64LE(WORKING_SET_OFFSET))
      : counters.readUInt32LE(WORKING_SET_OFFSET);
    const nameBuf = Buffer.alloc(2048);
    const size = [1024];
    if (!w.image(proc, 0, nameBuf, size)) return null;
    const name = nameBuf.toString("utf16le", 0, size[0] * 2);
    return name ? { name, ramMB: workingSet / MB } : null;
  } finally {
    w.closeHandle(proc);
  }
}

function runningApps() {
  const w = win32();
  if (!w) return [];
  try {
    const raw = [];
    for (const pid of processIds(w)) {
      if (!pid) continue;
      try {
        const app = processApp(w, pid);
        if (app) raw.push(app);
      } catch {
        // One bad process must not lose the whole list.
      }
    }
    return groupApps(raw);
  } catch {
    return [];
  }
}

module.exports = {
  status,
  runningApps,
  groupApps,
  isStuck,
  parsePowerStatus,
  parseMemoryStatus,
  cpuPercentBetween,
};
