// ------------------------------------------------------------
// 横断ログ検索・SSE follow・ダウンロード。
// 既存の単一ソース末尾取得 (logs.ts) はそのままに、pm2 / journal / guard /
// /var/log を台横断で検索する。件数・走査行数・タイムアウトに上限を設け、
// 部分失敗 (台・ソース単位) は結果に明示して全体は失敗させない。
// ------------------------------------------------------------
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import type {
  LogHit, LogSearchHostResult, LogSearchResponse, LogSource,
} from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { guardLogPath, logSources, logTail, readLastLines } from "./logs";
import { isSelfPeer, peerUrl } from "./peers";
import { getPm2Apps, SELF_UNITS } from "./services";

export const SEARCH_MAX_LIMIT = 1000;
export const SEARCH_MAX_SCAN = 20_000;
const MAX_PATTERN_LEN = 200;
const MAX_LINE_LEN = 2000;

export interface SearchOptions {
  query: string;
  regex: boolean;
  limit: number;
  scanLines: number;
  // ----------------------------
  // pm2 / journal / file / guard
  // ----------------------------
  kinds: Set<string> | null;
  source: string | null;
}

// ----------------------------------------------------
// 検索条件の検証とマッチャ生成。正規表現エラーは 400。
// ----------------------------------------------------
export function compileMatcher(query: string, regex: boolean): (line: string) => boolean {
  if (!query) throw new HttpError(400, "検索文字列 q が必要です");
  if (query.length > MAX_PATTERN_LEN) throw new HttpError(400, `検索文字列は ${MAX_PATTERN_LEN} 文字までです`);
  if (!regex) return (line) => line.includes(query);
  let re: RegExp;
  try {
    re = new RegExp(query);
  } catch (e) {
    throw new HttpError(400, `正規表現が不正です: ${e instanceof Error ? e.message : e}`);
  }
  // ----------------------------------------------------
  // 暴走対策: 走査行数・行長に上限を設けたうえで判定する
  // ----------------------------------------------------
  return (line) => re.test(line.slice(0, 4000));
}

