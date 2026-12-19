// ------------------------------------------------------------
// 便利機能 4/5/6/7/10: 差分/復元/ロールバック、設定 GUI、一括操作、自己アップデート、Web Push
// ------------------------------------------------------------
import { afterAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { runBulk, validateBulkOperation } from "../src/server/bulk";
import { buildConfig } from "../src/server/config";
import { DeployManager } from "../src/server/deploy";
import { openDatabase } from "../src/server/db";
import {
  b64urlDecode, b64urlEncode, encryptPushPayload, PushManager, validateSubscription,
} from "../src/server/push";
import { SelfUpdater, sha256Hex } from "../src/server/selfupdate";
import { serializeToml, SettingsService } from "../src/server/settings";
import { parseTarGz } from "../src/server/tar";
import { makeZip } from "./helpers";

const bases: string[] = [];
function tmpBase(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  bases.push(dir);
  return dir;
}
afterAll(() => { for (const d of bases) rmSync(d, { recursive: true, force: true }); });

function deploySetup(extraToml: Record<string, unknown> = {}, healthDeps = {}) {
  const base = tmpBase("portal-conv-");
  const targetDir = join(base, "bot");
  mkdirSync(join(targetDir, "venv"), { recursive: true });
  writeFileSync(join(targetDir, "main.py"), "old");
  writeFileSync(join(targetDir, "same.py"), "same");
  writeFileSync(join(targetDir, "extra.py"), "keep-me");
  writeFileSync(join(targetDir, ".env"), "TOKEN=keep");
  writeFileSync(join(targetDir, "venv", "marker"), "v");
  const cfg = buildConfig({
    deployTargets: [{ name: "bot", dir: targetDir, protect: ["start.sh"], ...extraToml }],
  }, {
    SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy"),
    SABAKAN_PORTAL_DATA_DIR: join(base, "data"),
  });
  return { base, targetDir, cfg, manager: new DeployManager(cfg, healthDeps) };
}

function stage(manager: DeployManager, base: string, entries: Parameters<typeof makeZip>[0]) {
  const tmp = join(base, `upload-${Math.random()}.tmp`);
  writeFileSync(tmp, makeZip(entries));
  return manager.stageUpload("bot", "bot.zip", tmp);
}

describe("デプロイ差分プレビュー", () => {
  test("追加/変更/同一/保護/残留を分類する", () => {
    const { base, manager } = deploySetup();
    const inspected = stage(manager, base, [
      { name: "main.py", content: "new" },
      { name: "same.py", content: "same" },
      { name: "added.py", content: "a" },
      { name: ".env", content: "TOKEN=evil" },
    ]);
    const diff = inspected.diff!;
    expect(diff.added.map((f) => f.path)).toEqual(["added.py"]);
    expect(diff.modified.map((f) => f.path)).toEqual(["main.py"]);
    expect(diff.unchanged.map((f) => f.path)).toEqual(["same.py"]);
    expect(diff.protectedSkipped.map((f) => f.path)).toEqual([".env"]);
    // ------------------
    // 反映は上書きのみ
    // ------------------
    expect(diff.deleted).toEqual([]);
    const retained = diff.retained.map((f) => f.path);
    expect(retained).toContain("extra.py");
    // -------------------
    // 中身は走査せず 1 件
    // -------------------
    expect(retained).toContain("venv/");
    expect(diff.retained.find((f) => f.path === "venv/")?.protected).toBe(true);
    // ------------------------------------------------------------
    // .env は ZIP 内にあるため protectedSkipped 側で示され、retained には重複しない
    // ------------------------------------------------------------
    expect(retained).not.toContain(".env");
    expect(manager.diff("bot").modified).toHaveLength(1);
  });
});

describe("バックアップ復元と自動ロールバック", () => {
  test("復元: 保護維持・余分削除・安全バックアップ作成", async () => {
    const { base, targetDir, manager } = deploySetup();
    stage(manager, base, [{ name: "main.py", content: "v2" }]);
    const applied = await manager.apply("bot");
    expect(readFileSync(join(targetDir, "main.py"), "utf-8")).toBe("v2");
    writeFileSync(join(targetDir, ".env"), "TOKEN=current");
    writeFileSync(join(targetDir, "junk.py"), "junk");
    rmSync(join(targetDir, "extra.py"));

    const restored = await manager.restore("bot", applied.backup!);
    expect(restored.rolledBack).toBe(false);
    expect(readFileSync(join(targetDir, "main.py"), "utf-8")).toBe("old");
    expect(readFileSync(join(targetDir, "extra.py"), "utf-8")).toBe("keep-me");
    expect(existsSync(join(targetDir, "junk.py"))).toBe(false);
    expect(restored.removed).toContain("junk.py");
    // ----------------------------------------------------------
    // 保護対象 .env はバックアップの値で上書きされず現在値のまま
    // ----------------------------------------------------------
    expect(readFileSync(join(targetDir, ".env"), "utf-8")).toBe("TOKEN=current");
    expect(restored.protectedKept).toContain(".env");
    expect(restored.safetyBackup).toEndWith(".tar.gz");
    expect(existsSync(join(base, "deploy", "backups", restored.safetyBackup!))).toBe(true);
    expect(existsSync(join(targetDir, "venv", "marker"))).toBe(true);
  });

  test("対象外バックアップ名は拒否", async () => {
    const { manager } = deploySetup();
    await expect(manager.restore("bot", "../etc/passwd")).rejects.toThrow();
    await expect(manager.restore("bot", "other-20260101-000000.tar.gz")).rejects.toThrow();
    await expect(manager.restore("bot", "bot-20990101-000000-000.tar.gz")).rejects.toThrow();
  });

  test("ヘルスチェック失敗で反映前へ自動ロールバック", async () => {
    const { base, targetDir, manager } = deploySetup({
      healthCmd: "false", healthRetries: 1, healthTimeoutMs: 1000,
    });
    stage(manager, base, [{ name: "main.py", content: "broken" }]);
    const applied = await manager.apply("bot");
    expect(applied.health?.configured).toBe(true);
    expect(applied.health?.ok).toBe(false);
    expect(applied.rolledBack).toBe(true);
    expect(readFileSync(join(targetDir, "main.py"), "utf-8")).toBe("old");
    expect(readFileSync(join(targetDir, ".env"), "utf-8")).toBe("TOKEN=keep");
  });

  test("ヘルスチェック URL 成功時はロールバックしない", async () => {
    const fetchFn = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const { base, targetDir, manager } = deploySetup(
      { healthUrl: "http://127.0.0.1:9/health", healthRetries: 1 }, { fetchFn },
    );
    stage(manager, base, [{ name: "main.py", content: "v2" }]);
    const applied = await manager.apply("bot");
    expect(applied.health?.ok).toBe(true);
    expect(applied.rolledBack).toBe(false);
    expect(readFileSync(join(targetDir, "main.py"), "utf-8")).toBe("v2");
  });

  test("tar の ../ エントリは拒否", () => {
    const header = Buffer.alloc(512);
    header.write("../evil.py", 0, 100, "utf-8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("00000000000\0", 124, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    const gz = gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
    expect(() => parseTarGz(gz)).toThrow();
  });
});

describe("設定 GUI (TOML 安全読み書き)", () => {
  function settingsSetup() {
    const base = tmpBase("portal-settings-");
    const configPath = join(base, "portal.toml");
    writeFileSync(configPath, [
      'name = "host-a"',
      'services = ["a.service"]',
      'webhookUrl = "https://example.com/hook/secret-value"',
      "",
      "[alerts]",
      "cpuPct = 95",
      "",
      "[[peers]]",
      'name = "host-a"',
      'host = "host-a.example-tailnet.ts.net"',
      "",
    ].join("\n"), { mode: 0o600 });
    const cfg = buildConfig(Bun.TOML.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>,
      {}, { cwd: base, configPath });
    cfg.features.configEdit = true;
    return { base, configPath, cfg, svc: new SettingsService(cfg) };
  }

  test("保存: 検証・バックアップ・秘密除去・即時反映/再起動要否", () => {
    const { base, configPath, cfg, svc } = settingsSetup();
    const view = svc.view();
    // -----------------------
    // TOML の秘密は読まれない
    // -----------------------
    expect(view.webhookConfigured).toBe(false);
    expect(JSON.stringify(view)).not.toContain("secret-value");

    const res = svc.save({
      services: ["b.service"],
      alerts: { cpuPct: 80 },
      features: { bulkActions: true },
      confirm: true,
    });
    expect(res.backup).toContain("portal.toml.bak-");
    expect(existsSync(join(base, res.backup!))).toBe(true);
    expect(res.appliedLive).toContain("services");
    expect(res.appliedLive).toContain("alerts");
    expect(res.restartRequired).toContain("features");
    expect(cfg.services).toEqual(["b.service"]);
    expect(cfg.alerts.cpuPct).toBe(80);
    // ---------------------------
    // features は即時有効化しない
    // ---------------------------
    expect(cfg.features.bulkActions).toBe(false);
    const text = readFileSync(configPath, "utf-8");
    expect(text).not.toContain("secret-value");
    expect(text).not.toContain("webhookUrl");
    const reloaded = buildConfig(Bun.TOML.parse(text) as Record<string, unknown>, {}, { cwd: base });
    expect(reloaded.services).toEqual(["b.service"]);
    expect(reloaded.features.bulkActions).toBe(true);
    expect(reloaded.peers).toHaveLength(1);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  test("危険設定は確認必須、秘密・未知キーは拒否、不正値はファイル不変", () => {
    const { base, configPath, svc } = settingsSetup();
    const before = readFileSync(configPath, "utf-8");
    expect(() => svc.save({ features: { terminal: true } })).toThrow(/確認/);
    expect(() => svc.save({ guardChecks: { restartFailed: true } })).toThrow(/確認/);
    expect(() => svc.save({ webhookUrl: "https://example.com/x" } as never)).toThrow(/秘密/);
    expect(() => svc.save({ nope: 1 } as never)).toThrow(/未知/);
    expect(() => svc.save({ alerts: { cpuPct: 101 } })).toThrow(/検証/);
    expect(() => svc.save({ services: "a.service" as never })).toThrow();
    expect(readFileSync(configPath, "utf-8")).toBe(before);
    expect(readdirSync(base).filter((f) => f.includes(".bak-"))).toHaveLength(0);
  });

  test("serializeToml がテーブル配列を往復できる", () => {
    const obj = {
      name: "host-a", services: ["a.service"],
      alerts: { cpuPct: 90, checkPeers: true },
      peers: [{ name: "host-a", host: "h.example.ts.net", port: 8800 }],
      deployTargets: [{ name: "bot", dir: "/srv/bot", protect: ["start.sh"] }],
    };
    const parsed = Bun.TOML.parse(serializeToml(obj)) as Record<string, unknown>;
    expect(parsed).toEqual(obj);
  });
});

describe("全台一括操作", () => {
  test("部分失敗を台ごとに返す (updates)", async () => {
    const cfg = buildConfig({
      name: "host-a",
      peers: [
        { name: "host-a", host: "host-a.example-tailnet.ts.net" },
        { name: "host-b", host: "host-b.example-tailnet.ts.net" },
        { name: "host-c", host: "host-c.example-tailnet.ts.net" },
      ],
    }, {});
    const fetchFn = (async (url: string) => {
      if (url.includes("host-b")) {
        return new Response(JSON.stringify({
          updates: [], count: 3, rebootRequired: true, rebootPkgs: [],
          checkedAt: 1, available: true,
        }), { status: 200 });
      }
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const res = await runBulk(cfg, { type: "updates" }, ["host-a", "host-b", "host-c"], {
      fetchFn,
      local: async () => ({
        updates: [], count: 0, rebootRequired: false, rebootPkgs: [], checkedAt: 1, available: true,
      }),
    });
    expect(res.okCount).toBe(2);
    expect(res.failCount).toBe(1);
    expect(res.results.find((r) => r.host === "host-b")!.summary).toContain("更新 3 件");
    expect(res.results.find((r) => r.host === "host-c")!.error).toContain("connection refused");
    await expect(runBulk(cfg, { type: "updates" }, ["evil"], {
      local: async () => ({}),
    })).rejects.toThrow(/対象外/);
  });

  test("サービス操作は CSRF ヘッダ付きでピアへ送る / 操作検証", async () => {
    expect(() => validateBulkOperation({ type: "reboot" })).toThrow();
    expect(() => validateBulkOperation(
      { type: "service", kind: "systemd", name: "a b", action: "restart" })).toThrow();
    const cfg = buildConfig({
      name: "host-a",
      peers: [{ name: "host-b", host: "host-b.example-tailnet.ts.net" }],
    }, {});
    let seenHeaders: Record<string, string> = {};
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await runBulk(cfg,
      { type: "service", kind: "systemd", name: "example.service", action: "restart" },
      ["host-b"], { fetchFn, local: async () => ({ ok: true }) });
    expect(res.okCount).toBe(1);
    expect(seenHeaders["X-Portal-Request"]).toBe("1");
  });
});

describe("自己アップデート", () => {
  function updateSetup(opts: { sha?: string; healthCmd?: string; verifyCmd?: string } = {}) {
    const base = tmpBase("portal-update-");
    const installPath = join(base, "bin", "agent");
    mkdirSync(join(base, "bin"), { recursive: true });
    writeFileSync(installPath, "old-binary", { mode: 0o755 });
    const payload = Buffer.from("new-binary");
    const cfg = buildConfig({
      name: "host-a",
      updateComponents: [{
        name: "agent",
        url: "https://example.com/agent",
        sha256: opts.sha ?? sha256Hex(payload),
        installPath,
        healthCmd: opts.healthCmd,
        verifyCmd: opts.verifyCmd,
        healthTimeoutMs: 1000,
      }],
    }, {});
    const fetchFn = (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch;
    return { base, installPath, payload, cfg, updater: new SelfUpdater(cfg, { fetchFn, selfPath: "/nonexistent" }) };
  }

  test("ハッシュ不一致は拒否し配置先に触れない", async () => {
    const { installPath, updater } = updateSetup({ sha: "0".repeat(64) });
    await expect(updater.apply("agent")).rejects.toThrow(/SHA-256/);
    expect(readFileSync(installPath, "utf-8")).toBe("old-binary");
    expect(existsSync(installPath + ".prev")).toBe(false);
  });

  test("切替成功で旧バイナリを .prev に保持し、ロールバックできる", async () => {
    const { installPath, updater } = updateSetup();
    const res = await updater.apply("agent");
    expect(res.ok).toBe(true);
    expect(res.prevKept).toBe(true);
    expect(readFileSync(installPath, "utf-8")).toBe("new-binary");
    expect(readFileSync(installPath + ".prev", "utf-8")).toBe("old-binary");
    const back = await updater.rollback("agent");
    expect(back.ok).toBe(true);
    expect(readFileSync(installPath, "utf-8")).toBe("old-binary");
  });

  test("ヘルスチェック失敗で旧バイナリへ自動で戻す / 検証失敗は切替しない", async () => {
    const a = updateSetup({ healthCmd: "false" });
    const res = await a.updater.apply("agent");
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(readFileSync(a.installPath, "utf-8")).toBe("old-binary");

    const b = updateSetup({ verifyCmd: "false" });
    await expect(b.updater.apply("agent")).rejects.toThrow(/検証/);
    expect(readFileSync(b.installPath, "utf-8")).toBe("old-binary");
  });

  test("設定検証: https 必須・sha256 形式", () => {
    expect(() => buildConfig({
      updateComponents: [{
        name: "x", url: "http://example.com/x", sha256: "a".repeat(64), installPath: "/tmp/x",
      }],
    }, {})).toThrow(/https/);
    expect(() => buildConfig({
      updateComponents: [{
        name: "x", url: "https://example.com/x", sha256: "xyz", installPath: "/tmp/x",
      }],
    }, {})).toThrow(/sha256/);
    expect(buildConfig({
      updateComponents: [{
        name: "x", url: "http://127.0.0.1:9000/x", sha256: "a".repeat(64), installPath: "/tmp/x",
      }],
    }, {}).updateComponents).toHaveLength(1);
  });

  test("配布の部分失敗", async () => {
    const { cfg, payload } = updateSetup();
    cfg.peers = [{ name: "host-b", host: "host-b.example-tailnet.ts.net", port: 8800 }];
    const fetchFn = (async (url: string) => {
      if (url.includes("example.com")) return new Response(payload, { status: 200 });
      return new Response(JSON.stringify({ error: "自己アップデートは無効です" }), { status: 403 });
    }) as unknown as typeof fetch;
    const updater = new SelfUpdater(cfg, { fetchFn, selfPath: "/nonexistent" });
    const res = await updater.distribute("agent", ["host-a", "host-b"], null);
    expect(res.okCount).toBe(1);
    expect(res.failCount).toBe(1);
    expect(res.results[1]!.error).toContain("403");
  });
});

describe("Web Push", () => {
  async function receiverKeys() {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"],
    ) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return { pair, pub };
  }

  test("購読検証: https 必須・鍵長チェック", async () => {
    const { pub } = await receiverKeys();
    const good = {
      endpoint: "https://push.example.com/sub/1",
      keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) },
    };
    expect(validateSubscription(good).endpoint).toBe(good.endpoint);
    expect(() => validateSubscription({ ...good, endpoint: "http://push.example.com/x" })).toThrow(/https/);
    expect(() => validateSubscription({
      ...good, keys: { p256dh: b64urlEncode(new Uint8Array(10)), auth: good.keys.auth },
    })).toThrow(/p256dh/);
    expect(() => validateSubscription({
      ...good, keys: { p256dh: good.keys.p256dh, auth: b64urlEncode(new Uint8Array(8)) },
    })).toThrow(/auth/);
  });

  test("RFC 8291 暗号化を購読者鍵で復号できる", async () => {
    const { pair, pub: uaPublic } = await receiverKeys();
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const sub = {
      endpoint: "https://push.example.com/sub/1",
      keys: { p256dh: b64urlEncode(uaPublic), auth: b64urlEncode(auth) },
    };
    const body = await encryptPushPayload(Buffer.from("hello push"), sub);
    const salt = body.subarray(0, 16);
    const idlen = body[20]!;
    const asPublic = body.subarray(21, 21 + idlen);
    const ciphertext = body.subarray(21 + idlen);
    const asKey = await crypto.subtle.importKey(
      "raw", asPublic as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, [],
    );
    const shared = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "ECDH", public: asKey }, pair.privateKey, 256,
    ));
    const hkdf = async (ikm: Uint8Array, s: Uint8Array, info: Uint8Array, len: number) => {
      const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
      return new Uint8Array(await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: s as BufferSource, info: info as BufferSource },
        k, len * 8,
      ));
    };
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
    const ikm = await hkdf(shared, auth, keyInfo, 32);
    const cek = await hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
    const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["decrypt"]);
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce as BufferSource }, aesKey, ciphertext as BufferSource,
    ));
    expect(plain[plain.length - 1]).toBe(0x02);
    expect(Buffer.from(plain.subarray(0, -1)).toString()).toBe("hello push");
  });

  test("購読保存・送信 (VAPID ヘッダ)・失効購読の削除・鍵ファイル権限", async () => {
    const base = tmpBase("portal-push-");
    const cfg = buildConfig({ name: "host-a" }, { SABAKAN_PORTAL_DATA_DIR: join(base, "data") });
    cfg.features.push = true;
    const db: Database = openDatabase(cfg.dataDir);
    const { pub } = await receiverKeys();
    const sub = {
      endpoint: "https://push.example.com/sub/1",
      keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) },
    };
    let authHeader = "";
    let status = 201;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      authHeader = (init?.headers as Record<string, string>).Authorization ?? "";
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const push = new PushManager(cfg, db, fetchFn, {});
    const st = await push.status();
    expect(st.enabled).toBe(true);
    expect(b64urlDecode(st.publicKey!)).toHaveLength(65);
    expect(statSync(join(cfg.dataDir, "vapid.json")).mode & 0o777).toBe(0o600);
    expect(await push.subscribe(sub)).toBe(1);
    expect(await push.send({ title: "t", body: "b" })).toEqual({ sent: 1, failed: 0 });
    expect(authHeader).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const jwt = authHeader.match(/t=([\w.-]+)/)![1]!;
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
    expect(payload.aud).toBe("https://push.example.com");
    expect(payload.sub).toBe(cfg.pushSubject);
    status = 410;
    expect(await push.send({ title: "t", body: "b" })).toEqual({ sent: 0, failed: 1 });
    expect(push.count()).toBe(0);
    db.close();
  });

  test("features 既定は全て false (新規分含む)", () => {
    const cfg = buildConfig({}, {});
    expect(cfg.features).toEqual({
      terminal: false, fileWrite: false, serviceActions: false, reboot: false,
      deployRestore: false, configEdit: false, bulkActions: false, selfUpdate: false, push: false,
    });
  });
});
