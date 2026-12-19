import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runGuard } from "../src/engine.ts";
import { Notifier } from "../src/notify.ts";
import { StateStore } from "../src/state.ts";
import { makeConfig, makeFakeFetch, makeFakeProviders, tmpStateDir } from "./helpers.ts";

const noSleep = async () => {};

function setup(overrides: Record<string, unknown> = {}) {
  const dir = tmpStateDir();
  const cfg = makeConfig(dir, overrides);
  const providers = makeFakeProviders();
  const fakeFetch = makeFakeFetch();
  const notifier = new Notifier(fakeFetch.fetch, noSleep);
  let now = 1_700_000_000_000;
  const run = () =>
    runGuard(cfg, { providers, notifier, now: () => now, log: () => {} });
  return {
    dir, cfg, providers, fakeFetch, run,
    advance: (ms: number) => { now += ms; },
    state: () => new StateStore(dir).load(),
  };
}

describe("unknown 判定", () => {
  test("pm2 取得失敗は unknown で、対処も異常通知もしない", async () => {
    const s = setup({ actions: { enabled: true } });
    s.providers.pm2Fails = true;
    const r = await s.run();
    expect(r.results[0].status).toBe("unknown");
    expect(s.providers.restartCalls).toEqual([]);
    // -----------------------------
    // unknown 通知 + ボード作成のみ
    // -----------------------------
    const admin = s.fakeFetch.calls.filter((c) => !c.url.includes("wait=true"));
    expect(admin.length).toBe(1);
    expect(admin[0].body).toContain("取得できません");
    // ----------------------------------
    // 2回目は unknown 通知を繰り返さない
    // ----------------------------------
    s.advance(60_000);
    await s.run();
    const admin2 = s.fakeFetch.calls.filter((c) => !c.url.includes("wait=true") && c.method === "POST");
    expect(admin2.length).toBe(1);
  });

  test("ss 失敗で接続喪失と誤判定しない", async () => {
    const s = setup({
      actions: { enabled: true },
      checks: [{ id: "conn", type: "connection", manager: "pm2", target: "example-bot", port: 443 }],
    });
    s.providers.ssFails = true;
    await s.run();
    s.advance(60_000);
    const r = await s.run();
    expect(r.results[0].status).toBe("unknown");
    expect(s.providers.restartCalls).toEqual([]);
  });
});

describe("通知の抑制と復旧", () => {
  test("閾値超過が続いてもクールダウン中は再通知せず、復旧で通知する", async () => {
    const s = setup({
      checks: [{ id: "disk", type: "resource", metric: "disk", path: "/", thresholdPct: 85 }],
    });
    s.providers.diskPct = 90;
    await s.run();
    s.advance(60_000);
    await s.run();
    s.advance(60_000);
    await s.run();
    const posts = s.fakeFetch.calls.filter((c) => c.method === "POST" && !c.url.includes("wait=true"));
    expect(posts.length).toBe(1);
    // ----------------------------------
    // クールダウン (30分) 経過後は再通知
    // ----------------------------------
    s.advance(31 * 60_000);
    await s.run();
    const posts2 = s.fakeFetch.calls.filter((c) => c.method === "POST" && !c.url.includes("wait=true"));
    expect(posts2.length).toBe(2);
    // ------------------
    // 復旧通知
    // ------------------
    s.providers.diskPct = 50;
    s.advance(60_000);
    await s.run();
    const all = s.fakeFetch.calls.filter((c) => c.method === "POST" && !c.url.includes("wait=true"));
    expect(all.length).toBe(3);
    expect(all[2].body).toContain("復旧");
  });
});

describe("対処とバックオフ", () => {
  test("actions 無効 (既定) では再起動しない", async () => {
    const s = setup();
    s.providers.pm2Status = "stopped";
    await s.run();
    expect(s.providers.restartCalls).toEqual([]);
  });

  test("再起動失敗時は指数バックオフし、クールダウン中は再試行しない", async () => {
    const s = setup({ actions: { enabled: true, restartCooldownSec: 1800, backoffBaseSec: 300, backoffMaxSec: 3600 } });
    s.providers.pm2Status = "stopped";
    s.providers.restartFails = true;
    await s.run();
    expect(s.providers.restartCalls.length).toBe(1);
    // -------------------
    // 1分後: バックオフ中
    // -------------------
    s.advance(60_000);
    await s.run();
    expect(s.providers.restartCalls.length).toBe(1);
    // ------------------
    // 合計6分後: 再試行
    // ------------------
    s.advance(5 * 60_000);
    await s.run();
    expect(s.providers.restartCalls.length).toBe(2);
    const inc = s.state().incidents["example-bot"];
    expect(inc.actionAttempts).toBe(2);
    expect(inc.nextActionAt).toBeGreaterThan(1_700_000_000_000 + 6 * 60_000 + 9 * 60_000);
  });

  test("再起動成功後はクールダウン中に対処しない", async () => {
    const s = setup({ actions: { enabled: true, restartCooldownSec: 1800 } });
    s.providers.pm2Status = "stopped";
    await s.run();
    expect(s.providers.restartCalls.length).toBe(1);
    s.advance(10 * 60_000);
    await s.run();
    expect(s.providers.restartCalls.length).toBe(1);
  });

  test("exclude は全チェックに効く (http 対処含む)", async () => {
    const s = setup({
      actions: { enabled: true },
      exclude: ["example-api"],
      checks: [{
        id: "health", type: "http", url: "http://127.0.0.1:8080/health",
        action: { kind: "restart", manager: "pm2", target: "example-api" },
      }],
    });
    // ------------------------------------------------------------
    // id でも target でもないので除外されないことを確認してから、id 除外を試す
    // ------------------------------------------------------------
    s.providers.httpStatus = 500;
    await s.run();
    expect(s.providers.restartCalls).toEqual(["pm2:example-api"]);
    const s2 = setup({
      actions: { enabled: true },
      exclude: ["health"],
      checks: [{
        id: "health", type: "http", url: "http://127.0.0.1:8080/health",
        action: { kind: "restart", manager: "pm2", target: "example-api" },
      }],
    });
    s2.providers.httpStatus = 500;
    const r = await s2.run();
    expect(r.results.length).toBe(0);
    expect(s2.providers.restartCalls).toEqual([]);
  });
});

