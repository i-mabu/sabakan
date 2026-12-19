import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlertEngine, evaluateRules, webhookKind, webhookPayload, type Notifier } from "../src/server/alerts";
import type { AlertConfig } from "../src/server/config";
import { openDatabase } from "../src/server/db";
import { HistoryStore, MinuteAggregator } from "../src/server/history";

let base: string;
beforeAll(() => { base = mkdtempSync(join(tmpdir(), "portal-db-")); });
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("history", () => {
  test("挿入・range 間引き・ローテーション", () => {
    const db = openDatabase(join(base, "h"));
    const store = new HistoryStore(db);
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    // --------------------------
    // 7 日分 (10080 点) を入れる
    // --------------------------
    for (let i = 0; i < 7 * 24 * 60; i++) {
      store.insertMinute({
        ts: now - i * 60_000, cpu: 10, mem: 20, disk: 30, rxRate: 100, txRate: 50, load1: 1,
      });
    }
    expect(store.query("1h", now).points.length).toBe(61);
    const week = store.query("7d", now);
    expect(week.points.length).toBeLessThanOrEqual(510);
    expect(week.points[0]!.cpu).toBeCloseTo(10);
    const day = store.query("24h", now);
    expect(day.points.length).toBeLessThanOrEqual(510);
    expect(() => store.query("30d", now)).toThrow();

    const removed = store.rotate(1, now);
    expect(removed).toBeGreaterThan(0);
    expect(store.query("7d", now).points.length).toBeLessThanOrEqual(510);
    const remaining = db.query("SELECT COUNT(*) AS n FROM history").get() as { n: number };
    expect(remaining.n).toBeLessThanOrEqual(24 * 60 + 1);
    db.close();
  });

  test("MinuteAggregator は分平均を書き込む", () => {
    const db = openDatabase(join(base, "agg"));
    const store = new HistoryStore(db);
    const agg = new MinuteAggregator(store);
    const t0 = Math.floor(Date.now() / 60_000) * 60_000;
    agg.add({ ts: t0 + 1000, cpuPct: 10, memPct: 20, diskPct: 30, rxRate: 0, txRate: 0, load1: 1 });
    agg.add({ ts: t0 + 2000, cpuPct: 30, memPct: null, diskPct: 30, rxRate: 0, txRate: 0, load1: 3 });
    agg.add({ ts: t0 + 61_000, cpuPct: 50, memPct: 50, diskPct: 50, rxRate: 0, txRate: 0, load1: 1 });
    const points = store.query("1h", t0 + 61_000).points;
    expect(points).toHaveLength(1);
    expect(points[0]!.cpu).toBe(20);
    expect(points[0]!.mem).toBe(20);
    agg.flush();
    expect(store.query("1h", t0 + 61_000).points).toHaveLength(2);
    db.close();
  });
});

const alertCfg: AlertConfig = { cpuPct: 95, memPct: 90, diskPct: 90, cooldownMin: 30, checkPeers: true };
const baseInput = { cpuPct: 10, memPct: 10, diskPct: 10, services: [], peers: [] };

describe("alerts", () => {
  test("しきい値・サービス failed・peer 到達不可の評価", () => {
    const conds = evaluateRules(alertCfg, {
      cpuPct: 99, memPct: 10, diskPct: 91,
      services: [{ name: "bot", kind: "pm2", state: "errored", sub: "", restarts: 3 }],
      peers: [{
        name: "host-b", hostname: null, version: null, ok: false, me: false, url: "http://x",
        cpuPct: null, memPct: null, diskPct: null, load1: null, uptimeSec: null,
        services: null, activeAlerts: null, error: "timeout",
      }],
    }, "host-a");
    expect(conds.map((c) => c.rule).sort()).toEqual(["cpu", "disk", "peer:host-b", "service:pm2:bot"]);
    expect(evaluateRules(alertCfg, baseInput, "host-a")).toHaveLength(0);
  });

  test("発火・クールダウン・回復", async () => {
    const db = openDatabase(join(base, "a"));
    const sent: string[] = [];
    const notifier: Notifier = {
      configured: true,
      send: async (ev) => { sent.push(`${ev.level}:${ev.rule}`); return true; },
    };
    const engine = new AlertEngine(db, alertCfg, "host-a", notifier);
    const t0 = Date.now();
    await engine.evaluate({ ...baseInput, cpuPct: 99 }, t0);
    expect(sent).toEqual(["crit:cpu"]);
    expect(engine.activeCount).toBe(1);
    // --------------------------
    // クールダウン中は再送しない
    // --------------------------
    await engine.evaluate({ ...baseInput, cpuPct: 99 }, t0 + 60_000);
    expect(sent).toHaveLength(1);
    // ------------------------
    // クールダウン経過後は再送
    // ------------------------
    await engine.evaluate({ ...baseInput, cpuPct: 99 }, t0 + 31 * 60_000);
    expect(sent).toHaveLength(2);
    // ------------------
    // 回復通知
    // ------------------
    await engine.evaluate(baseInput, t0 + 32 * 60_000);
    expect(sent[2]).toBe("recovery:cpu");
    expect(engine.activeCount).toBe(0);
    const list = engine.list();
    expect(list.recent).toHaveLength(3);
    expect(list.recent[0]!.level).toBe("recovery");
    expect(list.recent.every((r) => r.notified)).toBe(true);
    db.close();
  });

  test("Webhook 未設定でも記録と active 管理は行う", async () => {
    const db = openDatabase(join(base, "a2"));
    const engine = new AlertEngine(db, alertCfg, "host-a", { configured: false, send: async () => false });
    await engine.evaluate({ ...baseInput, diskPct: 95 });
    expect(engine.activeCount).toBe(1);
    expect(engine.list().recent[0]!.notified).toBe(false);
    expect(await engine.sendTest()).toBe(false);
    db.close();
  });

  test("Webhook 形式判定", () => {
    const ev = { rule: "cpu", level: "crit" as const, message: "msg", value: 99, ts: 1, hostName: "host-a" };
    expect(webhookKind("https://discord.com/api/webhooks/example/token")).toBe("discord");
    expect(webhookPayload("https://discord.com/api/webhooks/example/token", ev)).toEqual({ content: "msg" });
    expect(webhookKind("https://hooks.slack.com/services/x")).toBe("slack");
    expect(webhookPayload("https://hooks.slack.com/services/x", ev)).toEqual({ text: "msg" });
    expect(webhookKind("https://example.com/hook")).toBe("generic");
    expect(webhookPayload("https://example.com/hook", ev)).toMatchObject({ rule: "cpu", level: "crit", host: "host-a" });
  });
});
