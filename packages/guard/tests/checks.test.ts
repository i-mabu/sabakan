import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateCheck } from "../src/checks.ts";
import { buildConfig, ConfigError } from "../src/config.ts";
import { runGuard } from "../src/engine.ts";
import { Notifier } from "../src/notify.ts";
import {
  certificateFromPem,
  parseListeningPorts,
  parseSystemctlShow,
  parseSystemdTimestamp,
} from "../src/providers.ts";
import { StateStore, sanitizeState } from "../src/state.ts";
import { makeConfig, makeFakeFetch, makeFakeProviders, tmpStateDir } from "./helpers.ts";

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function checkOf(raw: Record<string, unknown>) {
  return buildConfig({ checks: [raw] }, {}, "/tmp").checks[0];
}

describe("新チェックの設定", () => {
  test("既定値と正規化", () => {
    const cert = checkOf({ type: "certificate", host: "example.com" });
    expect(cert.port).toBe(443);
    expect(cert.warnDays).toBe(14);
    // ------------------
    // 対処は opt-in のみ
    // ------------------
    expect(cert.action).toBeUndefined();

    const inode = checkOf({ type: "inode" });
    expect(inode.path).toBe("/");
    expect(inode.thresholdPct).toBe(85);

    const ports = checkOf({ type: "listening-port", ports: [443, 22, 443] });
    expect(ports.ports).toEqual([443, 22]);
    expect(ports.detectUnexpected).toBe(false);
    expect(ports.protocol).toBe("tcp");

    const timer = checkOf({ type: "systemd-timer", target: "example" });
    expect(timer.units).toEqual(["example.timer"]);
    expect(timer.checkLastResult).toBe(true);

    const allTimers = checkOf({ type: "systemd-timer" });
    expect(allTimers.units).toBeUndefined();
  });

  test("不正な組み合わせはエラー", () => {
    expect(() => checkOf({ type: "certificate" })).toThrow(ConfigError);
    expect(() => checkOf({ type: "certificate", host: "example.com", path: "/tmp/cert.pem" })).toThrow(ConfigError);
    expect(() => checkOf({ type: "listening-port" })).toThrow(ConfigError);
    expect(() => checkOf({ type: "listening-port", ports: [0] })).toThrow(ConfigError);
    expect(() => checkOf({ type: "listening-port", ports: [70000] })).toThrow(ConfigError);
    expect(() => checkOf({ type: "listening-port", ports: [80], protocol: "sctp" })).toThrow(ConfigError);
  });

  test("dryRunStateDir は環境変数優先・stateDir と同じなら警告", () => {
    const cfg = buildConfig(
      { stateDir: "/tmp/state", dryRunStateDir: "/tmp/state", checks: [{ type: "inode" }] },
      {},
      "/tmp",
    );
    expect(cfg.warnings.some((w) => w.includes("dryRunStateDir"))).toBe(true);
    const cfg2 = buildConfig(
      { dryRunStateDir: "/tmp/a", checks: [{ type: "inode" }] },
      { SABAKAN_GUARD_DRY_RUN_STATE_DIR: "/tmp/b" },
      "/tmp",
    );
    expect(cfg2.dryRunStateDir).toBe("/tmp/b");
  });
});

