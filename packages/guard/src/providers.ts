// ------------------------------------------------------------
// 外部コマンド・ファイルシステムへのアクセス層。
// 取得失敗は例外ではなく { ok: false } として返し、
// 「取得失敗 (unknown)」と「正常 / 異常」を呼び出し側で区別できるようにする。
// ------------------------------------------------------------
import { existsSync, readFileSync, statSync, statfsSync, truncateSync, openSync, readSync, writeSync, closeSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (cmd: string[], timeoutMs: number) => Promise<RunResult>;

export function makeRunner(env: Record<string, string | undefined> = process.env): Runner {
  const binDir = (env.SABAKAN_GUARD_BIN_DIR ?? env.GUARD_BIN_DIR);
  const path = binDir ? `${binDir}:${env.PATH ?? ""}` : env.PATH;
  return async (cmd, timeoutMs) => {
    try {
      const proc = Bun.spawn(cmd, {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...env, PATH: path },
      });
      const timer = setTimeout(() => {
        try {
          proc.kill(9);
        } catch {
          // ------------------
          // 終了済み
          // ------------------
        }
      }, timeoutMs);
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { code, stdout, stderr };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { code: 127, stdout: "", stderr: (e as Error).message };
    }
  };
}

export type Probe<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Pm2Process {
  name: string;
  status: string;
  pid?: number;
  uptimeMs?: number;
  restartCount?: number;
}

export function parsePm2List(stdout: string): Probe<Pm2Process[]> {
  try {
    const raw = JSON.parse(stdout) as unknown;
    if (!Array.isArray(raw)) return { ok: false, error: "pm2 jlist の出力が配列ではありません" };
    const procs: Pm2Process[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      const env = (typeof r.pm2_env === "object" && r.pm2_env !== null ? r.pm2_env : {}) as Record<
        string,
        unknown
      >;
      if (typeof r.name !== "string") continue;
      procs.push({
        name: r.name,
        status: typeof env.status === "string" ? env.status : "unknown",
        pid: typeof r.pid === "number" && r.pid > 0 ? r.pid : undefined,
        uptimeMs: typeof env.pm_uptime === "number" ? env.pm_uptime : undefined,
        restartCount: typeof env.restart_time === "number" ? env.restart_time : undefined,
      });
    }
    return { ok: true, value: procs };
  } catch (e) {
    return { ok: false, error: `pm2 jlist の JSON 解析に失敗: ${(e as Error).message}` };
  }
}

// ------------------------------------------------------------
// ss -tnp の出力から pid -> 確立済み接続のリモートポート一覧を作る。
//
// `ss -tnp state established` の出力には State 列が無く
// 「Recv-Q Send-Q Local Peer Process」になる環境がある一方、
// 状態フィルタ無しの `ss -tnp` では先頭に State 列 (ESTAB 等) が付く。
// 両形式に対応し、State 列がある場合は ESTAB 以外を除外する。
// ------------------------------------------------------------
export function parseSs(stdout: string): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    let peer: string;
    if (/^\d+$/.test(cols[0])) {
      // ----------------------------------------------
      // State 列なし: Recv-Q Send-Q Local Peer Process
      // ----------------------------------------------
      peer = cols[3] ?? "";
    } else if (cols[0] === "ESTAB") {
      // ----------------------------------------------------
      // State 列あり: State Recv-Q Send-Q Local Peer Process
      // ----------------------------------------------------
      peer = cols[4] ?? "";
    } else {
      // ------------------------------------------------
      // ヘッダ行や ESTAB 以外の状態 (LISTEN 等) は対象外
      // ------------------------------------------------
      continue;
    }
    const portMatch = peer.match(/:(\d+)$/);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    // ------------------------------------------------------------
    // users:(("name",pid=1234,fd=10),("name",pid=5678,fd=11)) の全 pid が対象
    // ------------------------------------------------------------
    for (const pidMatch of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(pidMatch[1]);
      const arr = map.get(pid) ?? [];
      arr.push(port);
      map.set(pid, arr);
    }
  }
  return map;
}

