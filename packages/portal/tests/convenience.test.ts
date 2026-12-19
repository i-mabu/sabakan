// ------------------------------------------------------------
// 便利機能 1/2/3/9: guard 状態連携・障害タイムライン・横断ログ検索・ディスク内訳
// ------------------------------------------------------------
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig, type PortalConfig } from "../src/server/config";
import { openDatabase } from "../src/server/db";
import { mountInfos, parseMounts, resolveScanPath, scanDirectory, usagePct } from "../src/server/disk";
import { parseGuardEvents, parseGuardState, readGuardStatus } from "../src/server/guard";
import { compileMatcher, searchAllLogs, searchLocalLogs } from "../src/server/logsearch";
import { startPortalServer, type RunningPortal } from "../src/server/main";
import { buildTimeline, parseTimelineParams, thresholdIntervals } from "../src/server/timeline";

let base: string;
function cfg(env: Record<string, string> = {}, toml: Record<string, unknown> = {}): PortalConfig {
  return buildConfig(toml, {
    SABAKAN_PORTAL_NAME: "testhost",
    SABAKAN_PORTAL_ROOT: base,
    SABAKAN_PORTAL_DATA_DIR: join(base, "data"),
    SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy"),
    ...env,
  });
}
beforeAll(() => { base = mkdtempSync(join(tmpdir(), "portal-conv-")); });
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("guard 状態連携", () => {
  test("未設定なら disabled (非表示)", () => {
    const st = readGuardStatus(cfg());
    expect(st.configured).toBe(false);
    expect(st.state).toBe("disabled");
  });

  test("state.json / events.jsonl を解析し異常・最終対処を出す", () => {
    const dir = join(base, "guard1");
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      version: 1, lastRunAt: now - 60_000,
      incidents: {
        "app-process": { status: "failing", consecutiveFailures: 3, firstFailureAt: now - 900_000, lastActionAt: now - 300_000, actionAttempts: 2, publicActive: true, lastDetail: "stopped" },
        "disk-root": { status: "ok", consecutiveFailures: 0, actionAttempts: 0, publicActive: false },
      },
      queue: [{ id: "x", url: "https://example.com/hook" }],
    }));
    writeFileSync(join(dir, "events.jsonl"), [
      JSON.stringify({ at: new Date(now - 300_000).toISOString(), host: "testhost", checkId: "app-process", kind: "action", message: "restarted", dryRun: false }),
      "broken line",
      JSON.stringify({ at: new Date(now - 60_000).toISOString(), host: "testhost", kind: "run", message: "done", dryRun: false }),
    ].join("\n") + "\n");
    const st = readGuardStatus(cfg({ SABAKAN_PORTAL_GUARD_STATE_DIR: dir }), now);
    expect(st.state).toBe("failing");
    expect(st.counts).toEqual({ total: 2, ok: 1, failing: 1, unknown: 0 });
    expect(st.lastAction?.checkId).toBe("app-process");
    expect(st.recentEvents).toHaveLength(2);
    // -----------------------
    // queue の URL は出さない
    // -----------------------
    expect(JSON.stringify(st)).not.toContain("example.com");
  });

  test("不在は missing、dryRun 宣言で dry-run 表示、破損は corrupt", () => {
    const missing = readGuardStatus(cfg({ SABAKAN_PORTAL_GUARD_STATE_DIR: join(base, "nope") }));
    expect(missing.state).toBe("missing");
    expect(missing.degraded).toBe(true);
    expect(missing.dryRun).toBe(false);

    const dry = readGuardStatus(cfg({
      SABAKAN_PORTAL_GUARD_STATE_DIR: join(base, "nope2"), SABAKAN_PORTAL_GUARD_DRY_RUN: "1",
    }));
    expect(dry.state).toBe("missing");
    expect(dry.dryRun).toBe(true);
    expect(dry.error).toContain("dry-run");

    const dir = join(base, "guard-broken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), "{not json");
    const corrupt = readGuardStatus(cfg({ SABAKAN_PORTAL_GUARD_STATE_DIR: dir }));
    expect(corrupt.state).toBe("corrupt");
    expect(corrupt.degraded).toBe(true);
  });

  test("dryRunStateDir の出力を dry-run として読む / 古い最終実行は stale", () => {
    const dir = join(base, "guard-dry");
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      version: 1, lastRunAt: now - 10_000,
      incidents: { a: { status: "ok", consecutiveFailures: 0, actionAttempts: 0, publicActive: false } },
      queue: [],
    }));
    const st = readGuardStatus(cfg({
      SABAKAN_PORTAL_GUARD_STATE_DIR: join(base, "nope3"), SABAKAN_PORTAL_GUARD_DRY_RUN_STATE_DIR: dir,
    }), now);
    expect(st.state).toBe("ok");
    expect(st.dryRun).toBe(true);

    const stale = readGuardStatus(
      cfg({}, { guard: { stateDir: dir, staleAfterSec: 60 } }), now + 3600_000,
    );
    expect(stale.state).toBe("stale");
  });

  test("parseGuardState / parseGuardEvents の不正入力耐性", () => {
    expect(() => parseGuardState(null)).toThrow();
    const parsed = parseGuardState({ incidents: { x: "bad", y: { status: "weird" } } });
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0]!.status).toBe("ok");
    expect(parseGuardEvents(["", "{}", "not json"])).toEqual([]);
  });
});