describe("証明書期限チェック", () => {
  const check = () => checkOf({ id: "cert", type: "certificate", host: "example.com", warnDays: 14 });

  test("ok / 期限接近で failing / 期限切れで failing / 取得失敗は unknown", async () => {
    const p = makeFakeProviders();
    p.certNotAfter = NOW + 90 * DAY;
    let r = await evaluateCheck(check(), p, NOW);
    expect(r.status).toBe("ok");
    expect(r.data?.daysRemaining).toBe(90);

    p.certNotAfter = NOW + 7 * DAY;
    r = await evaluateCheck(check(), p, NOW);
    expect(r.status).toBe("failing");
    expect(r.detail).toContain("残り 7日");

    p.certNotAfter = NOW - DAY;
    r = await evaluateCheck(check(), p, NOW);
    expect(r.status).toBe("failing");
    expect(r.detail).toContain("期限切れ");

    p.certFails = true;
    r = await evaluateCheck(check(), p, NOW);
    expect(r.status).toBe("unknown");
  });

  test("PEM ファイルから期限を取り出す", () => {
    // --------------------------------------------------------
    // テスト用自己署名証明書 (公開証明書のみ。期限 2036-12-09)
    // --------------------------------------------------------
    const pem = `-----BEGIN CERTIFICATE-----
MIIDDTCCAfWgAwIBAgIUPaqEfaxi8ePZslklxu55Tw1fJI0wDQYJKoZIhvcNAQEL
BQAwFjEUMBIGA1UEAwwLZXhhbXBsZS5jb20wHhcNMjYxMjEyMDQwMjExWhcNMzYx
MjA5MDQwMjExWjAWMRQwEgYDVQQDDAtleGFtcGxlLmNvbTCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBAJx93HYqVR4bOVEWfm2ed6sytHVwWsuNJwkZGFSz
ba1LC1RbvhlmQSVAco77gieVg03PulPTsSpCjIXxibEBjOnsq1WYHS1i1pDsHKG1
ZftYNw1jISNOtmiMUXObSjlQrjjFgUArvGywo9VLCxUZYx3IFw4I9j7WnkDtCCqu
wavN2/tXvKupF/AUzbdmUGZ4w5mU64pEwMeWNOAT1MpMgPojGEu/wzKF+Kknbyv5
bUAiyPy3qDGPZBd5whIAH+6h4czunbCBNY3NIgVRtweSRNXTblq++CCYbxJ+wCtX
415mRcIRdeNipy0czsigBPslDiFMH+XrZ5lkn7bbX8Q0X4sCAwEAAaNTMFEwHQYD
VR0OBBYEFJlqluFKFsfomsolye9KCxcyFxTKMB8GA1UdIwQYMBaAFJlqluFKFsfo
msolye9KCxcyFxTKMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEB
AEaCtB/mFv0oxhpdTWize5a424k+ng2Rejo5ktLl1RfOn0zjOwxt9olArGdk4RgI
u70gVlwKpw7axnnsovR3BTKkSOPyeYAit1R1AcMzQ/sVGAXYadTIE5s1tBdl5RqM
02nXQfvHcjEGugdE2U8PCDktuWXAJVrPCyBL145Eafoyjkc2iuQBfddVguQKBZXz
I7sKj3jYibehanm7eCukoLClXWVM9rtAnEvYboAg17xAHtitRztdavmVx3bPhv2E
QuG0CxQAEhopaIwAR/2UOrJf93f1ck0x3xKnzqwZQCIej8jsN/XOaIjtVVDcN14X
7nCorAYnL9h3ET0ka0KYBgI=
-----END CERTIFICATE-----`;
    const r = certificateFromPem(pem);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(new Date(r.value.notAfter).toISOString()).toBe("2036-12-09T04:02:11.000Z");
      expect(r.value.subject).toContain("example.com");
    }
    expect(certificateFromPem("not a cert").ok).toBe(false);
  });
});

describe("inode チェック", () => {
  test("ok / 閾値以上で failing / 取得失敗は unknown", async () => {
    const check = checkOf({ id: "inode-root", type: "inode", path: "/", thresholdPct: 85 });
    const p = makeFakeProviders();
    p.inodePct = 50;
    expect((await evaluateCheck(check, p, NOW)).status).toBe("ok");
    p.inodePct = 90;
    const r = await evaluateCheck(check, p, NOW);
    expect(r.status).toBe("failing");
    expect(r.data?.usedPct).toBe(90);
    p.inodeFails = true;
    expect((await evaluateCheck(check, p, NOW)).status).toBe("unknown");
  });
});