export interface ResourceUsage {
  diskUsedPct?: number;
  memAvailablePct?: number;
  swapUsedPct?: number;
}

export interface CertificateInfo {
  // -------------------
  // 有効期限 (epoch ms)
  // -------------------
  notAfter: number;
  // -----------------------------------
  // 有効開始 (epoch ms、取得できた場合)
  // -----------------------------------
  notBefore?: number;
  subject?: string;
  issuer?: string;
}

// ------------------------------------------------------------
// PEM (複数証明書の場合は最も早く切れるもの) から期限を取り出す。
// ------------------------------------------------------------
export function certificateFromPem(pem: string): Probe<CertificateInfo> {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks?.length) return { ok: false, error: "PEM 形式の証明書が見つかりません" };
  let best: CertificateInfo | undefined;
  for (const block of blocks) {
    try {
      const cert = new X509Certificate(block);
      const notAfter = Date.parse(cert.validTo);
      if (!Number.isFinite(notAfter)) continue;
      const info: CertificateInfo = {
        notAfter,
        notBefore: Number.isFinite(Date.parse(cert.validFrom)) ? Date.parse(cert.validFrom) : undefined,
        subject: cert.subject.replace(/\n/g, ", "),
        issuer: cert.issuer.replace(/\n/g, ", "),
      };
      if (!best || info.notAfter < best.notAfter) best = info;
    } catch {
      // ----------------------------
      // 解析できないブロックは飛ばす
      // ----------------------------
    }
  }
  return best ? { ok: true, value: best } : { ok: false, error: "証明書を解析できません" };
}

export interface InodeUsage {
  usedPct: number;
  used: number;
  total: number;
  free: number;
}

export interface ListeningPort {
  protocol: "tcp" | "udp";
  address: string;
  port: number;
  process?: string;
  pid?: number;
}

// ------------------------------------------------------------
// ss の待ち受け一覧出力を解析する。
// 形式の揺れに対応する:
// - `ss -tlnp`:        State Recv-Q Send-Q Local Peer Process
// - `ss -tulnp`:       Netid State Recv-Q Send-Q Local Peer Process
// - 状態フィルタ付き:  Recv-Q Send-Q Local Peer Process (State 列なし)
// - UDP は State が UNCONN になる
// ------------------------------------------------------------
export function parseListeningPorts(
  stdout: string,
  defaultProtocol: "tcp" | "udp" = "tcp",
): ListeningPort[] {
  const out: ListeningPort[] = [];
  for (const line of stdout.split("\n")) {
    let cols = line.trim().split(/\s+/).filter(Boolean);
    if (cols.length < 4) continue;
    let protocol = defaultProtocol;
    if (cols[0] === "tcp" || cols[0] === "udp" || cols[0] === "tcp6" || cols[0] === "udp6") {
      protocol = cols[0].startsWith("udp") ? "udp" : "tcp";
      cols = cols.slice(1);
    }
    if (cols[0] === "LISTEN" || cols[0] === "UNCONN") {
      cols = cols.slice(1);
    } else if (!/^\d+$/.test(cols[0])) {
      // ------------------
      // ヘッダ行など
      // ------------------
      continue;
    }
    // -----------------------------------------
    // ここから Recv-Q Send-Q Local Peer Process
    // -----------------------------------------
    const local = cols[2] ?? "";
    const m = local.match(/^(.*):(\d+)$/);
    if (!m) continue;
    const port = Number(m[2]);
    if (port < 1 || port > 65535) continue;
    const procMatch = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
    out.push({
      protocol,
      address: m[1],
      port,
      process: procMatch?.[1],
      pid: procMatch ? Number(procMatch[2]) : undefined,
    });
  }
  return out;
}

