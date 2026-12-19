// ------------------------------------------------------------
// 自己監視 (guard) 状態連携: 状態ディレクトリの state.json / events.jsonl を
// 読み取り専用で表示する。portal 側では対処を実行しない (二重実装回避)。
//
// guard 側の形式 (連携仕様):
// - state.json: { version:1, lastRunAt?: epoch ms, incidents: { [checkId]:
// { status:"ok"|"failing"|"unknown", consecutiveFailures, firstFailureAt?,
// lastActionAt?, actionAttempts, nextActionAt?, publicActive, lastDetail? } },
// queue: [...] }  ※ queue は webhook URL を含みうるため一切表示しない
// - events.jsonl: 1行1JSON { at: ISO文字列, host, checkId?, kind, message, dryRun }
// - dry-run 実行ではどちらのファイルも書かれない。そのため「設定済みだが不在」は
// dry-run 中/未実行として劣化表示し、dryRun 宣言・dryRunStateDir で明示できる。
// ------------------------------------------------------------
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  GuardAllResponse, GuardCheckInfo, GuardEventInfo, GuardStatus, GuardSummary,
} from "../shared/types";
import type { PortalConfig } from "./config";
import { readLastLines } from "./logs";
import { isSelfPeer, peerUrl } from "./peers";

const MAX_STATE_BYTES = 1024 * 1024;
const EVENT_TAIL_LINES = 500;
export const RECENT_EVENTS = 10;

const numOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

// ------------------------------------------------------------
// state.json の中身を検証しながら取り出す (不正な項目は落とす)。
// ------------------------------------------------------------
export function parseGuardState(raw: unknown): {
  lastRunAt: number | null; checks: GuardCheckInfo[];
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("state.json の形式が不正です");
  }
  const r = raw as Record<string, unknown>;
  const checks: GuardCheckInfo[] = [];
  if (typeof r.incidents === "object" && r.incidents !== null && !Array.isArray(r.incidents)) {
    for (const [id, v] of Object.entries(r.incidents as Record<string, unknown>)) {
      if (typeof v !== "object" || v === null) continue;
      const inc = v as Record<string, unknown>;
      const status = inc.status === "failing" || inc.status === "unknown" ? inc.status : "ok";
      checks.push({
        id: id.slice(0, 200),
        status,
        consecutiveFailures: Math.max(0, Math.floor(numOrNull(inc.consecutiveFailures) ?? 0)),
        firstFailureAt: numOrNull(inc.firstFailureAt),
        lastActionAt: numOrNull(inc.lastActionAt),
        actionAttempts: Math.max(0, Math.floor(numOrNull(inc.actionAttempts) ?? 0)),
        nextActionAt: numOrNull(inc.nextActionAt),
        publicActive: inc.publicActive === true,
        lastDetail: typeof inc.lastDetail === "string" ? inc.lastDetail.slice(0, 500) : null,
      });
    }
  }
  checks.sort((a, b) => a.id.localeCompare(b.id));
  return { lastRunAt: numOrNull(r.lastRunAt), checks };
}

// ------------------------------------------------------------
// events.jsonl の行列を解析する (壊れた行は読み飛ばす)。新しい順で返す。
// ------------------------------------------------------------
export function parseGuardEvents(lines: string[]): GuardEventInfo[] {
  const events: GuardEventInfo[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as Record<string, unknown>;
      const at = typeof e.at === "string" ? Date.parse(e.at)
        : typeof e.at === "number" ? e.at : NaN;
      if (!Number.isFinite(at) || typeof e.kind !== "string") continue;
      events.push({
        at,
        kind: e.kind.slice(0, 50),
        checkId: typeof e.checkId === "string" ? e.checkId.slice(0, 200) : null,
        message: typeof e.message === "string" ? e.message.slice(0, 1000) : "",
        dryRun: e.dryRun === true,
      });
    // ------------------
    // 壊れた行は無視
    // ------------------
    } catch { }
  }
  return events.sort((a, b) => b.at - a.at);
}

