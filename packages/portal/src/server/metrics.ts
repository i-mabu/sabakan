// ------------------------------------------------------------
// システムメトリクス。1 秒サンプラ + 約 3 秒窓レート (現行 portal_metrics.py の方式を移植)。
// /proc が読めない環境でも例外にせず null / 空で劣化動作する。
// ------------------------------------------------------------
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { cpus, hostname, loadavg } from "node:os";
import type { ProcessInfo, SystemStatus } from "../shared/types";
import { VERSION, type PortalConfig } from "./config";
import { runCommand } from "./exec";

export interface MetricSample {
  ts: number;
  cpuPct: number | null;
  memPct: number | null;
  diskPct: number | null;
  rxRate: number | null;
  txRate: number | null;
  load1: number | null;
}

interface CounterSample { ts: number; idle: number; total: number; rx: number; tx: number }

export function parseCpuTimes(text: string): { idle: number; total: number } | null {
  const line = text.split("\n")[0] ?? "";
  const fields = line.trim().split(/\s+/);
  if (fields[0] !== "cpu") return null;
  const values = fields.slice(1).map(Number);
  if (values.length < 4 || values.some(Number.isNaN)) return null;
  return { idle: values[3]! + (values[4] ?? 0), total: values.reduce((a, b) => a + b, 0) };
}

export function parseNetDev(text: string): { rx: number; tx: number } {
  let rx = 0, tx = 0;
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (name === "lo") continue;
    const nums = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    if (nums.length >= 9 && !Number.isNaN(nums[0]) && !Number.isNaN(nums[8])) {
      rx += nums[0]!; tx += nums[8]!;
    }
  }
  return { rx, tx };
}

export function parseMeminfo(text: string): Record<string, number> {
  const mem: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^(\w+):\s+(\d+)/);
    if (m) mem[m[1]!] = Number(m[2]) * 1024;
  }
  return mem;
}

export function parsePs(text: string, limit = 12): ProcessInfo[] {
  const procs: ProcessInfo[] = [];
  for (const line of text.split("\n").slice(1)) {
    if (procs.length >= limit) break;
    const tail = line.trim().match(/^(.*?)\s+([\d.]+)\s+([\d.]+)\s+(\d+)$/);
    if (!tail) continue;
    const head = tail[1]!.match(/^(\d+)\s+(.+)$/);
    if (!head) continue;
    procs.push({
      pid: Number(head[1]), name: head[2]!.trim(),
      cpu: Number(tail[2]), mem: Number(tail[3]), rss: Number(tail[4]) * 1024,
    });
  }
  return procs;
}

function readProc(path: string): string | null {
  try { return readFileSync(path, "utf-8"); } catch { return null; }
}
const round1 = (n: number) => Math.round(n * 10) / 10;

export class MetricsSampler {
  private samples: CounterSample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  onSample: ((s: MetricSample) => void) | null = null;

  constructor(private config: PortalConfig) {}

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    try {
      this.takeSample();
      this.onSample?.(this.snapshot());
    } catch (e) {
      console.error("[portal] sampler error:", e);
    }
  }

  takeSample(now = Date.now()): void {
    const cpuText = readProc("/proc/stat");
    const cpu = cpuText ? parseCpuTimes(cpuText) : null;
    const netText = readProc("/proc/net/dev");
    const net = netText ? parseNetDev(netText) : { rx: 0, tx: 0 };
    this.samples.push({ ts: now, idle: cpu?.idle ?? 0, total: cpu?.total ?? 0, rx: net.rx, tx: net.tx });
    // ---------------------
    // 直近 4 件 = 約 3 秒窓
    // ---------------------
    if (this.samples.length > 4) this.samples.shift();
  }

  rates(): { cpuPct: number | null; rxRate: number | null; txRate: number | null } {
    if (this.samples.length < 2) return { cpuPct: null, rxRate: null, txRate: null };
    const a = this.samples[0]!, b = this.samples[this.samples.length - 1]!;
    const totalDiff = b.total - a.total;
    const cpuPct = totalDiff > 0 ? round1(100 * (1 - (b.idle - a.idle) / totalDiff)) : null;
    const span = (b.ts - a.ts) / 1000;
    return {
      cpuPct,
      rxRate: span > 0 ? Math.max(0, Math.round((b.rx - a.rx) / span)) : null,
      txRate: span > 0 ? Math.max(0, Math.round((b.tx - a.tx) / span)) : null,
    };
  }

  private memInfo() {
    const text = readProc("/proc/meminfo");
    const mem = text ? parseMeminfo(text) : {};
    const total = mem.MemTotal ?? 0;
    const available = mem.MemAvailable ?? 0;
    const swapTotal = mem.SwapTotal ?? 0;
    const swapFree = mem.SwapFree ?? 0;
    return {
      mem: {
        total, available, used: total - available, free: mem.MemFree ?? 0,
        pct: total ? round1((100 * (total - available)) / total) : null,
      },
      swap: {
        total: swapTotal, free: swapFree, used: swapTotal - swapFree,
        pct: swapTotal ? round1((100 * (swapTotal - swapFree)) / swapTotal) : 0,
      },
    };
  }

  private diskInfo() {
    const path = existsSync(this.config.root) ? this.config.root : "/";
    try {
      const st = statfsSync(path);
      const total = st.blocks * st.bsize;
      const free = st.bfree * st.bsize;
      const used = total - free;
      return { path, total, used, free, pct: total ? round1((100 * used) / total) : null };
    } catch {
      return { path, total: 0, used: 0, free: 0, pct: null };
    }
  }

  snapshot(now = Date.now()): MetricSample {
    const r = this.rates();
    const { mem } = this.memInfo();
    const disk = this.diskInfo();
    let load1: number | null = null;
    // ------------------
    // ignore
    // ------------------
    try { load1 = loadavg()[0] ?? null; } catch { }
    return { ts: now, cpuPct: r.cpuPct, memPct: mem.pct, diskPct: disk.pct, rxRate: r.rxRate, txRate: r.txRate, load1 };
  }

  async status(): Promise<SystemStatus> {
    const r = this.rates();
    const netText = readProc("/proc/net/dev");
    const net = netText ? parseNetDev(netText) : { rx: 0, tx: 0 };
    const { mem, swap } = this.memInfo();
    const uptimeText = readProc("/proc/uptime");
    const uptimeSec = uptimeText ? Number(uptimeText.split(/\s+/)[0]) || 0 : 0;
    let load: [number, number, number] = [0, 0, 0];
    // ------------------
    // ignore
    // ------------------
    try { const l = loadavg(); load = [l[0] ?? 0, l[1] ?? 0, l[2] ?? 0]; } catch { }

    let processes: ProcessInfo[] = [];
    const ps = await runCommand(["ps", "-eo", "pid,comm,%cpu,%mem,rss", "--sort=-%cpu"], { timeoutMs: 5000 });
    if (ps.stdout) processes = parsePs(ps.stdout, 12);

    return {
      version: VERSION,
      hostname: hostname(),
      hostName: this.config.name,
      time: Date.now(),
      cpuPct: r.cpuPct,
      cpuCores: cpus().length,
      load,
      uptimeSec,
      mem,
      swap,
      disk: this.diskInfo(),
      net: { rxTotal: net.rx, txTotal: net.tx, rxRate: r.rxRate, txRate: r.txRate },
      processes,
    };
  }
}
