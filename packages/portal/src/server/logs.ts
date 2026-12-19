// ------------------------------------------------------------
// ログビューア: pm2 / journal / /var/log 直下ファイル (現行仕様を移植)。
// ------------------------------------------------------------
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { LogSource, LogTailResponse } from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { runCommand, which } from "./exec";
import { getPm2Apps, SELF_UNITS } from "./services";

export const LOG_MAX_LINES = 2000;
const VAR_LOG = "/var/log";

export async function logSources(config: PortalConfig): Promise<{ sources: LogSource[] }> {
  const sources: LogSource[] = [];
  const apps = (await getPm2Apps()) ?? [];
  for (const app of apps) {
    const name = app.name ?? "?";
    if (app.pm2_env?.pm_out_log_path) sources.push({ id: `pm2:${name}:out`, name: `${name} (標準)`, kind: "pm2" });
    if (app.pm2_env?.pm_err_log_path) sources.push({ id: `pm2:${name}:err`, name: `${name} (エラー)`, kind: "pm2" });
  }
  if (which("systemctl")) {
    const units = [...new Set([...config.services, ...SELF_UNITS])];
    const exists = await Promise.all(units.map(async (unit) => {
      const res = await runCommand(["systemctl", "show", unit, "-p", "LoadState", "--no-pager"], { timeoutMs: 5000 });
      return res.stdout && !res.stdout.includes("not-found") ? unit : null;
    }));
    for (const unit of exists) {
      if (unit) sources.push({ id: `journal:${unit}`, name: `${unit} (journal)`, kind: "journal" });
    }
  }
  let names: string[] = [];
  // ------------------
  // 無ければ空
  // ------------------
  try { names = readdirSync(VAR_LOG).sort(); } catch { }
  for (const fn of names) {
    if (!fn.endsWith(".log") && fn !== "syslog") continue;
    const full = join(VAR_LOG, fn);
    try {
      if (statSync(full).isFile() && isVarLogFile(full)) {
        sources.push({ id: `file:${full}`, name: full, kind: "file" });
      }
    // ----------------------
    // 読めないものは出さない
    // ----------------------
    } catch { }
  }
  // ------------------------------------------------------------
  // 自己監視 (guard) ログ: 設定済みの場合のみ。パスは設定値のみを使い入力からは受けない
  // ------------------------------------------------------------
  const guardDir = config.guard.stateDir ?? config.guard.dryRunStateDir;
  if (guardDir) {
    if (existsSync(join(guardDir, "events.jsonl"))) {
      sources.push({ id: "guard:events", name: "guard イベント", kind: "guard" });
    }
    if (existsSync(join(guardDir, "guard.log"))) {
      sources.push({ id: "guard:log", name: "guard ログ", kind: "guard" });
    }
  }
  return { sources };
}

// ----------------------------------------------------------
// guard ログの実ファイルパス (設定由来のみ)。対象外は null。
// ----------------------------------------------------------
export function guardLogPath(config: PortalConfig, whichLog: string): string | null {
  const dir = config.guard.stateDir ?? config.guard.dryRunStateDir;
  if (!dir) return null;
  if (whichLog === "events") return join(dir, "events.jsonl");
  if (whichLog === "log") return join(dir, "guard.log");
  return null;
}

// ------------------------------------------------------------
// /var/log 直下の実ファイルか (symlink で外へ出るものは拒否)。
// ------------------------------------------------------------
function isVarLogFile(path: string): boolean {
  try {
    const real = realpathSync(path);
    return dirname(real) === realpathSync(VAR_LOG) &&
      (basename(real).endsWith(".log") || basename(real) === "syslog");
  } catch {
    return false;
  }
}

export function readLastLines(path: string, n: number): string[] {
  const fd = openSync(path, "r");
  try {
    let pos = statSync(path).size;
    let data = Buffer.alloc(0);
    let newlines = 0;
    while (pos > 0 && newlines <= n) {
      const step = Math.min(65536, pos);
      pos -= step;
      const chunk = Buffer.alloc(step);
      readSync(fd, chunk, 0, step, pos);
      data = Buffer.concat([chunk, data]);
      newlines = 0;
      for (const b of data) if (b === 0x0a) newlines++;
      if (data.length > 16 * 1024 * 1024) break;
    }
    return data.toString("utf-8").split("\n").filter((l, i, a) => !(i === a.length - 1 && l === "")).slice(-n);
  } finally {
    closeSync(fd);
  }
}

export async function logTail(
  config: PortalConfig, sourceId: string, linesRaw: string | null, q: string | null,
): Promise<LogTailResponse> {
  const parsed = Number(linesRaw ?? 200);
  const n = Math.max(1, Math.min(LOG_MAX_LINES, Number.isFinite(parsed) ? Math.floor(parsed) : 200));
  // ----------------------------------
  // q フィルタ時は多めに読んでから絞る
  // ----------------------------------
  const fetchN = q ? LOG_MAX_LINES : n;
  const colon = sourceId.indexOf(":");
  const kind = colon >= 0 ? sourceId.slice(0, colon) : "";
  const rest = colon >= 0 ? sourceId.slice(colon + 1) : "";
  let lines: string[];

  if (kind === "pm2") {
    const sep = rest.lastIndexOf(":");
    const name = rest.slice(0, sep), whichLog = rest.slice(sep + 1);
    const apps = (await getPm2Apps()) ?? [];
    const app = apps.find((a) => a.name === name);
    const path = whichLog === "out" ? app?.pm2_env?.pm_out_log_path : app?.pm2_env?.pm_err_log_path;
    if (!path) throw new HttpError(404, "ログが見つかりません");
    lines = readLastLines(path, fetchN);
  } else if (kind === "journal") {
    if (![...config.services, ...SELF_UNITS].includes(rest)) throw new HttpError(400, "対象外のユニットです");
    const res = await runCommand(
      ["journalctl", "-u", rest, "-n", String(fetchN), "--no-pager", "-o", "short-iso"],
      { timeoutMs: 10_000 },
    );
    lines = (res.stdout || res.stderr).split("\n").filter(Boolean).slice(-fetchN);
  } else if (kind === "guard") {
    const path = guardLogPath(config, rest);
    if (!path || !existsSync(path)) throw new HttpError(404, "ログが見つかりません");
    lines = readLastLines(path, fetchN);
  } else if (kind === "file") {
    if (dirname(rest) !== VAR_LOG || !isVarLogFile(rest)) throw new HttpError(400, "対象外のファイルです");
    lines = readLastLines(rest, fetchN);
  } else {
    throw new HttpError(400, "不明なログ種別です");
  }
  if (q) lines = lines.filter((l) => l.includes(q));
  return { source: sourceId, lines: lines.slice(-n) };
}
