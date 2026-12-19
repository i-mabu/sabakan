// ------------------------------------------------------------
// 障害タイムライン: メトリクスしきい値超過区間・guard イベント・デプロイ・
// 監査ログ・アラートを時系列に統合する (自台分)。部分失敗は errors に明示する。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TimelineItem, TimelineKind, TimelineResponse } from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { guardEventsInRange } from "./guard";

export const TIMELINE_KINDS: TimelineKind[] = ["metric", "guard", "deploy", "audit", "alert"];
const MAX_SPAN_MS = 90 * 24 * 3600_000;
export const TIMELINE_MAX_LIMIT = 1000;

export interface ThresholdInterval {
  metric: "cpu" | "mem" | "disk";
  start: number; end: number; peak: number; threshold: number;
}

// ------------------------------------------------------------
// 分粒度ポイント列から「しきい値以上が続いた区間」を抽出する純粋関数。
// ------------------------------------------------------------
export function thresholdIntervals(
  points: { ts: number; cpu: number | null; mem: number | null; disk: number | null }[],
  thresholds: { cpu: number; mem: number; disk: number },
): ThresholdInterval[] {
  const out: ThresholdInterval[] = [];
  for (const metric of ["cpu", "mem", "disk"] as const) {
    const th = thresholds[metric];
    let cur: ThresholdInterval | null = null;
    for (const p of points) {
      const v = p[metric];
      const over = v !== null && v >= th;
      // ---------------------------
      // 2分を超える欠測は区間を切る
      // ---------------------------
      if (cur && p.ts - cur.end > 2 * 60_000) { out.push(cur); cur = null; }
      if (over) {
        if (cur) { cur.end = p.ts; cur.peak = Math.max(cur.peak, v); }
        else cur = { metric, start: p.ts, end: p.ts, peak: v, threshold: th };
      } else if (cur) {
        out.push(cur); cur = null;
      }
    }
    if (cur) out.push(cur);
  }
  return out.sort((a, b) => a.start - b.start);
}

const METRIC_LABEL = { cpu: "CPU 使用率", mem: "メモリ使用率", disk: "ディスク使用率" } as const;
const GUARD_LEVEL: Record<string, TimelineItem["level"]> = {
  incident: "crit", error: "crit", unknown: "warn", "action-skipped": "warn",
  recovered: "recovery", action: "info", notify: "info", "public-notice": "warn", run: "info",
};

export function parseTimelineParams(
  params: URLSearchParams, now = Date.now(),
): { from: number; to: number; kinds: Set<TimelineKind>; limit: number } {
  const toRaw = Number(params.get("to") ?? now);
  const fromRaw = Number(params.get("from") ?? toRaw - 24 * 3600_000);
  if (!Number.isFinite(fromRaw) || !Number.isFinite(toRaw) || fromRaw > toRaw) {
    throw new HttpError(400, "from/to が不正です (epoch ms、from <= to)");
  }
  if (toRaw - fromRaw > MAX_SPAN_MS) throw new HttpError(400, "期間は最大90日です");
  const kindsRaw = params.get("kinds");
  const kinds = new Set<TimelineKind>(
    kindsRaw ? kindsRaw.split(",").map((s) => s.trim()).filter(Boolean) as TimelineKind[] : TIMELINE_KINDS,
  );
  for (const k of kinds) {
    if (!TIMELINE_KINDS.includes(k)) throw new HttpError(400, `不明な種別です: ${k}`);
  }
  const limitRaw = Number(params.get("limit") ?? 300);
  const limit = Math.max(1, Math.min(TIMELINE_MAX_LIMIT, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 300));
  return { from: Math.floor(fromRaw), to: Math.floor(toRaw), kinds, limit };
}

