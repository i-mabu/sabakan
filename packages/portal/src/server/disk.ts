// ------------------------------------------------------------
// ディスク内訳: マウント別使用率・inode と、大きなディレクトリ Top。
// 走査は手動実行 + キャッシュのみ (定期走査はしない)。対象は設定 disk.paths
// 配下に限定し、タイムアウト・件数上限・同一ファイルシステム内のみで打ち切る。
// ------------------------------------------------------------
import { lstatSync, readdirSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { DiskResponse, DiskScanResult, MountInfo } from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";

const PSEUDO_FS = new Set([
  "proc", "sysfs", "devpts", "devtmpfs", "cgroup", "cgroup2", "mqueue",
  "debugfs", "tracefs", "securityfs", "pstore", "bpf", "configfs", "fusectl",
  "hugetlbfs", "autofs", "binfmt_misc", "ramfs", "nsfs", "efivarfs",
]);
const MAX_ENTRIES = 300_000;
const TOP_DIRS = 20;

export interface MountEntry { device: string; mountPoint: string; fsType: string }

// --------------------------------------------------------
// /proc/mounts の解析 (空白は \040 等のエスケープを戻す)。
// --------------------------------------------------------
export function parseMounts(text: string): MountEntry[] {
  const unescape = (s: string) => s.replace(/\\(040|011|012|134)/g, (m) =>
    m === "\\040" ? " " : m === "\\011" ? "\t" : m === "\\012" ? "\n" : "\\");
  const out: MountEntry[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const [device, mountPoint, fsType] = parts as [string, string, string];
    if (PSEUDO_FS.has(fsType)) continue;
    out.push({ device: unescape(device), mountPoint: unescape(mountPoint), fsType });
  }
  return out;
}

export function usagePct(used: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.round((1000 * used) / total) / 10;
}

export function mountInfos(mountsText?: string): MountInfo[] {
  let text = mountsText;
  if (text === undefined) {
    try { text = readFileSync("/proc/mounts", "utf-8"); } catch { return []; }
  }
  const seen = new Set<string>();
  const infos: MountInfo[] = [];
  for (const m of parseMounts(text)) {
    if (seen.has(m.mountPoint)) continue;
    seen.add(m.mountPoint);
    try {
      const st = statfsSync(m.mountPoint);
      const total = st.blocks * st.bsize;
      const free = st.bavail * st.bsize;
      const used = Math.max(0, total - st.bfree * st.bsize);
      const inodesTotal = st.files;
      const inodesFree = st.ffree;
      const inodesUsed = inodesTotal > 0 ? Math.max(0, inodesTotal - inodesFree) : 0;
      infos.push({
        mountPoint: m.mountPoint, fsType: m.fsType, device: m.device,
        total, used, free, pct: usagePct(used, total),
        inodesTotal, inodesUsed, inodesFree, inodePct: usagePct(inodesUsed, inodesTotal),
      });
    // --------------------------
    // 読めないマウントは出さない
    // --------------------------
    } catch { }
  }
  return infos.sort((a, b) => a.mountPoint.localeCompare(b.mountPoint));
}

// ----------------------------------------------
// 走査対象が許可パス配下か検証して実パスを返す。
// ----------------------------------------------
export function resolveScanPath(config: PortalConfig, requested: string | null): string {
  const allowed = config.disk.paths;
  const target = requested ? resolve(requested) : allowed[0]!;
  let real: string;
  try { real = realpathSync(target); }
  catch { throw new HttpError(404, `走査対象がありません: ${target}`); }
  if (!statSync(real).isDirectory()) throw new HttpError(400, "走査対象はディレクトリが必要です");
  const ok = allowed.some((base) => {
    let baseReal: string;
    try { baseReal = realpathSync(base); } catch { baseReal = resolve(base); }
    return real === baseReal || real.startsWith(baseReal + sep);
  });
  if (!ok) throw new HttpError(403, "設定 disk.paths の範囲外は走査できません");
  return real;
}

// ------------------------------------------------------------
// ディレクトリ走査 (同期・上限付き)。symlink は辿らず、別デバイスの
// マウントへは降りない。タイムアウト/件数上限で truncated=true にして返す。
// ------------------------------------------------------------
export function scanDirectory(
  root: string, opts: { timeoutMs: number; maxEntries?: number; topN?: number; now?: () => number },
): DiskScanResult {
  const started = (opts.now ?? Date.now)();
  const deadline = started + opts.timeoutMs;
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  const dirBytes = new Map<string, number>();
  const errors: string[] = [];
  let totalBytes = 0, fileCount = 0, dirCount = 0, entries = 0, truncated = false;
  let rootDev: number | null = null;
  // ------------------
  // 下でエラーになる
  // ------------------
  try { rootDev = statSync(root).dev; } catch { }

  const stack: string[] = [root];
  while (stack.length > 0) {
    if (entries >= maxEntries || Date.now() > deadline) { truncated = true; break; }
    const dir = stack.pop()!;
    dirCount++;
    let names: string[];
    try { names = readdirSync(dir); }
    catch (e) {
      if (errors.length < 20) errors.push(`${dir}: ${e instanceof Error ? e.message : e}`);
      continue;
    }
    for (const name of names) {
      if (++entries >= maxEntries) { truncated = true; break; }
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
        // ------------------
        // symlink は辿らない
        // ------------------
        if (st.isSymbolicLink()) continue;
      } catch { continue; }
      if (st.isDirectory()) {
        // --------------------
        // 別マウントへ降りない
        // --------------------
        if (rootDev !== null && st.dev !== rootDev) continue;
        stack.push(path);
      } else if (st.isFile()) {
        fileCount++;
        totalBytes += st.size;
        // ----------------------------------------
        // 祖先ディレクトリすべてに加算 (root まで)
        // ----------------------------------------
        let cur = dir;
        for (;;) {
          dirBytes.set(cur, (dirBytes.get(cur) ?? 0) + st.size);
          if (cur === root) break;
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }
  }
  const topDirs = [...dirBytes.entries()]
    .filter(([p]) => p !== root)
    .sort((a, b) => b[1] - a[1])
    .slice(0, opts.topN ?? TOP_DIRS)
    .map(([path, bytes]) => ({ path, bytes }));
  return {
    path: root, scannedAt: started, durationMs: Date.now() - started,
    totalBytes, fileCount, dirCount, truncated, topDirs, errors,
  };
}

// -------------------------------------------------------
// 走査結果キャッシュ (パス単位)。手動実行でのみ更新する。
// -------------------------------------------------------
const scanCache = new Map<string, DiskScanResult>();
const inflight = new Map<string, Promise<DiskScanResult>>();

export function cachedScan(config: PortalConfig, path: string | null): DiskScanResult | null {
  const key = path ?? config.disk.paths[0]!;
  const hit = scanCache.get(key) ?? [...scanCache.values()].find((s) => s.path === key);
  if (!hit) return null;
  if (Date.now() - hit.scannedAt > config.disk.cacheTtlSec * 1000) return null;
  return hit;
}

export async function runDiskScan(
  config: PortalConfig, requested: string | null, force = false,
): Promise<{ scan: DiskScanResult; cached: boolean }> {
  const target = resolveScanPath(config, requested);
  if (!force) {
    const hit = cachedScan(config, target);
    if (hit) return { scan: hit, cached: true };
  }
  const existing = inflight.get(target);
  if (existing) return { scan: await existing, cached: false };
  // ------------------------------------------------------------
  // 同期走査でイベントループを塞ぎすぎないよう、開始だけ次 tick へ譲る
  // ------------------------------------------------------------
  const job = (async () => {
    await new Promise<void>((r) => setImmediate(r));
    const result = scanDirectory(target, { timeoutMs: config.disk.timeoutMs });
    scanCache.set(target, result);
    return result;
  })();
  inflight.set(target, job);
  try {
    return { scan: await job, cached: false };
  } finally {
    inflight.delete(target);
  }
}

export function diskOverview(config: PortalConfig, path: string | null): DiskResponse {
  const scan = cachedScan(config, path);
  return {
    mounts: mountInfos(),
    scanPaths: config.disk.paths,
    cacheTtlSec: config.disk.cacheTtlSec,
    scan,
    scanCached: scan !== null,
  };
}