describe("待ち受けポートチェック", () => {
  test("期待ポート有無と想定外検知 (任意設定)", async () => {
    const p = makeFakeProviders();
    p.listening = [22, 443, 8080];
    const base = { id: "ports", type: "listening-port", ports: [22, 443] };
    // --------------------------------------
    // 既定では想定外ポート (8080) は無視する
    // --------------------------------------
    expect((await evaluateCheck(checkOf(base), p, NOW)).status).toBe("ok");
    // -----------------------------------------------------------
    // 想定外検知を有効化すると failing。allowedPorts で許容できる
    // -----------------------------------------------------------
    const strict = checkOf({ ...base, detectUnexpected: true });
    const r = await evaluateCheck(strict, p, NOW);
    expect(r.status).toBe("failing");
    expect(r.data?.unexpectedPorts).toEqual([8080]);
    const allowed = checkOf({ ...base, detectUnexpected: true, allowedPorts: [8080] });
    expect((await evaluateCheck(allowed, p, NOW)).status).toBe("ok");
    // --------------------------------
    // 期待ポートが閉じていれば failing
    // --------------------------------
    p.listening = [22];
    const missing = await evaluateCheck(checkOf(base), p, NOW);
    expect(missing.status).toBe("failing");
    expect(missing.data?.missingPorts).toEqual([443]);
    // ------------------
    // 取得失敗は unknown
    // ------------------
    p.listeningFails = true;
    expect((await evaluateCheck(checkOf(base), p, NOW)).status).toBe("unknown");
  });

  test("ss 出力の形式揺れを解析する", () => {
    const out = [
      "Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=100,fd=3))',
      'tcp LISTEN 0 4096 [::]:443 [::]:* users:(("bun",pid=200,fd=10))',
      'udp UNCONN 0 0 0.0.0.0:53 0.0.0.0:* users:(("named",pid=300,fd=5))',
    ].join("\n");
    const list = parseListeningPorts(out);
    expect(list.map((l) => [l.protocol, l.port])).toEqual([
      ["tcp", 22],
      ["tcp", 443],
      ["udp", 53],
    ]);
    expect(list[0].process).toBe("sshd");
    expect(list[1].address).toBe("[::]");

    // ------------------
    // State 列なし形式
    // ------------------
    const noState = [
      "Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      '0 4096 127.0.0.1:8800 0.0.0.0:* users:(("bun",pid=200,fd=11))',
    ].join("\n");
    expect(parseListeningPorts(noState).map((l) => l.port)).toEqual([8800]);
  });
});

describe("systemd タイマーチェック", () => {
  test("ok / 最終結果失敗 / 指定タイマー inactive・不存在 / 取得失敗 unknown", async () => {
    const p = makeFakeProviders();
    const specified = checkOf({ id: "timers", type: "systemd-timer", units: ["example.timer"] });
    let r = await evaluateCheck(specified, p, NOW);
    expect(r.status).toBe("ok");
    const timers = r.data?.timers as Record<string, unknown>[];
    expect(timers[0].unit).toBe("example.timer");
    expect(timers[0].nextElapseAt).toBe(new Date(1_700_003_600_000).toISOString());
    expect(timers[0].lastResult).toBe("success");

    // ------------------------------
    // 起動先サービスの最終結果が失敗
    // ------------------------------
    p.timers = [{ ...p.timers[0], lastResult: "exit-code", lastExecStatus: 1 }];
    r = await evaluateCheck(specified, p, NOW);
    expect(r.status).toBe("failing");
    expect(r.data?.failedUnits).toEqual(["example.timer"]);
    // --------------------------------
    // checkLastResult=false なら見ない
    // --------------------------------
    const ignore = checkOf({ id: "timers", type: "systemd-timer", units: ["example.timer"], checkLastResult: false });
    expect((await evaluateCheck(ignore, p, NOW)).status).toBe("ok");

    // -----------------------
    // 指定タイマーが inactive
    // -----------------------
    p.timers = [{ ...p.timers[0], lastResult: "success", activeState: "inactive", subState: "dead" }];
    expect((await evaluateCheck(specified, p, NOW)).status).toBe("failing");
    // ------------------------------------------------------------
    // 全件モードでは inactive は既定で許容する (意図的に止めたタイマーが多いため)
    // ------------------------------------------------------------
    const all = checkOf({ id: "timers", type: "systemd-timer" });
    expect((await evaluateCheck(all, p, NOW)).status).toBe("ok");

    // ----------------------
    // 存在しない指定タイマー
    // ----------------------
    const missing = checkOf({ id: "timers", type: "systemd-timer", units: ["nope.timer"] });
    expect((await evaluateCheck(missing, p, NOW)).status).toBe("failing");

    p.timersFails = true;
    expect((await evaluateCheck(specified, p, NOW)).status).toBe("unknown");
  });

  test("systemctl show とタイムスタンプの解析", () => {
    const out = [
      "Id=example.timer",
      "LoadState=loaded",
      "ActiveState=active",
      "SubState=waiting",
      "Result=success",
      "Unit=example.service",
      "NextElapseUSecRealtime=Wed 2026-12-16 03:00:00 JST",
      "LastTriggerUSec=n/a",
      "",
      "Id=other.timer",
      "LoadState=not-found",
      "ActiveState=inactive",
      "SubState=dead",
    ].join("\n");
    const map = parseSystemctlShow(out);
    expect(map.get("example.timer")?.Unit).toBe("example.service");
    expect(map.get("other.timer")?.LoadState).toBe("not-found");

    expect(parseSystemdTimestamp("n/a")).toBeUndefined();
    expect(parseSystemdTimestamp("0")).toBeUndefined();
    expect(parseSystemdTimestamp("@1700000000")).toBe(1_700_000_000_000);
    expect(parseSystemdTimestamp("Wed 2026-12-16 03:00:00 JST")).toBe(
      new Date("2026-12-16T03:00:00").getTime(),
    );
  });
});