function emptyStatus(configured: boolean, now: number): GuardStatus {
  return {
    configured, state: configured ? "missing" : "disabled", dryRun: false,
    degraded: configured, lastRunAt: null, checkedAt: now,
    counts: { total: 0, ok: 0, failing: 0, unknown: 0 },
    checks: [], recentEvents: [], lastAction: null,
  };
}

function readFromDir(dir: string, now: number): GuardStatus | { corrupt: string } | null {
  const statePath = join(dir, "state.json");
  const eventsPath = join(dir, "events.jsonl");
  const hasState = existsSync(statePath);
  const hasEvents = existsSync(eventsPath);
  if (!hasState && !hasEvents) return null;
  let lastRunAt: number | null = null;
  let checks: GuardCheckInfo[] = [];
  if (hasState) {
    try {
      if (statSync(statePath).size > MAX_STATE_BYTES) throw new Error("state.json が大きすぎます");
      const parsed = parseGuardState(JSON.parse(readFileSync(statePath, "utf-8")));
      lastRunAt = parsed.lastRunAt;
      checks = parsed.checks;
    } catch (e) {
      return { corrupt: e instanceof Error ? e.message : String(e) };
    }
  }
  let events: GuardEventInfo[] = [];
  if (hasEvents) {
    try { events = parseGuardEvents(readLastLines(eventsPath, EVENT_TAIL_LINES)); }
    // ------------------------------------------
    // events だけ読めなくても state 表示は続ける
    // ------------------------------------------
    catch { }
  }
  const counts = {
    total: checks.length,
    ok: checks.filter((c) => c.status === "ok").length,
    failing: checks.filter((c) => c.status === "failing").length,
    unknown: checks.filter((c) => c.status === "unknown").length,
  };
  const actionEvent = events.find((e) => e.kind === "action");
  const lastCheckAction = checks.reduce<GuardCheckInfo | null>(
    (acc, c) => (c.lastActionAt && (!acc?.lastActionAt || c.lastActionAt > acc.lastActionAt) ? c : acc),
    null,
  );
  const lastAction = actionEvent
    ? { at: actionEvent.at, checkId: actionEvent.checkId, message: actionEvent.message || null }
    : lastCheckAction?.lastActionAt
      ? { at: lastCheckAction.lastActionAt, checkId: lastCheckAction.id, message: null }
      : null;
  return {
    configured: true,
    state: counts.failing > 0 ? "failing" : counts.unknown > 0 ? "unknown" : "ok",
    dryRun: events.length > 0 && events[0]!.dryRun,
    degraded: !hasState,
    lastRunAt: lastRunAt ?? events[0]?.at ?? null,
    checkedAt: now,
    counts, checks,
    recentEvents: events.slice(0, RECENT_EVENTS),
    lastAction,
    ...(hasState ? {} : { error: "state.json がありません (events のみ表示中)" }),
  };
}

// ------------------------------------------------------------
// summary (SSE peers) から頻繁に呼ばれるため短時間キャッシュする
// ------------------------------------------------------------
let cache: { key: string; at: number; value: GuardStatus } | null = null;