export function parseSearchParams(params: URLSearchParams): SearchOptions {
  const limitRaw = Number(params.get("limit") ?? 200);
  const scanRaw = Number(params.get("scan") ?? 2000);
  const kindsRaw = params.get("kinds");
  return {
    query: params.get("q") ?? "",
    regex: params.get("regex") === "1" || params.get("regex") === "true",
    limit: Math.max(1, Math.min(SEARCH_MAX_LIMIT, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 200)),
    scanLines: Math.max(1, Math.min(SEARCH_MAX_SCAN, Number.isFinite(scanRaw) ? Math.floor(scanRaw) : 2000)),
    kinds: kindsRaw ? new Set(kindsRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null,
    source: params.get("source"),
  };
}

// ------------------------------------------------------------
// ソース id から実ファイルパスを解決する (journal は null)。入力パスは直接使わない。
// ------------------------------------------------------------
export async function resolveLogFile(config: PortalConfig, sourceId: string): Promise<string | null> {
  const colon = sourceId.indexOf(":");
  const kind = colon >= 0 ? sourceId.slice(0, colon) : "";
  const rest = colon >= 0 ? sourceId.slice(colon + 1) : "";
  if (kind === "guard") return guardLogPath(config, rest);
  if (kind === "file") {
    // ------------------------------------------------------------
    // logTail 側と同じ検証を通すため、ここでは候補を返すだけにし検証は呼び出し側で行う
    // ------------------------------------------------------------
    const { sources } = await logSources(config);
    return sources.some((s) => s.id === sourceId) ? rest : null;
  }
  if (kind === "pm2") {
    const sep = rest.lastIndexOf(":");
    const name = rest.slice(0, sep), whichLog = rest.slice(sep + 1);
    const apps = (await getPm2Apps()) ?? [];
    const app = apps.find((a) => a.name === name);
    return (whichLog === "out" ? app?.pm2_env?.pm_out_log_path : app?.pm2_env?.pm_err_log_path) ?? null;
  }
  return null;
}

async function readSourceLines(
  config: PortalConfig, source: LogSource, scanLines: number,
): Promise<string[]> {
  if (source.kind === "journal") {
    return (await logTail(config, source.id, String(Math.min(scanLines, 2000)), null)).lines;
  }
  const path = await resolveLogFile(config, source.id);
  if (!path || !existsSync(path)) throw new Error("ログファイルがありません");
  return readLastLines(path, scanLines);
}

// ----------------------------------------------
// 自台の全ソース (または絞り込み後) を検索する。
// ----------------------------------------------
export async function searchLocalLogs(
  config: PortalConfig, opts: SearchOptions, deadlineMs = 10_000,
): Promise<LogSearchHostResult> {
  const match = compileMatcher(opts.query, opts.regex);
  const { sources } = await logSources(config);
  const targets = sources.filter((s) =>
    (!opts.kinds || opts.kinds.has(s.kind)) && (!opts.source || s.id === opts.source));
  const hits: LogHit[] = [];
  const errors: string[] = [];
  let truncated = false;
  const deadline = Date.now() + deadlineMs;
  let scanned = 0;
  for (const source of targets) {
    if (Date.now() > deadline) {
      errors.push(`タイムアウトのため残り ${targets.length - scanned} ソースを未検索`);
      truncated = true;
      break;
    }
    scanned++;
    try {
      const lines = await readSourceLines(config, source, opts.scanLines);
      for (const line of lines) {
        if (!match(line)) continue;
        if (hits.length >= opts.limit) { truncated = true; break; }
        hits.push({
          source: source.id, sourceName: source.name, kind: source.kind,
          line: line.slice(0, MAX_LINE_LEN),
        });
      }
    } catch (e) {
      errors.push(`${source.name}: ${e instanceof Error ? e.message : e}`);
    }
    if (truncated && hits.length >= opts.limit) break;
  }
  return {
    name: config.name, me: true, ok: true, hits, truncated,
    scannedSources: scanned, errors,
  };
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------
// 全台横断検索。ピアは /api/v2/logs/search を叩く (旧版・到達不可は部分失敗)。
// ------------------------------------------------------------
export async function searchAllLogs(
  config: PortalConfig, bindIp: string | null, opts: SearchOptions,
  hostFilter: Set<string> | null, fetchFn: FetchFn = fetch,
): Promise<LogSearchResponse> {
  // -----------------------
  // 先に検証して 400 を返す
  // -----------------------
  compileMatcher(opts.query, opts.regex);
  const qs = new URLSearchParams({
    q: opts.query, regex: opts.regex ? "1" : "0",
    limit: String(opts.limit), scan: String(opts.scanLines),
  });
  if (opts.kinds) qs.set("kinds", [...opts.kinds].join(","));
  if (opts.source) qs.set("source", opts.source);

  const runLocal = async (name: string): Promise<LogSearchHostResult> => ({
    ...(await searchLocalLogs(config, opts)), name,
  });
  let hosts: LogSearchHostResult[];
  if (config.peers.length === 0) {
    hosts = !hostFilter || hostFilter.has(config.name) ? [await runLocal(config.name)] : [];
  } else {
    const targets = config.peers.filter((p) => !hostFilter || hostFilter.has(p.name));
    hosts = await Promise.all(targets.map(async (peer): Promise<LogSearchHostResult> => {
      if (isSelfPeer(peer, config, bindIp)) return runLocal(peer.name);
      try {
        const res = await fetchFn(`${peerUrl(peer)}/api/v2/logs/search?${qs.toString()}`,
          { signal: AbortSignal.timeout(8000) });
        if (res.status === 404) {
          return { name: peer.name, me: false, ok: false, hits: [], truncated: false, scannedSources: 0, errors: [], error: "旧版のため横断検索に対応していません" };
        }
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: string } | null;
          return { name: peer.name, me: false, ok: false, hits: [], truncated: false, scannedSources: 0, errors: [], error: body?.error ?? `HTTP ${res.status}` };
        }
        const r = (await res.json()) as LogSearchHostResult;
        return { ...r, name: peer.name, me: false };
      } catch (e) {
        return {
          name: peer.name, me: false, ok: false, hits: [], truncated: false, scannedSources: 0, errors: [],
          error: e instanceof Error && e.name === "TimeoutError" ? "タイムアウト" : e instanceof Error ? e.message : String(e),
        };
      }
    }));
  }
  return {
    query: opts.query, regex: opts.regex, limit: opts.limit, hosts,
    totalHits: hosts.reduce((a, h) => a + h.hits.length, 0),
    truncated: hosts.some((h) => h.truncated),
    checkedAt: Date.now(),
  };
}

export function searchResultToText(res: LogSearchResponse): string {
  const lines: string[] = [];
  for (const host of res.hosts) {
    lines.push(`# ${host.name}${host.ok ? "" : ` (失敗: ${host.error ?? ""})`}`);
    for (const hit of host.hits) lines.push(`[${host.name}] [${hit.sourceName}] ${hit.line}`);
    for (const err of host.errors) lines.push(`# error: ${err}`);
  }
  return lines.join("\n") + "\n";
}

// ------------------
// SSE follow
// ------------------

const FOLLOW_MAX_MS = 10 * 60_000;