export function buildTimeline(
  db: Database, config: PortalConfig,
  opts: { from: number; to: number; kinds: Set<TimelineKind>; limit: number },
): TimelineResponse {
  const { from, to, kinds, limit } = opts;
  const items: TimelineItem[] = [];
  const errors: string[] = [];

  if (kinds.has("metric")) {
    try {
      const rows = db.query(
        "SELECT ts,cpu,mem,disk FROM history WHERE ts >= ? AND ts <= ? ORDER BY ts ASC",
      ).all(from, to) as { ts: number; cpu: number | null; mem: number | null; disk: number | null }[];
      const intervals = thresholdIntervals(rows, {
        cpu: config.alerts.cpuPct, mem: config.alerts.memPct, disk: config.alerts.diskPct,
      });
      for (const iv of intervals) {
        items.push({
          id: `metric:${iv.metric}:${iv.start}`, ts: iv.start, endTs: iv.end,
          kind: "metric", level: iv.peak >= 98 ? "crit" : "warn",
          title: `${METRIC_LABEL[iv.metric]} しきい値超過`,
          detail: `ピーク ${iv.peak.toFixed(1)}% (しきい値 ${iv.threshold}%)`,
          value: iv.peak,
        });
      }
    } catch (e) { errors.push(`メトリクス履歴を読めません: ${e instanceof Error ? e.message : e}`); }
  }

  if (kinds.has("guard") && (config.guard.stateDir || config.guard.dryRunStateDir)) {
    const { events, error } = guardEventsInRange(config, from, to);
    if (error) errors.push(error);
    for (const e of events) {
      // --------------------------------
      // 定期実行の記録はノイズのため除外
      // --------------------------------
      if (e.kind === "run") continue;
      items.push({
        id: `guard:${e.at}:${e.kind}:${e.checkId ?? ""}`, ts: e.at, endTs: null,
        kind: "guard", level: GUARD_LEVEL[e.kind] ?? "info",
        title: `guard ${e.kind}${e.checkId ? `: ${e.checkId}` : ""}${e.dryRun ? " (dry-run)" : ""}`,
        detail: e.message, value: null,
      });
    }
  }

  if (kinds.has("alert")) {
    try {
      const rows = db.query(
        "SELECT id,ts,rule,level,message,value FROM alerts WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?",
      ).all(from, to, limit) as { id: number; ts: number; rule: string; level: string; message: string; value: number | null }[];
      for (const r of rows) {
        items.push({
          id: `alert:${r.id}`, ts: r.ts, endTs: null, kind: "alert",
          level: r.level === "crit" ? "crit" : r.level === "recovery" ? "recovery" : "warn",
          title: `アラート ${r.rule}`, detail: r.message, value: r.value,
        });
      }
    } catch (e) { errors.push(`アラート履歴を読めません: ${e instanceof Error ? e.message : e}`); }
  }

  // ------------------------------------------------------------
  // 監査ログ: deploy.* はデプロイ種別、それ以外は監査種別として振り分ける
  // ------------------------------------------------------------
  if (kinds.has("audit") || kinds.has("deploy")) {
    try {
      const rows = db.query(
        "SELECT id,ts,actor,action,detail,ok FROM audit WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?",
      ).all(from, to, limit) as { id: number; ts: number; actor: string; action: string; detail: string; ok: number }[];
      for (const r of rows) {
        const kind: TimelineKind = r.action.startsWith("deploy.") ? "deploy" : "audit";
        if (!kinds.has(kind)) continue;
        items.push({
          id: `audit:${r.id}`, ts: r.ts, endTs: null, kind,
          level: r.ok ? "info" : "warn",
          title: r.action, detail: `${r.actor}${r.detail ? `: ${r.detail}` : ""}${r.ok ? "" : " (失敗)"}`,
          value: null,
        });
      }
    } catch (e) { errors.push(`監査ログを読めません: ${e instanceof Error ? e.message : e}`); }
  }

  // ------------------------------------------------------------
  // デプロイ状態ファイルの最終デプロイ (監査に無い旧版分も拾う。重複は時刻近傍で除外)
  // ------------------------------------------------------------
  if (kinds.has("deploy") && config.deployTargets.length > 0) {
    try {
      const state = JSON.parse(readFileSync(join(config.deployDir, "state.json"), "utf-8")) as
        Record<string, { last_deploy?: { ts: number; file: string | null; copied: number; skipped: number } }>;
      for (const t of config.deployTargets) {
        const last = state[t.name]?.last_deploy;
        if (!last) continue;
        const ts = last.ts < 1e12 ? Math.round(last.ts * 1000) : last.ts;
        if (ts < from || ts > to) continue;
        if (items.some((i) => i.kind === "deploy" && Math.abs(i.ts - ts) < 60_000)) continue;
        items.push({
          id: `deploy-state:${t.name}:${ts}`, ts, endTs: null, kind: "deploy", level: "info",
          title: `デプロイ ${t.name}`,
          detail: `${last.file ?? ""} 反映 ${last.copied} 件 / スキップ ${last.skipped} 件`.trim(),
          value: null,
        });
      }
    // -----------------------------------
    // 状態ファイル不在は通常 (未デプロイ)
    // -----------------------------------
    } catch { }
  }

  items.sort((a, b) => b.ts - a.ts);
  return { from, to, items: items.slice(0, limit), truncated: items.length > limit, errors };
}