describe("障害タイムライン", () => {
  test("しきい値超過区間の抽出 (欠測で分割)", () => {
    const min = 60_000;
    const points = [0, 1, 2, 3, 10, 11].map((i) => ({
      ts: i * min, cpu: i === 3 ? 10 : 99, mem: 50, disk: null,
    }));
    const iv = thresholdIntervals(points, { cpu: 95, mem: 90, disk: 90 });
    expect(iv).toHaveLength(2);
    expect(iv[0]).toMatchObject({ metric: "cpu", start: 0, end: 2 * min, peak: 99 });
    expect(iv[1]!.start).toBe(10 * min);
  });

  test("metric/guard/deploy/audit/alert を統合し種別フィルタできる", () => {
    const dir = join(base, "guard-tl");
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeFileSync(join(dir, "events.jsonl"), [
      JSON.stringify({ at: new Date(now - 1000).toISOString(), host: "h", checkId: "a", kind: "incident", message: "down", dryRun: false }),
      JSON.stringify({ at: new Date(now - 500).toISOString(), host: "h", kind: "run", message: "ok", dryRun: false }),
    ].join("\n") + "\n");
    const config = cfg(
      { SABAKAN_PORTAL_GUARD_STATE_DIR: dir, SABAKAN_PORTAL_DEPLOY_TARGETS: `app=${join(base, "app")}` },
    );
    mkdirSync(config.deployDir, { recursive: true });
    writeFileSync(join(config.deployDir, "state.json"), JSON.stringify({
      app: { last_deploy: { ts: now - 7200_000, file: "app.zip", copied: 3, skipped: 1, backup: null } },
    }));
    const db = openDatabase(join(base, "tl-data"));
    try {
      for (let i = 0; i < 3; i++) {
        db.query("INSERT INTO history (ts,cpu,mem,disk) VALUES (?,?,?,?)")
          .run(now - (10 - i) * 60_000, 99, 50, 50);
      }
      db.query("INSERT INTO audit (ts,actor,action,detail,ok) VALUES (?,?,?,?,?)")
        .run(now - 2000, "alice@example.com", "service.action", "pm2:app:restart", 1);
      db.query("INSERT INTO audit (ts,actor,action,detail,ok) VALUES (?,?,?,?,?)")
        .run(now - 3000, "alice@example.com", "deploy.apply", "app", 1);
      db.query("INSERT INTO alerts (ts,rule,level,message,value,notified) VALUES (?,?,?,?,?,?)")
        .run(now - 4000, "cpu", "warn", "cpu high", 99, 0);

      const all = buildTimeline(db, config, {
        from: now - 24 * 3600_000, to: now,
        kinds: new Set(["metric", "guard", "deploy", "audit", "alert"]), limit: 100,
      });
      const kinds = new Set(all.items.map((i) => i.kind));
      expect(kinds).toEqual(new Set(["metric", "guard", "deploy", "audit", "alert"]));
      // ------------------------------------------------------------
      // guard の run イベントは除外、deploy は監査+状態のどちらか1件以上
      // ------------------------------------------------------------
      expect(all.items.filter((i) => i.kind === "guard")).toHaveLength(1);
      expect(all.items[0]!.ts).toBeGreaterThanOrEqual(all.items[all.items.length - 1]!.ts);

      const onlyGuard = buildTimeline(db, config, {
        from: now - 24 * 3600_000, to: now, kinds: new Set(["guard"]), limit: 100,
      });
      expect(onlyGuard.items.every((i) => i.kind === "guard")).toBe(true);

      const limited = buildTimeline(db, config, {
        from: now - 24 * 3600_000, to: now,
        kinds: new Set(["metric", "guard", "deploy", "audit", "alert"]), limit: 2,
      });
      expect(limited.items).toHaveLength(2);
      expect(limited.truncated).toBe(true);
    } finally { db.close(); }
  });

  test("期間・種別パラメータ検証", () => {
    expect(() => parseTimelineParams(new URLSearchParams("from=10&to=5"))).toThrow();
    expect(() => parseTimelineParams(new URLSearchParams("kinds=bogus"))).toThrow();
    expect(parseTimelineParams(new URLSearchParams("")).limit).toBe(300);
  });
});

