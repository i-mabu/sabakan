// ------------------------------------------------------------
// アラート: しきい値評価 + 記録 + Webhook 通知。
//
// 役割分担: portal のアラートは「表示・履歴・通知基盤」に留める。
// 検知後の対処 (プロセス自動再起動、接続喪失対処、ログ切り捨て等) は
// 外部の自己監視（任意連携）が実行主体であり、ここでは二重実装しない。
// 将来その外部の自己監視と統合・連携する場合は、評価 (evaluateRules) と通知 (Notifier) を
// 分離したこの境界をそのまま使い、外部イベントの受け入れ口をここに足す想定
// (外部向け API の仕様は未定のため推測実装しない)。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import type { AlertRecord, AlertsResponse, ServiceInfo, Summary } from "../shared/types";
import type { AlertConfig } from "./config";

export interface AlertCondition { rule: string; level: "warn" | "crit"; message: string; value: number | null }
export interface AlertInput {
  cpuPct: number | null; memPct: number | null; diskPct: number | null;
  services: ServiceInfo[];
  // ------------------------------
  // checkPeers=false のときは null
  // ------------------------------
  peers: Summary[] | null;
}

// ------------------------------------------------------------
// 現在の状態から「発火すべき条件」を列挙する純粋関数 (評価と通知の分離点)。
// ------------------------------------------------------------
export function evaluateRules(cfg: AlertConfig, input: AlertInput, hostName: string): AlertCondition[] {
  const conds: AlertCondition[] = [];
  const pct = (rule: string, label: string, value: number | null, threshold: number) => {
    if (value !== null && value >= threshold) {
      conds.push({
        rule, level: value >= threshold + Math.max(2, (100 - threshold) / 2) ? "crit" : "warn",
        message: `[${hostName}] ${label} が ${value}% です (しきい値 ${threshold}%)`, value,
      });
    }
  };
  pct("cpu", "CPU 使用率", input.cpuPct, cfg.cpuPct);
  pct("mem", "メモリ使用率", input.memPct, cfg.memPct);
  pct("disk", "ディスク使用率", input.diskPct, cfg.diskPct);
  for (const s of input.services) {
    if (s.state === "failed" || s.state === "errored") {
      conds.push({
        rule: `service:${s.kind}:${s.name}`, level: "crit",
        message: `[${hostName}] サービス ${s.name} (${s.kind}) が ${s.state} です`, value: null,
      });
    }
  }
  if (input.peers) {
    for (const p of input.peers) {
      if (!p.me && !p.ok) {
        conds.push({
          rule: `peer:${p.name}`, level: "crit",
          message: `[${hostName}] ピア ${p.name} に到達できません${p.error ? ` (${p.error})` : ""}`, value: null,
        });
      }
    }
  }
  return conds;
}

export type WebhookKind = "discord" | "slack" | "generic";
export function webhookKind(url: string): WebhookKind {
  try {
    const host = new URL(url).hostname;
    if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) return "discord";
    if (host === "hooks.slack.com") return "slack";
  // ------------------
  // generic 扱い
  // ------------------
  } catch { }
  return "generic";
}

export interface AlertEvent {
  rule: string; level: "warn" | "crit" | "recovery"; message: string;
  value: number | null; ts: number; hostName: string;
}

export function webhookPayload(url: string, ev: AlertEvent): Record<string, unknown> {
  switch (webhookKind(url)) {
    case "discord": return { content: ev.message };
    case "slack": return { text: ev.message };
    default:
      return {
        text: ev.message, host: ev.hostName, rule: ev.rule, level: ev.level,
        message: ev.message, value: ev.value, ts: ev.ts,
      };
  }
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------
// 通知送信の境界。将来、外部の自己監視（任意連携）との連携時はこの実装を差し替える/共有する。
// ------------------------------------------------------------
export interface Notifier {
  send(ev: AlertEvent): Promise<boolean>;
  readonly configured: boolean;
}

export class WebhookNotifier implements Notifier {
  constructor(private url: string | null, private fetchFn: FetchFn = fetch) {}
  get configured(): boolean { return Boolean(this.url); }
  async send(ev: AlertEvent): Promise<boolean> {
    if (!this.url) return false;
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(webhookPayload(this.url, ev)),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch (e) {
      console.error("[portal] webhook send failed:", e);
      return false;
    }
  }
}

interface ActiveAlert { since: number; message: string; lastNotifiedAt: number }

export class AlertEngine {
  private active = new Map<string, ActiveAlert>();
  onEvent: ((ev: AlertEvent & { id: number; notified: boolean }) => void) | null = null;

  constructor(
    private db: Database,
    private cfg: AlertConfig,
    private hostName: string,
    private notifier: Notifier,
  ) {}

  get activeCount(): number { return this.active.size; }

  private record(ev: AlertEvent, notified: boolean): number {
    const res = this.db.query(
      "INSERT INTO alerts (ts,rule,level,message,value,notified) VALUES (?,?,?,?,?,?)",
    ).run(ev.ts, ev.rule, ev.level, ev.message, ev.value, notified ? 1 : 0);
    return Number(res.lastInsertRowid);
  }

  private async emit(ev: AlertEvent): Promise<boolean> {
    const notified = this.notifier.configured ? await this.notifier.send(ev) : false;
    const id = this.record(ev, notified);
    this.onEvent?.({ ...ev, id, notified });
    return notified;
  }

  // ------------------------------------------------------------
  // 1 周期分の評価。発火・再送 (クールダウン後)・回復を処理する。
  // ------------------------------------------------------------
  async evaluate(input: AlertInput, now = Date.now()): Promise<void> {
    const conds = evaluateRules(this.cfg, input, this.hostName);
    const seen = new Set<string>();
    const cooldownMs = this.cfg.cooldownMin * 60_000;
    for (const cond of conds) {
      seen.add(cond.rule);
      const existing = this.active.get(cond.rule);
      if (!existing) {
        this.active.set(cond.rule, { since: now, message: cond.message, lastNotifiedAt: now });
        await this.emit({ ...cond, ts: now, hostName: this.hostName });
      } else {
        existing.message = cond.message;
        if (now - existing.lastNotifiedAt >= cooldownMs) {
          existing.lastNotifiedAt = now;
          await this.emit({ ...cond, ts: now, hostName: this.hostName });
        }
      }
    }
    for (const [rule, state] of [...this.active.entries()]) {
      if (seen.has(rule)) continue;
      this.active.delete(rule);
      await this.emit({
        rule, level: "recovery", ts: now, hostName: this.hostName, value: null,
        message: `[${this.hostName}] 回復しました: ${state.message}`,
      });
    }
  }

  async sendTest(): Promise<boolean> {
    if (!this.notifier.configured) return false;
    const ev: AlertEvent = {
      rule: "test", level: "warn", ts: Date.now(), hostName: this.hostName, value: null,
      message: `[${this.hostName}] sabakan Webhook テスト送信です`,
    };
    const ok = await this.notifier.send(ev);
    const id = this.record(ev, ok);
    this.onEvent?.({ ...ev, id, notified: ok });
    return ok;
  }

  list(): AlertsResponse {
    const rows = this.db.query(
      "SELECT id,ts,rule,level,message,value,notified FROM alerts ORDER BY id DESC LIMIT 100",
    ).all() as (Omit<AlertRecord, "notified"> & { notified: number })[];
    return {
      active: [...this.active.entries()].map(([rule, s]) => ({ rule, since: s.since, message: s.message })),
      recent: rows.map((r) => ({ ...r, notified: r.notified !== 0 })),
    };
  }
}