export interface SystemdTimerInfo {
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  // ---------------------
  // タイマー自体の Result
  // ---------------------
  result?: string;
  // -------------------
  // 起動先サービス unit
  // -------------------
  triggeredUnit?: string;
  // ---------------------------------------
  // 次回実行予定 (epoch ms、解析できた場合)
  // ---------------------------------------
  nextElapseAt?: number;
  nextElapseRaw?: string;
  // -----------------------------------
  // 最終起動 (epoch ms、解析できた場合)
  // -----------------------------------
  lastTriggerAt?: number;
  lastTriggerRaw?: string;
  // ----------------------------------------------------
  // 起動先サービスの最終 Result (success / exit-code 等)
  // ----------------------------------------------------
  lastResult?: string;
  lastExecStatus?: number;
  lastExecExitAt?: number;
}

// ------------------------------------------------------------
// `systemctl show unit1 unit2` の出力 (空行区切り、Id= を含む) を解析する。
// ------------------------------------------------------------
export function parseSystemctlShow(stdout: string): Map<string, Record<string, string>> {
  const map = new Map<string, Record<string, string>>();
  for (const block of stdout.split(/\n\s*\n/)) {
    const props: Record<string, string> = {};
    for (const line of block.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    if (props.Id) map.set(props.Id, props);
  }
  return map;
}

// ------------------------------------------------------------
// systemctl のタイムスタンプ文字列を epoch ms にする (解析できなければ undefined)。
// 形式: "n/a" / "0" / "@1700000000" / "Wed 2026-12-16 03:00:00 JST" / ISO 形式。
// 人間可読形式のタイムゾーン略称は実行環境のローカル時刻として解釈する
// (systemctl はローカル時刻で表示するため)。
// ------------------------------------------------------------
export function parseSystemdTimestamp(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s || s === "n/a" || s === "0") return undefined;
  const at = s.match(/^@(\d+)$/);
  if (at) return Number(at[1]) * 1000;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    // ----------------------------------------------
    // マイクロ秒 epoch と秒 epoch の両方を受け付ける
    // ----------------------------------------------
    return n > 1e15 ? Math.floor(n / 1000) : n > 1e12 ? n : n * 1000;
  }
  const human = s.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (human) {
    const t = new Date(`${human[1]}T${human[2]}`).getTime();
    return Number.isFinite(t) ? t : undefined;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

export interface Providers {
  pm2List(): Promise<Probe<Pm2Process[]>>;
  systemdActive(unit: string): Promise<Probe<boolean>>;
  establishedConnections(): Promise<Probe<Map<number, number[]>>>;
  resources(diskPath: string): Probe<ResourceUsage>;
  httpGet(url: string, timeoutMs: number): Promise<Probe<{ status: number; body: string }>>;
  fileSize(path: string): Probe<number>;
  restart(manager: "pm2" | "systemd", target: string): Promise<Probe<string>>;
  runCommand(command: string[], timeoutMs: number): Promise<Probe<{ code: number; output: string }>>;
  truncateFile(path: string, keepBytes: number): Probe<string>;
  certificateExpiry(opts: {
    host?: string;
    port?: number;
    serverName?: string;
    path?: string;
    timeoutMs: number;
  }): Promise<Probe<CertificateInfo>>;
  inodeUsage(path: string): Probe<InodeUsage>;
  listeningPorts(protocol: "tcp" | "udp" | "both"): Promise<Probe<ListeningPort[]>>;
  // ------------------------------------------------------------
  // units 未指定なら全タイマー。指定 unit が存在しない場合は loadState=not-found で返す
  // ------------------------------------------------------------
  systemdTimers(units?: string[]): Promise<Probe<SystemdTimerInfo[]>>;
}

export function makeProviders(
  runner: Runner,
  fetchFn: typeof fetch = fetch,
  commandTimeoutMs = 30_000,
): Providers {
  return {
    async pm2List() {
      const r = await runner(["pm2", "jlist"], commandTimeoutMs);
      if (r.code !== 0)
        return { ok: false, error: `pm2 jlist が失敗しました (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}` };
      return parsePm2List(r.stdout);
    },
    async systemdActive(unit) {
      const r = await runner(["systemctl", "is-active", unit], commandTimeoutMs);
      const out = r.stdout.trim();
      if (out === "active") return { ok: true, value: true };
      if (["inactive", "failed", "activating", "deactivating"].includes(out))
        return { ok: true, value: false };
      return {
        ok: false,
        error: `systemctl is-active ${unit} の結果を判定できません (exit ${r.code}): ${(out || r.stderr.trim()).slice(0, 200)}`,
      };
    },
    async establishedConnections() {
      const r = await runner(["ss", "-tnp", "state", "established"], commandTimeoutMs);
      if (r.code !== 0)
        return { ok: false, error: `ss が失敗しました (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}` };
      return { ok: true, value: parseSs(r.stdout) };
    },
    resources(diskPath) {
      const usage: ResourceUsage = {};
      try {
        const st = statfsSync(diskPath);
        const total = Number(st.blocks) * Number(st.bsize);
        const avail = Number(st.bavail) * Number(st.bsize);
        if (total > 0) usage.diskUsedPct = ((total - avail) / total) * 100;
      } catch (e) {
        return { ok: false, error: `ディスク使用率を取得できません (${diskPath}): ${(e as Error).message}` };
      }
      try {
        if (existsSync("/proc/meminfo")) {
          const mem = readFileSync("/proc/meminfo", "utf8");
          const get = (k: string) => {
            const m = mem.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"));
            return m ? Number(m[1]) : undefined;
          };
          const total = get("MemTotal");
          const avail = get("MemAvailable");
          if (total && avail !== undefined) usage.memAvailablePct = (avail / total) * 100;
          const swapTotal = get("SwapTotal");
          const swapFree = get("SwapFree");
          if (swapTotal !== undefined && swapFree !== undefined)
            usage.swapUsedPct = swapTotal === 0 ? 0 : ((swapTotal - swapFree) / swapTotal) * 100;
        }
      } catch (e) {
        return { ok: false, error: `メモリ情報を取得できません: ${(e as Error).message}` };
      }
      return { ok: true, value: usage };
    },
    async httpGet(url, timeoutMs) {
      try {
        const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
        const body = (await res.text()).slice(0, 64 * 1024);
        return { ok: true, value: { status: res.status, body } };
      } catch (e) {
        // ----------------------------------------------------------
        // 接続拒否・タイムアウトは「無応答」という観測結果として返す
        // ----------------------------------------------------------
        return { ok: true, value: { status: 0, body: (e as Error).message } };
      }
    },
    fileSize(path) {
      try {
        return { ok: true, value: statSync(path).size };
      } catch (e) {
        return { ok: false, error: `ファイルサイズを取得できません (${path}): ${(e as Error).message}` };
      }
    },
    async restart(manager, target) {
      const cmd = manager === "pm2" ? ["pm2", "restart", target] : ["systemctl", "restart", target];
      const r = await runner(cmd, commandTimeoutMs);
      if (r.code !== 0)
        return {
          ok: false,
          error: `${cmd.join(" ")} が失敗しました (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
        };
      return { ok: true, value: `${manager} ${target} を再起動しました` };
    },
    async runCommand(command, timeoutMs) {
      const r = await runner(command, timeoutMs);
      return { ok: true, value: { code: r.code, output: (r.stdout + r.stderr).slice(0, 2000) } };
    },
    truncateFile(path, keepBytes) {
      try {
        const size = statSync(path).size;
        if (keepBytes > 0 && size > keepBytes) {
          const fd = openSync(path, "r+");
          try {
            const buf = Buffer.alloc(keepBytes);
            readSync(fd, buf, 0, keepBytes, size - keepBytes);
            truncateSync(path, 0);
            writeSync(fd, buf, 0, keepBytes, 0);
          } finally {
            closeSync(fd);
          }
        } else {
          truncateSync(path, 0);
        }
        return { ok: true, value: `${path} を切り捨てました (${size} -> ${Math.min(size, keepBytes)} bytes)` };
      } catch (e) {
        return { ok: false, error: `切り捨てに失敗しました (${path}): ${(e as Error).message}` };
      }
    },
    async certificateExpiry(opts) {
      if (opts.path) {
        try {
          const buf = readFileSync(opts.path);
          const pem = certificateFromPem(buf.toString("utf8"));
          if (pem.ok) return pem;
          // -----------------------------
          // PEM でなければ DER として試す
          // -----------------------------
          const cert = new X509Certificate(buf);
          const notAfter = Date.parse(cert.validTo);
          if (!Number.isFinite(notAfter))
            return { ok: false, error: `証明書の期限を解析できません (${opts.path})` };
          return {
            ok: true,
            value: {
              notAfter,
              notBefore: Number.isFinite(Date.parse(cert.validFrom)) ? Date.parse(cert.validFrom) : undefined,
              subject: cert.subject.replace(/\n/g, ", "),
              issuer: cert.issuer.replace(/\n/g, ", "),
            },
          };
        } catch (e) {
          return { ok: false, error: `証明書ファイルを取得できません (${opts.path}): ${(e as Error).message}` };
        }
      }
      const host = opts.host!;
      const port = opts.port ?? 443;
      // ------------------------------------------------------------
      // 期限切れ・自己署名でも期限そのものは観測したいので検証はしない
      // (検証失敗を unknown にすると期限切れ検知ができない)
      // ------------------------------------------------------------
      return new Promise<Probe<CertificateInfo>>((resolve) => {
        let settled = false;
        const done = (r: Probe<CertificateInfo>) => {
          if (settled) return;
          settled = true;
          try {
            socket.destroy();
          } catch {
            // ------------------
            // 終了済み
            // ------------------
          }
          resolve(r);
        };
        const socket = tlsConnect(
          {
            host,
            port,
            servername: opts.serverName ?? (isIP(host) ? undefined : host),
            rejectUnauthorized: false,
            timeout: opts.timeoutMs,
          },
          () => {
            try {
              const cert = socket.getPeerCertificate();
              const notAfter = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
              if (!Number.isFinite(notAfter))
                return done({ ok: false, error: `TLS 証明書の期限を取得できません (${host}:${port})` });
              done({
                ok: true,
                value: {
                  notAfter,
                  notBefore:
                    cert.valid_from && Number.isFinite(Date.parse(cert.valid_from))
                      ? Date.parse(cert.valid_from)
                      : undefined,
                  subject: cert.subject ? Object.entries(cert.subject).map(([k, v]) => `${k}=${v}`).join(", ") : undefined,
                  issuer: cert.issuer ? Object.entries(cert.issuer).map(([k, v]) => `${k}=${v}`).join(", ") : undefined,
                },
              });
            } catch (e) {
              done({ ok: false, error: `TLS 証明書を取得できません (${host}:${port}): ${(e as Error).message}` });
            }
          },
        );
        socket.once("timeout", () =>
          done({ ok: false, error: `TLS 接続がタイムアウトしました (${host}:${port})` }),
        );
        socket.once("error", (e) =>
          done({ ok: false, error: `TLS 接続に失敗しました (${host}:${port}): ${e.message}` }),
        );
      });
    },
    inodeUsage(path) {
      try {
        const st = statfsSync(path);
        const total = Number(st.files);
        const free = Number(st.ffree);
        if (!Number.isFinite(total) || total <= 0)
          return { ok: false, error: `inode 情報を取得できません (${path}): 総数が 0 です` };
        const used = total - free;
        return { ok: true, value: { usedPct: (used / total) * 100, used, total, free } };
      } catch (e) {
        return { ok: false, error: `inode 使用率を取得できません (${path}): ${(e as Error).message}` };
      }
    },
    async listeningPorts(protocol) {
      const flag = protocol === "tcp" ? "-tlnp" : protocol === "udp" ? "-ulnp" : "-tulnp";
      const r = await runner(["ss", flag], commandTimeoutMs);
      if (r.code !== 0)
        return { ok: false, error: `ss ${flag} が失敗しました (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}` };
      return {
        ok: true,
        value: parseListeningPorts(r.stdout, protocol === "udp" ? "udp" : "tcp"),
      };
    },
    async systemdTimers(units) {
      let targets = units;
      if (!targets?.length) {
        const r = await runner(
          ["systemctl", "list-units", "--type=timer", "--all", "--no-legend", "--no-pager", "--plain"],
          commandTimeoutMs,
        );
        if (r.code !== 0)
          return {
            ok: false,
            error: `systemctl list-units が失敗しました (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
          };
        targets = r.stdout
          .split("\n")
          .map((l) => l.trim().split(/\s+/)[0])
          .filter((u) => u?.endsWith(".timer"));
        if (targets.length === 0) return { ok: true, value: [] };
      }
      const show = async (names: string[], properties: string) => {
        const r = await runner(["systemctl", "show", ...names, `--property=${properties}`], commandTimeoutMs);
        const parsed = parseSystemctlShow(r.stdout);
        // ------------------------------------------------------------
        // 存在しない unit でも LoadState=not-found のブロックが返る環境があるため、
        // ブロックが取れていれば exit code によらず採用する
        // ------------------------------------------------------------
        return parsed.size > 0 ? parsed : undefined;
      };
      const timerProps = await show(
        targets,
        "Id,LoadState,ActiveState,SubState,Result,Unit,NextElapseUSecRealtime,LastTriggerUSec",
      );
      if (!timerProps)
        return { ok: false, error: `systemctl show (${targets.join(", ")}) の結果を判定できません` };
      const timers: SystemdTimerInfo[] = targets.map((unit) => {
        const p = timerProps.get(unit);
        if (!p)
          return { unit, loadState: "not-found", activeState: "inactive", subState: "dead" };
        return {
          unit,
          loadState: p.LoadState ?? "unknown",
          activeState: p.ActiveState ?? "unknown",
          subState: p.SubState ?? "unknown",
          result: p.Result || undefined,
          triggeredUnit: p.Unit || undefined,
          nextElapseAt: parseSystemdTimestamp(p.NextElapseUSecRealtime),
          nextElapseRaw: p.NextElapseUSecRealtime || undefined,
          lastTriggerAt: parseSystemdTimestamp(p.LastTriggerUSec),
          lastTriggerRaw: p.LastTriggerUSec || undefined,
        };
      });
      // ------------------------------------------------------------
      // 起動先サービスの最終結果をまとめて取得する (失敗してもタイマー状態は返す)
      // ------------------------------------------------------------
      const services = [...new Set(timers.map((t) => t.triggeredUnit).filter((u): u is string => !!u))];
      if (services.length > 0) {
        const svcProps = await show(
          services,
          "Id,LoadState,ActiveState,SubState,Result,ExecMainStatus,ExecMainExitTimestamp",
        );
        if (svcProps) {
          for (const t of timers) {
            const p = t.triggeredUnit ? svcProps.get(t.triggeredUnit) : undefined;
            if (!p) continue;
            t.lastResult = p.Result || undefined;
            const status = Number(p.ExecMainStatus);
            t.lastExecStatus = Number.isFinite(status) ? status : undefined;
            t.lastExecExitAt = parseSystemdTimestamp(p.ExecMainExitTimestamp);
          }
        }
      }
      return { ok: true, value: timers };
    },
  };
}
