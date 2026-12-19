import { describe, expect, test } from "bun:test";
import { buildConfig, ConfigError } from "../src/config.ts";
import { parsePm2List, parseSs } from "../src/providers.ts";
import { importLegacyState, sanitizeState } from "../src/state.ts";
import { emptyState } from "../src/types.ts";
import { tmpStateDir } from "./helpers.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

describe("設定パース", () => {
  test("既定値は安全側 (対処無効・dryRunでない)", () => {
    const cfg = buildConfig({ checks: [] }, {}, "/tmp");
    expect(cfg.actions.enabled).toBe(false);
    expect(cfg.notify.cooldownSec).toBe(1800);
    expect(cfg.warnings.length).toBeGreaterThan(0);
  });

  test("不正なチェック種別・重複id・必須項目不足はエラー", () => {
    expect(() => buildConfig({ checks: [{ type: "nope" }] }, {}, "/tmp")).toThrow(ConfigError);
    expect(() =>
      buildConfig(
        { checks: [
          { id: "a", type: "process", target: "x" },
          { id: "a", type: "process", target: "y" },
        ] },
        {}, "/tmp",
      ),
    ).toThrow(ConfigError);
    expect(() => buildConfig({ checks: [{ type: "http" }] }, {}, "/tmp")).toThrow(ConfigError);
    expect(() => buildConfig({ checks: [{ type: "process" }] }, {}, "/tmp")).toThrow(ConfigError);
  });

  test("TOML 内の Webhook URL は無視して警告する", () => {
    const cfg = buildConfig(
      { notify: { webhookUrl: "https://example.com/secret" }, checks: [{ type: "process", target: "x" }] },
      {}, "/tmp",
    );
    expect(cfg.notify.webhookUrl).toBeUndefined();
    expect(cfg.warnings.some((w) => w.includes("無視"))).toBe(true);
  });

  test("環境変数が優先される", () => {
    const cfg = buildConfig(
      { dryRun: false, actions: { enabled: false }, checks: [{ type: "process", target: "x" }] },
      { SABAKAN_GUARD_DRY_RUN: "1", SABAKAN_GUARD_ACTIONS_ENABLED: "true", SABAKAN_GUARD_WEBHOOK_URL: "https://example.com/hook" },
      "/tmp",
    );
    expect(cfg.dryRun).toBe(true);
    expect(cfg.actions.enabled).toBe(true);
    expect(cfg.notify.webhookUrl).toBe("https://example.com/hook");
  });

  test("接続チェックの既定 (threshold 2, grace 180, port 443)", () => {
    const cfg = buildConfig(
      { checks: [{ type: "connection", target: "example-bot" }] }, {}, "/tmp",
    );
    expect(cfg.checks[0].failureThreshold).toBe(2);
    expect(cfg.checks[0].graceSec).toBe(180);
    expect(cfg.checks[0].port).toBe(443);
    expect(cfg.checks[0].action).toEqual({ kind: "restart", manager: "pm2", target: "example-bot" });
  });
});

describe("パーサ", () => {
  test("pm2 jlist", () => {
    const ok = parsePm2List(JSON.stringify([
      { name: "example-bot", pid: 42, pm2_env: { status: "online", pm_uptime: 1000, restart_time: 3 } },
    ]));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value[0]).toEqual({ name: "example-bot", status: "online", pid: 42, uptimeMs: 1000, restartCount: 3 });
    expect(parsePm2List("not json").ok).toBe(false);
    expect(parsePm2List("{}").ok).toBe(false);
  });

  test("ss 出力から pid ごとのポートを取る", () => {
    const out = [
      "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      'ESTAB 0 0 192.0.2.1:51000 198.51.100.1:443 users:(("bun",pid=1234,fd=10))',
      'ESTAB 0 0 192.0.2.1:51001 198.51.100.2:80 users:(("bun",pid=1234,fd=11))',
    ].join("\n");
    const map = parseSs(out);
    expect(map.get(1234)).toEqual([443, 80]);
  });

  test("ss 出力 (State 列なし形式) から pid ごとのポートを取る", () => {
    // ------------------------------------------------------
    // `ss -tnp state established` の実機形式: State 列が無く
    // ヘッダも Recv-Q から始まる
    // ------------------------------------------------------
    const out = [
      "Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      '0 0 192.0.2.1:51000 198.51.100.1:443 users:(("bun",pid=1234,fd=10))',
      '0 0 [2001:db8::1]:51001 [2001:db8::2]:443 users:(("bun",pid=1234,fd=11),("bun",pid=5678,fd=12))',
      '0 0 192.0.2.1:51002 198.51.100.3:80 users:(("bun",pid=5678,fd=13))',
    ].join("\n");
    const map = parseSs(out);
    expect(map.get(1234)).toEqual([443, 443]);
    expect(map.get(5678)).toEqual([443, 80]);
  });

  test("ss 出力で ESTAB 以外の状態は除外する", () => {
    const out = [
      "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      'LISTEN 0 4096 0.0.0.0:8800 0.0.0.0:* users:(("bun",pid=1234,fd=10))',
      'TIME-WAIT 0 0 192.0.2.1:51000 198.51.100.1:443 users:(("bun",pid=1234,fd=11))',
      'ESTAB 0 0 192.0.2.1:51001 198.51.100.1:443 users:(("bun",pid=1234,fd=12))',
    ].join("\n");
    const map = parseSs(out);
    expect(map.get(1234)).toEqual([443]);
  });
});

describe("状態の堅牢化", () => {
  test("破損した値は初期化される", () => {
    const s = sanitizeState({
      incidents: { a: { status: "bogus", consecutiveFailures: -5, notified: "yes" } },
      boardMessageId: "not-a-number",
      queue: [{ bad: true }],
    });
    expect(s.incidents.a.status).toBe("ok");
    expect(s.incidents.a.consecutiveFailures).toBe(0);
    expect(s.boardMessageId).toBeUndefined();
    expect(s.queue).toEqual([]);
  });

  test("旧状態 (TSV / board id) を取り込める", () => {
    const dir = tmpStateDir();
    const legacy = join(dir, "legacy");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "state.tsv"), "example-bot\t1700000000\t1\nunknown-proc\t1700000000\t0\n");
    writeFileSync(join(legacy, "notice_state.tsv"), "Example API\t3\t1\t1699999000\n");
    writeFileSync(join(legacy, "board_message_id"), "987654321\n");
    const state = emptyState();
    const byTarget = new Map([["example-bot", "example-bot"], ["Example API", "health"]]);
    const { imported } = importLegacyState(state, legacy, byTarget);
    expect(imported.length).toBe(3);
    expect(state.incidents["example-bot"].lastActionAt).toBe(1700000000_000);
    expect(state.incidents["health"].publicActive).toBe(true);
    expect(state.boardMessageId).toBe("987654321");
  });
});

describe("旧環境変数名の後方互換", () => {
  test("GUARD_* が読め、新名 SABAKAN_GUARD_* が優先される", () => {
    const legacy = buildConfig(
      { checks: [{ type: "process", target: "x" }] },
      { GUARD_DRY_RUN: "1", GUARD_NAME: "legacy-host" },
      "/tmp",
    );
    expect(legacy.dryRun).toBe(true);
    expect(legacy.name).toBe("legacy-host");
    const both = buildConfig(
      { checks: [{ type: "process", target: "x" }] },
      { GUARD_DRY_RUN: "1", SABAKAN_GUARD_DRY_RUN: "0" },
      "/tmp",
    );
    expect(both.dryRun).toBe(false);
  });
});