describe("横断ログ検索", () => {
  test("正規表現エラーは 400 相当、空クエリも拒否", () => {
    expect(() => compileMatcher("[", true)).toThrow(/正規表現/);
    expect(() => compileMatcher("", false)).toThrow();
    expect(compileMatcher("err.*x", true)("error x")).toBe(true);
  });

  test("guard ログを検索し件数上限で打ち切る", async () => {
    const dir = join(base, "guard-search");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "guard.log"),
      Array.from({ length: 10 }, (_, i) => `line ${i} ERROR happened`).join("\n") + "\n");
    const config = cfg({ SABAKAN_PORTAL_GUARD_STATE_DIR: dir });
    const res = await searchLocalLogs(config, {
      query: "ERROR", regex: false, limit: 3, scanLines: 100, kinds: new Set(["guard"]), source: null,
    });
    expect(res.hits).toHaveLength(3);
    expect(res.truncated).toBe(true);
    expect(res.hits[0]!.kind).toBe("guard");
  });

  test("全台検索の部分失敗 (旧版ピア) を台ごとに表示", async () => {
    const config = cfg({ SABAKAN_PORTAL_PEERS: "testhost=127.0.0.1,peer-b=peer-b.example.invalid" });
    const fakeFetch = async () => new Response("not found", { status: 404 });
    const res = await searchAllLogs(config, "127.0.0.1", {
      query: "nothing-matches-this", regex: false, limit: 10, scanLines: 10, kinds: null, source: null,
    }, null, fakeFetch as unknown as typeof fetch);
    expect(res.hosts).toHaveLength(2);
    expect(res.hosts[0]!.ok).toBe(true);
    expect(res.hosts[1]!.ok).toBe(false);
    expect(res.hosts[1]!.error).toContain("旧版");
  });
});

describe("ディスク内訳", () => {
  test("/proc/mounts 解析と使用率計算", () => {
    const mounts = parseMounts([
      "/dev/sda1 / ext4 rw 0 0",
      "proc /proc proc rw 0 0",
      "/dev/sdb1 /mnt/my\\040disk xfs rw 0 0",
      "tmpfs /run tmpfs rw 0 0",
    ].join("\n"));
    expect(mounts.map((m) => m.mountPoint)).toEqual(["/", "/mnt/my disk", "/run"]);
    expect(usagePct(50, 200)).toBe(25);
    expect(usagePct(1, 0)).toBeNull();
    expect(usagePct(22629, -1)).toBeNull();
    const infos = mountInfos("/dev/sda1 / ext4 rw 0 0\n");
    expect(infos).toHaveLength(1);
    expect(infos[0]!.total).toBeGreaterThan(0);
    expect(infos[0]!.inodesTotal).toBeGreaterThanOrEqual(0);
  });

  test("ディレクトリ集計: Top・合計・symlink を辿らない・上限打ち切り", () => {
    const root = join(base, "diskroot");
    mkdirSync(join(root, "big", "sub"), { recursive: true });
    mkdirSync(join(root, "small"), { recursive: true });
    writeFileSync(join(root, "big", "a.bin"), Buffer.alloc(3000));
    writeFileSync(join(root, "big", "sub", "b.bin"), Buffer.alloc(2000));
    writeFileSync(join(root, "small", "c.bin"), Buffer.alloc(100));
    writeFileSync(join(root, "top.bin"), Buffer.alloc(50));
    symlinkSync(join(root, "big"), join(root, "link-to-big"));
    const res = scanDirectory(root, { timeoutMs: 10_000 });
    expect(res.totalBytes).toBe(5150);
    expect(res.fileCount).toBe(4);
    expect(res.topDirs[0]).toMatchObject({ path: join(root, "big"), bytes: 5000 });
    expect(res.truncated).toBe(false);

    const capped = scanDirectory(root, { timeoutMs: 10_000, maxEntries: 2 });
    expect(capped.truncated).toBe(true);
  });

  test("走査対象は disk.paths 配下に制限", () => {
    const config = cfg({}, { disk: { paths: [join(base, "diskroot")] } });
    expect(resolveScanPath(config, join(base, "diskroot", "big"))).toContain("big");
    expect(() => resolveScanPath(config, base)).toThrow(/範囲外/);
    expect(() => resolveScanPath(config, join(base, "no-such"))).toThrow();
  });
});

