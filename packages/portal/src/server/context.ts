// ------------------------------------------------------------
// サーバー全体の依存関係 (context) の組み立て。
// アラートの定期評価もここで配線する (評価・通知の実装は alerts.ts)。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Summary } from "../shared/types";
import { AlertEngine, WebhookNotifier } from "./alerts";
import { AuditStore } from "./audit";
import type { PortalConfig } from "./config";
import { openDatabase } from "./db";
import { DeployManager } from "./deploy";
import { guardSummary, readGuardStatus } from "./guard";
import { SseHub } from "./events";
import { resolveRoot } from "./files";
import { HistoryStore, MinuteAggregator } from "./history";
import { MetricsSampler } from "./metrics";
import { buildLocalSummary, fetchPeers } from "./peers";
import { ServicesProvider, UpdatesProvider } from "./services";
import { PushManager } from "./push";
import { SelfUpdater } from "./selfupdate";
import { SettingsService } from "./settings";
import { TerminalManager } from "./terminal";

export interface PortalContext {
  config: PortalConfig;
  bindIp: string | null;
  startedAt: number;
  rootReal: string;
  db: Database;
  sampler: MetricsSampler;
  history: HistoryStore;
  aggregator: MinuteAggregator;
  audit: AuditStore;
  alerts: AlertEngine;
  services: ServicesProvider;
  updates: UpdatesProvider;
  deploy: DeployManager;
  settings: SettingsService;
  selfUpdater: SelfUpdater;
  push: PushManager;
  sse: SseHub;
  terminals: TerminalManager;
  // ------------------------------------------------------------
  // 埋め込みアセット (キー=相対パス, 値=base64)。空なら webDistDir / プレースホルダ。
  // ------------------------------------------------------------
  assets: Record<string, string>;
  webDistDir: string;
  timers: ReturnType<typeof setInterval>[];
  stop(): void;
  localSummary(): Promise<Summary>;
  peers(): Promise<import("../shared/types").PeersResponse>;
}

export interface ContextOptions {
  assets?: Record<string, string>;
  webDistDir?: string;
  // ----------------------------------------------
  // テストでは false にできる (サンプラは常に開始)
  // ----------------------------------------------
  enableTimers?: boolean;
  fetchFn?: typeof fetch;
}

export function createContext(config: PortalConfig, opts: ContextOptions = {}): PortalContext {
  const db = openDatabase(config.dataDir);
  const history = new HistoryStore(db);
  const aggregator = new MinuteAggregator(history);
  const sampler = new MetricsSampler(config);
  sampler.onSample = (s) => aggregator.add(s);
  const audit = new AuditStore(db);
  const notifier = new WebhookNotifier(config.webhookUrl, opts.fetchFn);
  const alerts = new AlertEngine(db, config.alerts, config.name, notifier);
  const services = new ServicesProvider(config);
  const updates = new UpdatesProvider();
  const deploy = new DeployManager(config);
  const settings = new SettingsService(config);
  const selfUpdater = new SelfUpdater(config, { fetchFn: opts.fetchFn });
  const push = new PushManager(config, db, opts.fetchFn);
  const timers: ReturnType<typeof setInterval>[] = [];

  const ctx: PortalContext = {
    config,
    bindIp: null,
    startedAt: Date.now(),
    rootReal: resolveRoot(config.root),
    db, sampler, history, aggregator, audit, alerts, services, updates, deploy,
    settings, selfUpdater, push,
    sse: null as unknown as SseHub, // 下で差し込む (providers が ctx を参照するため)
    terminals: new TerminalManager(),
    assets: opts.assets ?? {},
    webDistDir: opts.webDistDir ?? join(process.cwd(), "web-dist"),
    timers,
    stop() {
      for (const t of timers) clearInterval(t);
      sampler.stop();
      aggregator.flush();
      ctx.sse.closeAll();
      ctx.terminals.closeAll();
      // ------------------
      // ignore
      // ------------------
      try { db.close(); } catch { }
    },
    async localSummary(): Promise<Summary> {
      const [status, svc] = await Promise.all([sampler.status(), services.get()]);
      const failed = svc.services.filter((s) => s.state === "failed" || s.state === "errored").length;
      const host = ctx.bindIp ?? "127.0.0.1";
      const hostPart = host.includes(":") ? `[${host}]` : host;
      return buildLocalSummary(
        config, status,
        { total: svc.services.length, failed },
        alerts.activeCount,
        `http://${hostPart}:${config.port}`,
        guardSummary(readGuardStatus(config)),
      );
    },
    async peers() {
      return fetchPeers(config, ctx.bindIp, () => ctx.localSummary(), opts.fetchFn);
    },
  };

  ctx.sse = new SseHub(config.name, {
    status: () => sampler.status(),
    services: () => services.get(),
    peers: () => ctx.peers(),
  });
  alerts.onEvent = (ev) => {
    ctx.sse.broadcast("alert", ev);
    // --------------------------------------------------
    // Web Push (opt-in 時のみ。購読が無ければ何もしない)
    // --------------------------------------------------
    if (config.features.push) {
      void push.send({
        title: `sabakan (${config.name})`,
        body: ev.message,
        url: "/#/host",
      }).catch(() => undefined);
    }
  };

  sampler.start();

  if (opts.enableTimers !== false) {
    // ---------------------------------
    // 履歴ローテーション: 起動時 + 日次
    // ---------------------------------
    const rotate = () => {
      try { history.rotate(config.historyRetentionDays); }
      catch (e) { console.error("[portal] history rotation failed:", e); }
    };
    rotate();
    const daily = setInterval(rotate, 24 * 3600_000);
    daily.unref?.();
    timers.push(daily);

    // ------------------------------------------------------------
    // アラート評価: 1 分周期。peers 取得はこの評価内でのみ行う (checkPeers 時)。
    // 対処の実行は外部の自己監視（任意連携）側であり、ここでは記録・通知・SSE のみ。
    // ------------------------------------------------------------
    const evaluate = async () => {
      try {
        const snap = sampler.snapshot();
        const svc = await services.get();
        const peers = config.alerts.checkPeers ? (await ctx.peers()).peers : null;
        await alerts.evaluate({
          cpuPct: snap.cpuPct, memPct: snap.memPct, diskPct: snap.diskPct,
          services: svc.services, peers,
        });
      } catch (e) {
        console.error("[portal] alert evaluation failed:", e);
      }
    };
    const alertTimer = setInterval(() => { void evaluate(); }, 60_000);
    alertTimer.unref?.();
    timers.push(alertTimer);
  }

  return ctx;
}