export function readGuardStatus(config: PortalConfig, now = Date.now()): GuardStatus {
  const g = config.guard;
  if (!g.stateDir && !g.dryRunStateDir) return emptyStatus(false, now);
  const key = `${g.stateDir}|${g.dryRunStateDir}|${g.dryRun}|${g.staleAfterSec}`;
  if (cache && cache.key === key && now - cache.at < 5000) return cache.value;

  let status: GuardStatus;
  const primary = g.stateDir ? readFromDir(g.stateDir, now) : null;
  if (primary && "corrupt" in primary) {
    status = { ...emptyStatus(true, now), state: "corrupt", error: `状態ファイルを読めません: ${primary.corrupt}` };
  } else if (primary) {
    status = primary;
  } else {
    // ------------------------------------------------------------
    // 本番側が不在: dry-run 出力先があればそちらを dry-run として表示する
    // ------------------------------------------------------------
    const dry = g.dryRunStateDir ? readFromDir(g.dryRunStateDir, now) : null;
    if (dry && !("corrupt" in dry)) {
      status = { ...dry, dryRun: true, degraded: true };
    } else if (dry && "corrupt" in dry) {
      status = { ...emptyStatus(true, now), state: "corrupt", dryRun: true, error: `dry-run 状態ファイルを読めません: ${dry.corrupt}` };
    } else {
      status = {
        ...emptyStatus(true, now),
        dryRun: g.dryRun,
        error: g.dryRun
          ? "dry-run 中のため状態ファイルがありません (未取得)"
          : "状態ファイルがありません (未実行、または dry-run 中の可能性)",
      };
    }
  }
  if (g.dryRun) status = { ...status, dryRun: true };
  // ------------------------------------------------------------
  // 鮮度: 最終実行が古ければ stale として劣化表示 (異常状態は上書きしない)
  // ------------------------------------------------------------
  if (
    status.state === "ok" && status.lastRunAt !== null &&
    g.staleAfterSec > 0 && now - status.lastRunAt > g.staleAfterSec * 1000
  ) {
    status = { ...status, state: "stale", degraded: true, error: "最終実行が古くなっています" };
  }
  cache = { key, at: now, value: status };
  return status;
}

export function guardSummary(status: GuardStatus): GuardSummary | null {
  if (!status.configured) return null;
  return {
    state: status.state, dryRun: status.dryRun,
    total: status.counts.total, failing: status.counts.failing, unknown: status.counts.unknown,
    lastRunAt: status.lastRunAt, lastActionAt: status.lastAction?.at ?? null,
  };
}

// ------------------------------------------------------------
// guard イベントを期間で取得する (タイムライン用)。読めなければ空+エラー文字列。
// ------------------------------------------------------------
export function guardEventsInRange(
  config: PortalConfig, from: number, to: number, limit = 500,
): { events: GuardEventInfo[]; error?: string } {
  const dirs = [config.guard.stateDir, config.guard.dryRunStateDir]
    .filter((d): d is string => Boolean(d));
  if (dirs.length === 0) return { events: [] };
  const paths = dirs.map((d) => join(d, "events.jsonl")).filter((p) => existsSync(p));
  if (paths.length === 0) return { events: [], error: "guard イベントファイルがありません" };
  try {
    // ------------------------------------------------------------
    // 本番と dry-run 専用出力の両方を読む (dry-run 中は後者にだけイベントがある)
    // ------------------------------------------------------------
    const all = paths.flatMap((p) => parseGuardEvents(readLastLines(p, 5000)));
    all.sort((a, b) => b.at - a.at);
    return { events: all.filter((e) => e.at >= from && e.at <= to).slice(0, limit) };
  } catch (e) {
    return { events: [], error: `guard イベントを読めません: ${e instanceof Error ? e.message : e}` };
  }
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------
// 全台の guard 状態をピア API 経由で集める (部分失敗は台ごとに表示)。
// ------------------------------------------------------------
export async function fetchGuardAll(
  config: PortalConfig, bindIp: string | null, fetchFn: FetchFn = fetch,
): Promise<GuardAllResponse> {
  const local = () => ({
    name: config.name, me: true, ok: true, guard: readGuardStatus(config),
  });
  if (config.peers.length === 0) return { hosts: [local()], checkedAt: Date.now() };
  const hosts = await Promise.all(config.peers.map(async (peer) => {
    if (isSelfPeer(peer, config, bindIp)) return { ...local(), name: peer.name };
    try {
      const res = await fetchFn(`${peerUrl(peer)}/api/v2/guard`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 404) {
        return { name: peer.name, me: false, ok: false, guard: null, error: "旧版のため guard 状態を取得できません" };
      }
      if (!res.ok) return { name: peer.name, me: false, ok: false, guard: null, error: `HTTP ${res.status}` };
      return { name: peer.name, me: false, ok: true, guard: (await res.json()) as GuardStatus };
    } catch (e) {
      return {
        name: peer.name, me: false, ok: false, guard: null,
        error: e instanceof Error && e.name === "TimeoutError" ? "タイムアウト" : e instanceof Error ? e.message : String(e),
      };
    }
  }));
  return { hosts, checkedAt: Date.now() };
}