describe("HTTP 結合 (便利機能)", () => {
  let portal: RunningPortal;
  let origin: string;
  beforeAll(async () => {
    const dir = join(base, "guard-http");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "guard.log"), "hello ERROR world\nplain line\n");
    const config = cfg({
      SABAKAN_PORTAL_GUARD_STATE_DIR: dir,
      SABAKAN_PORTAL_PEERS: "testhost=127.0.0.1",
      SABAKAN_PORTAL_DISK_PATHS: base,
    });
    portal = await startPortalServer(config, {
      port: 0, bindIp: "127.0.0.1", enableTimers: false,
      assets: { "index.html": Buffer.from("<html>portal</html>").toString("base64") },
      webDistDir: join(base, "no-web-dist"),
    });
    origin = `http://127.0.0.1:${portal.port}`;
  });
  afterAll(async () => { await portal.stop(); });

  test("guard / timeline / disk / logs search・download・follow", async () => {
    const guard = await (await fetch(`${origin}/api/v2/guard`)).json() as any;
    expect(guard.configured).toBe(true);
    // ----------------------------
    // state.json なし・events なし
    // ----------------------------
    expect(guard.state).toBe("missing");

    const summary = await (await fetch(`${origin}/api/v2/summary`)).json() as any;
    expect(summary.guard.state).toBe("missing");

    const timeline = await (await fetch(`${origin}/api/v2/timeline`)).json() as any;
    expect(Array.isArray(timeline.items)).toBe(true);
    expect((await fetch(`${origin}/api/v2/timeline?kinds=bogus`)).status).toBe(400);

    const disk = await (await fetch(`${origin}/api/v2/disk`)).json() as any;
    expect(Array.isArray(disk.mounts)).toBe(true);
    // --------------------------
    // 手動実行前はキャッシュなし
    // --------------------------
    expect(disk.scan).toBeNull();
    const scanRes = await fetch(`${origin}/api/v2/disk/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Request": "1" },
      body: JSON.stringify({ path: base }),
    });
    const scanned = await scanRes.json() as any;
    expect(scanned.scan.totalBytes).toBeGreaterThan(0);
    const disk2 = await (await fetch(`${origin}/api/v2/disk`)).json() as any;
    expect(disk2.scanCached).toBe(true);

    const search = await (await fetch(
      `${origin}/api/v2/logs/search/all?q=ERROR&kinds=guard`,
    )).json() as any;
    expect(search.totalHits).toBe(1);
    expect((await fetch(`${origin}/api/v2/logs/search?q=%5B&regex=1`)).status).toBe(400);

    const dl = await fetch(`${origin}/api/v2/logs/download?source=guard:log`);
    expect(dl.headers.get("content-disposition")).toContain("attachment");
    expect(await dl.text()).toContain("hello ERROR world");

    // ------------------------
    // SSE follow: 追記行が届く
    // ------------------------
    const ac = new AbortController();
    const followRes = await fetch(`${origin}/api/v2/logs/follow?source=guard:log`, { signal: ac.signal });
    expect(followRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = followRes.body!.getReader();
    const readUntil = async (needle: string) => {
      let buf = "";
      const deadline = Date.now() + 5000;
      while (!buf.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      return buf;
    };
    expect(await readUntil("hello")).toContain("event: hello");
    appendFileSync(join(base, "guard-http", "guard.log"), "followed line xyz\n");
    expect(await readUntil("followed line xyz")).toContain("event: line");
    ac.abort();
  });
});