describe("ステータスボード PATCH", () => {
  test("初回作成後は PATCH で編集し、新規投稿しない", async () => {
    const s = setup();
    await s.run();
    expect(s.fakeFetch.calls.some((c) => c.url.includes("wait=true"))).toBe(true);
    expect(s.state().boardMessageId).toBe("123456789");
    s.advance(120_000);
    await s.run();
    const patches = s.fakeFetch.calls.filter((c) => c.method === "PATCH");
    expect(patches.length).toBe(1);
    expect(patches[0].url).toContain("/messages/123456789");
    const creates = s.fakeFetch.calls.filter((c) => c.url.includes("wait=true"));
    expect(creates.length).toBe(1);
  });
});

describe("Webhook 失敗とキュー", () => {
  test("送信失敗はリトライ後キューに積まれ、次回実行で再送される", async () => {
    const s = setup({
      checks: [{ id: "disk", type: "resource", metric: "disk", path: "/", thresholdPct: 85 }],
    });
    s.providers.diskPct = 90;
    // -----------------------------------
    // その場リトライ (3回) + ボードも失敗
    // -----------------------------------
    s.fakeFetch.failNext = 10;
    await s.run();
    expect(s.state().queue.length).toBeGreaterThan(0);
    s.fakeFetch.failNext = 0;
    s.advance(10 * 60_000);
    await s.run();
    expect(s.state().queue.length).toBe(0);
  });
});

describe("dry-run 非汚染", () => {
  test("dry-run は対処・通知・状態保存をしない", async () => {
    const s = setup({ actions: { enabled: true } });
    s.cfg.dryRun = true;
    s.providers.pm2Status = "stopped";
    const r = await s.run();
    expect(r.results[0].status).toBe("failing");
    expect(s.providers.restartCalls).toEqual([]);
    expect(s.fakeFetch.calls).toEqual([]);
    expect(existsSync(join(s.dir, "state.json"))).toBe(false);
    expect(existsSync(join(s.dir, "events.jsonl"))).toBe(false);
  });
});

describe("利用者向けお知らせ", () => {
  test("継続時間を超えたら1回だけ出し、復旧で1回出す", async () => {
    const s = setup({
      publicNotice: { enabled: true, afterSec: 600 },
      checks: [{
        id: "health", type: "http", url: "http://127.0.0.1:8080/health",
        publicNotice: { feature: "Example API" },
      }],
    });
    s.providers.httpStatus = 500;
    // ----------------------
    // 発生直後: まだ出さない
    // ----------------------
    await s.run();
    let pub = s.fakeFetch.calls.filter((c) => c.url.includes("/public"));
    expect(pub.length).toBe(0);
    s.advance(11 * 60_000);
    // ------------------
    // 11分継続: 出す
    // ------------------
    await s.run();
    s.advance(60_000);
    // ------------------
    // 繰り返さない
    // ------------------
    await s.run();
    pub = s.fakeFetch.calls.filter((c) => c.url.includes("/public"));
    expect(pub.length).toBe(1);
    expect(pub[0].body).toContain("Example API");
    s.providers.httpStatus = 200;
    s.advance(60_000);
    await s.run();
    pub = s.fakeFetch.calls.filter((c) => c.url.includes("/public"));
    expect(pub.length).toBe(2);
    expect(pub[1].body).toContain("復旧");
  });
});

describe("ログ肥大", () => {
  test("上限超過で切り捨てる (actions 有効時)", async () => {
    const s = setup({
      actions: { enabled: true },
      checks: [{ id: "log", type: "log-file", path: "/tmp/example.log", maxBytes: 1000 }],
    });
    s.providers.fileSizes.set("/tmp/example.log", 5000);
    await s.run();
    expect(s.providers.truncated).toEqual(["/tmp/example.log"]);
  });
});

describe("状態とイベント", () => {
  test("events.jsonl と guard.log が書かれる", async () => {
    const s = setup();
    await s.run();
    expect(existsSync(join(s.dir, "events.jsonl"))).toBe(true);
    expect(readFileSync(join(s.dir, "guard.log"), "utf8")).toContain("example-bot: ok");
  });
});