// ------------------------------------------------------------
// ログ追随の SSE ストリーム。ファイル系は追記をポーリングし、
// journal は journalctl -f を中継する。event: hello / line / error。
// ------------------------------------------------------------
export async function followLogStream(
  config: PortalConfig, sourceId: string,
  filter: { query: string; regex: boolean } | null,
  signal: AbortSignal,
): Promise<Response> {
  const match = filter?.query ? compileMatcher(filter.query, filter.regex) : null;
  const colon = sourceId.indexOf(":");
  const kind = colon >= 0 ? sourceId.slice(0, colon) : "";
  const rest = colon >= 0 ? sourceId.slice(colon + 1) : "";
  let filePath: string | null = null;
  if (kind === "journal") {
    if (![...config.services, ...SELF_UNITS].includes(rest)) throw new HttpError(400, "対象外のユニットです");
  } else {
    filePath = await resolveLogFile(config, sourceId);
    if (!filePath) throw new HttpError(404, "ログが見つかりません");
  }

  const encoder = new TextEncoder();
  let closed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); }
        catch { cleanup(); }
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        if (heartbeat) clearInterval(heartbeat);
        // ------------------
        // ignore
        // ------------------
        try { proc?.kill("SIGKILL"); } catch { }
        // ------------------
        // ignore
        // ------------------
        try { controller.close(); } catch { }
      };
      signal.addEventListener("abort", cleanup, { once: true });
      setTimeout(cleanup, FOLLOW_MAX_MS).unref?.();
      heartbeat = setInterval(() => {
        if (!closed) { try { controller.enqueue(encoder.encode(": ping\n\n")); } catch { cleanup(); } }
      }, 15_000);
      heartbeat.unref?.();
      send("hello", { source: sourceId, ts: Date.now() });

      const emitLine = (line: string) => {
        if (match && !match(line)) return;
        send("line", { source: sourceId, line: line.slice(0, MAX_LINE_LEN), ts: Date.now() });
      };

      if (kind === "journal") {
        try {
          proc = Bun.spawn(
            ["journalctl", "-u", rest, "-f", "-n", "0", "--no-pager", "-o", "short-iso"],
            { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
          );
        } catch (e) {
          send("error", { error: `journalctl を起動できません: ${e instanceof Error ? e.message : e}` });
          cleanup();
          return;
        }
        void (async () => {
          let buf = "";
          try {
            for await (const chunk of proc!.stdout as AsyncIterable<Uint8Array>) {
              buf += new TextDecoder().decode(chunk);
              const parts = buf.split("\n");
              buf = parts.pop() ?? "";
              for (const line of parts) if (line) emitLine(line);
              if (closed) break;
            }
          // ------------------
          // 終了
          // ------------------
          } catch { }
          cleanup();
        })();
      } else {
        // ------------------------------------------------------------
        // ファイル追記ポーリング (ローテーション/切り捨てはサイズ縮小で検知)
        // ------------------------------------------------------------
        let offset = 0;
        try { offset = statSync(filePath!).size; } catch { offset = 0; }
        let pending = "";
        timer = setInterval(() => {
          try {
            const size = statSync(filePath!).size;
            if (size < offset) { offset = 0; pending = ""; }
            if (size === offset) return;
            const len = Math.min(size - offset, 1024 * 1024);
            const fd = openSync(filePath!, "r");
            try {
              const buf = Buffer.alloc(len);
              readSync(fd, buf, 0, len, offset);
              offset += len;
              pending += buf.toString("utf-8");
            } finally { closeSync(fd); }
            const parts = pending.split("\n");
            pending = parts.pop() ?? "";
            if (pending.length > 64 * 1024) { emitLine(pending); pending = ""; }
            for (const line of parts) emitLine(line);
          } catch (e) {
            send("error", { error: e instanceof Error ? e.message : String(e) });
          }
        }, 500);
        timer.unref?.();
      }
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
      if (heartbeat) clearInterval(heartbeat);
      // ------------------
      // ignore
      // ------------------
      try { proc?.kill("SIGKILL"); } catch { }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// --------------------------------------------
// 他台の follow ストリームをそのまま中継する。
// --------------------------------------------
export async function proxyFollow(
  config: PortalConfig, bindIp: string | null, hostName: string,
  params: URLSearchParams, signal: AbortSignal, fetchFn: FetchFn = fetch,
): Promise<Response> {
  const peer = config.peers.find((p) => p.name === hostName);
  if (!peer || isSelfPeer(peer, config, bindIp)) {
    throw new HttpError(400, "対象外の台です");
  }
  const qs = new URLSearchParams(params);
  qs.delete("host");
  const res = await fetchFn(`${peerUrl(peer)}/api/v2/logs/follow?${qs.toString()}`, { signal });
  if (!res.ok || !res.body) {
    throw new HttpError(res.status === 404 ? 502 : res.status,
      res.status === 404 ? "旧版のため follow に対応していません" : `ピアが HTTP ${res.status} を返しました`);
  }
  return new Response(res.body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