describe("新チェックへの既存機構の適用と状態形式", () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const dir = tmpStateDir();
    const cfg = makeConfig(dir, overrides);
    const providers = makeFakeProviders();
    const fakeFetch = makeFakeFetch();
    const notifier = new Notifier(fakeFetch.fetch, async () => {});
    let now = NOW;
    return {
      dir, cfg, providers, fakeFetch,
      run: () => runGuard(cfg, { providers, notifier, now: () => now, log: () => {} }),
      advance: (ms: number) => { now += ms; },
      state: () => new StateStore(dir).load(),
    };
  }

  test("証明書 failing は通知抑制・復旧通知が効き、state にスナップショットが残る", async () => {
    const s = setup({
      checks: [
        { id: "cert", type: "certificate", host: "example.com", warnDays: 14 },
        { id: "timers", type: "systemd-timer" },
      ],
    });
    s.providers.certNotAfter = NOW + 3 * DAY;
    await s.run();
    s.advance(60_000);
    await s.run();
    const posts = s.fakeFetch.calls.filter((c) => c.method === "POST" && !c.url.includes("wait=true"));
    // ----------------------------
    // クールダウン中は再通知しない
    // ----------------------------
    expect(posts.length).toBe(1);

    const state = s.state();
    expect(state.dryRun).toBe(false);
    expect(state.host).toBe("host-a");
    expect(state.actionsEnabled).toBe(false);
    expect(state.lastRunSummary).toMatchObject({ dryRun: false, total: 2, failing: 1, ok: 1 });
    expect(state.checks?.cert.status).toBe("failing");
    // -----------------------------
    // 2回目実行時点 (60秒経過) の値
    // -----------------------------
    expect(state.checks?.cert.data?.daysRemaining).toBe(2);
    const timers = state.checks?.timers.data?.timers as Record<string, unknown>[];
    expect(timers[0].nextElapseAt).toBeTruthy();
    expect(state.incidents.cert.lastStatus).toBe("failing");
    expect(state.incidents.cert.lastCheckedAt).toBe(NOW + 60_000);

    // ---------------------------------------
    // events.jsonl の incident に観測値が載る
    // ---------------------------------------
    const events = readFileSync(join(s.dir, "events.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l));
    const incident = events.find((e) => e.kind === "incident");
    expect(incident.data.daysRemaining).toBe(3);
    expect(events.some((e) => e.kind === "run" && e.data.total === 2)).toBe(true);

    // ------------------
    // 復旧通知
    // ------------------
    s.providers.certNotAfter = NOW + 90 * DAY;
    s.advance(60_000);
    await s.run();
    const all = s.fakeFetch.calls.filter((c) => c.method === "POST" && !c.url.includes("wait=true"));
    expect(all.length).toBe(2);
    expect(all[1].body).toContain("復旧");
  });

  test("対処 opt-in の新チェックにもクールダウン/バックオフが効く", async () => {
    const s = setup({
      actions: { enabled: true, restartCooldownSec: 1800, backoffBaseSec: 300 },
      checks: [{
        id: "ports", type: "listening-port", ports: [443],
        action: { kind: "restart", manager: "pm2", target: "example-api" },
      }],
    });
    s.providers.listening = [22];
    s.providers.restartFails = true;
    await s.run();
    expect(s.providers.restartCalls).toEqual(["pm2:example-api"]);
    // ------------------
    // バックオフ中
    // ------------------
    s.advance(60_000);
    await s.run();
    expect(s.providers.restartCalls.length).toBe(1);
    const inc = s.state().incidents.ports;
    expect(inc.lastActionOk).toBe(false);
    expect(inc.lastActionKind).toBe("restart");
    expect(inc.lastActionDetail).toContain("対処失敗");
  });

  test("dry-run 専用出力先: 本番を汚染せず dry-run 状態が読める", async () => {
    const dryDir = tmpStateDir();
    const s = setup({
      dryRunStateDir: dryDir,
      actions: { enabled: true },
      checks: [
        { id: "cert", type: "certificate", host: "example.com" },
        { id: "timers", type: "systemd-timer" },
      ],
    });
    s.cfg.dryRun = true;
    s.providers.certNotAfter = NOW + 3 * DAY;
    const r = await s.run();
    expect(r.results[0].status).toBe("failing");
    // ------------------
    // 通知しない
    // ------------------
    expect(s.fakeFetch.calls).toEqual([]);
    // ------------------------
    // 本番側には何も書かれない
    // ------------------------
    expect(existsSync(join(s.dir, "state.json"))).toBe(false);
    expect(existsSync(join(s.dir, "events.jsonl"))).toBe(false);
    expect(existsSync(join(s.dir, "guard.log"))).toBe(false);
    // ------------------------------------------------------------
    // dry-run 側に dryRun=true の状態が書かれ、キューは持ち込まれない
    // ------------------------------------------------------------
    const dryState = new StateStore(dryDir).load();
    expect(dryState.dryRun).toBe(true);
    expect(dryState.queue).toEqual([]);
    expect(dryState.boardMessageId).toBeUndefined();
    expect(dryState.lastRunSummary?.dryRun).toBe(true);
    expect(dryState.checks?.timers.data?.timers).toBeTruthy();
    const dryEvents = readFileSync(join(dryDir, "events.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l));
    expect(dryEvents.every((e) => e.dryRun === true)).toBe(true);

    // -----------------------------------------------------
    // 2回目は dry-run 状態を引き継ぐ (連続失敗が積み上がる)
    // -----------------------------------------------------
    s.advance(60_000);
    await s.run();
    expect(new StateStore(dryDir).load().incidents.cert.consecutiveFailures).toBe(2);
    expect(existsSync(join(s.dir, "state.json"))).toBe(false);
  });

  test("dryRunStateDir が stateDir と同じ場合は何も書かない", async () => {
    const s = setup({ checks: [{ id: "inode-root", type: "inode" }] });
    s.cfg.dryRun = true;
    s.cfg.dryRunStateDir = s.dir;
    s.providers.inodePct = 99;
    await s.run();
    expect(existsSync(join(s.dir, "state.json"))).toBe(false);
    expect(existsSync(join(s.dir, "events.jsonl"))).toBe(false);
  });

  test("dry-run は本番の破損 state.json を rename しない", async () => {
    const s = setup({ checks: [{ id: "inode-root", type: "inode" }] });
    writeFileSync(join(s.dir, "state.json"), "{broken");
    s.cfg.dryRun = true;
    await s.run();
    expect(readFileSync(join(s.dir, "state.json"), "utf8")).toBe("{broken");
  });

  test("旧形式 state.json (新フィールドなし) も読める / 新フィールドはサニタイズされる", () => {
    const old = sanitizeState({
      version: 1,
      incidents: { a: { status: "ok", consecutiveFailures: 0 } },
      queue: [],
      lastRunAt: 123,
    });
    expect(old.lastRunAt).toBe(123);
    expect(old.checks).toBeUndefined();

    const s = sanitizeState({
      version: 1,
      incidents: { a: { status: "ok", lastStatus: "bogus", lastData: { x: 1 }, lastActionOk: "yes" } },
      queue: [],
      dryRun: true,
      checks: {
        a: { type: "certificate", label: "a", status: "failing", detail: "d", summary: "s", checkedAt: 5, data: { daysRemaining: 3 } },
        bad: { status: "bogus", checkedAt: 5 },
      },
      lastRunSummary: { at: 5, dryRun: true, total: 1, ok: 0, failing: 1, unknown: 0, skipped: 0, queuedDeliveries: 0 },
    });
    expect(s.dryRun).toBe(true);
    expect(s.incidents.a.lastStatus).toBeUndefined();
    expect(s.incidents.a.lastData).toEqual({ x: 1 });
    expect(s.incidents.a.lastActionOk).toBeUndefined();
    expect(s.checks?.a.data?.daysRemaining).toBe(3);
    expect(s.checks?.bad).toBeUndefined();
    expect(s.lastRunSummary?.failing).toBe(1);
  });
});
