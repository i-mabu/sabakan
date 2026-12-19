import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig } from "../src/server/config";
import { startPortalServer, type RunningPortal } from "../src/server/main";
import { makeZip } from "./helpers";

let base: string, root: string, portal: RunningPortal, origin: string;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "portal-http-"));
  root = join(base, "root");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "hello.txt"), "hello");
  writeFileSync(join(base, "secret.txt"), "secret");
  symlinkSync(join(base, "secret.txt"), join(root, "escape.txt"));
  const botDir = join(base, "bot");
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, "main.py"), "old");

  const config = buildConfig({}, {
    SABAKAN_PORTAL_NAME: "testhost",
    SABAKAN_PORTAL_ROOT: root,
    SABAKAN_PORTAL_DATA_DIR: join(base, "data"),
    SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy"),
    SABAKAN_PORTAL_DEPLOY_TARGETS: `bot=${botDir}`,
    SABAKAN_PORTAL_PEERS: "testhost=127.0.0.1",
    SABAKAN_PORTAL_SERVICES: "definitely-not-a-real-unit-xyz",
    // -------------------------------------------------------
    // 既存 CRUD / WS テストのため危険機能を明示的に有効化する
    // (reboot は無害な "true" コマンドに差し替え)
    // -------------------------------------------------------
    SABAKAN_PORTAL_ENABLE_TERMINAL: "1",
    SABAKAN_PORTAL_ENABLE_FILE_WRITE: "1",
    SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS: "1",
    SABAKAN_PORTAL_ENABLE_REBOOT: "1",
    SABAKAN_PORTAL_REBOOT_CMD: "true",
  });
  portal = await startPortalServer(config, {
    port: 0, bindIp: "127.0.0.1", enableTimers: false,
    assets: {
      "index.html": Buffer.from("<html>portal</html>").toString("base64"),
      "assets/app-abc.js": Buffer.from("console.log(1)").toString("base64"),
    },
    webDistDir: join(base, "no-web-dist"),
  });
  origin = `http://127.0.0.1:${portal.port}`;
});
afterAll(async () => {
  await portal.stop();
  rmSync(base, { recursive: true, force: true });
});

const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Portal-Request": "1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("http 結合", () => {
  test("/healthz と /api/v2/meta と /api/v2/status", async () => {
    const health = await (await fetch(origin + "/healthz")).json() as any;
    expect(health.ok).toBe(true);
    expect(health.version).toBe("2.1.0");

    const metaRes = await fetch(origin + "/api/v2/meta");
    expect(metaRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(metaRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    const meta = await metaRes.json() as any;
    expect(meta.hostName).toBe("testhost");
    expect(meta.features.deploy).toBe(true);
    expect(meta.features.webhook).toBe(false);
    expect(meta.features.terminal).toBe(true);
    expect(meta.features.fileWrite).toBe(true);
    expect(meta.features.serviceActions).toBe(true);
    expect(meta.features.reboot).toBe(true);

    const status = await (await fetch(origin + "/api/v2/status")).json() as any;
    expect(status.hostName).toBe("testhost");
    expect(status.mem.total).toBeGreaterThan(0);
    expect(Array.isArray(status.processes)).toBe(true);
    expect(status.processes.length).toBeLessThanOrEqual(12);

    const summary = await (await fetch(origin + "/api/v2/summary")).json() as any;
    expect(summary.me).toBe(true);
    expect(summary.ok).toBe(true);
    // ---------------------
    // not-found unit は除外
    // ---------------------
    expect(summary.services.total).toBe(0);

    const peers = await (await fetch(origin + "/api/v2/peers")).json() as any;
    expect(peers.peers).toHaveLength(1);
    expect(peers.peers[0].me).toBe(true);

    const services = await (await fetch(origin + "/api/v2/services")).json() as any;
    expect(services.services).toEqual([]);
    expect(typeof services.available.systemd).toBe("boolean");

    const history = await (await fetch(origin + "/api/v2/history?range=24h")).json() as any;
    expect(history.range).toBe("24h");
    expect(Array.isArray(history.points)).toBe(true);
    expect((await fetch(origin + "/api/v2/history?range=30d")).status).toBe(400);

    const alerts = await (await fetch(origin + "/api/v2/alerts")).json() as any;
    expect(alerts.active).toEqual([]);
    // ------------------
    // Webhook 未設定
    // ------------------
    expect((await post("/api/v2/alerts/test", {})).status).toBe(400);
  });

  test("Origin / CSRF ガード", async () => {
    // ---------------------------------
    // X-Portal-Request 無し POST は 403
    // ---------------------------------
    const noCsrf = await fetch(origin + "/api/v2/files/mkdir", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "/x" }),
    });
    expect(noCsrf.status).toBe(403);
    // -----------------------------------------
    // 悪意ある Origin は GET でも POST でも 403
    // -----------------------------------------
    expect((await fetch(origin + "/api/v2/status", { headers: { Origin: "https://evil.com" } })).status).toBe(403);
    expect((await post("/api/v2/reboot", {}, { Origin: "https://evil.com" })).status).toBe(403);
    // -------------------------------
    // 許可 Origin (ポート違い) は通る
    // -------------------------------
    expect((await fetch(origin + "/api/v2/status", { headers: { Origin: "http://127.0.0.1:8801" } })).status).toBe(200);
    // ---------------------------------
    // text/plain の単純リクエストは拒否
    // ---------------------------------
    const plain = await fetch(origin + "/api/v2/files/delete", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Portal-Request": "1" },
      body: JSON.stringify({ path: "/hello.txt" }),
    });
    expect(plain.status).toBe(415);
    expect(existsSync(join(root, "hello.txt"))).toBe(true);
  });

  test("静的配信・ETag・脱出拒否・SPA フォールバック", async () => {
    const index = await fetch(origin + "/");
    expect(await index.text()).toContain("portal");
    expect(index.headers.get("cache-control")).toBe("no-cache");

    const asset = await fetch(origin + "/assets/app-abc.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const etag = asset.headers.get("etag")!;
    expect((await fetch(origin + "/assets/app-abc.js", { headers: { "If-None-Match": etag } })).status).toBe(304);

    // ------------------------------------------------------------
    // fetch クライアントが %2e%2e を正規化するため生ソケットで脱出試行を送る
    // ------------------------------------------------------------
    const { connect } = await import("node:net");
    const rawStatus = await new Promise<string>((resolveP) => {
      const sock = connect(portal.port, "127.0.0.1", () => {
        sock.write(`GET /%2e%2e/secret.txt HTTP/1.1\r\nHost: 127.0.0.1:${portal.port}\r\nConnection: close\r\n\r\n`);
      });
      let data = "";
      sock.on("data", (d) => { data += d; });
      sock.on("end", () => resolveP(data));
      sock.on("error", () => resolveP(""));
    });
    // ------------------------------------------------------------
    // Bun.serve が URL を正規化するため 403/404 のどちらかで、内容は漏れない
    // ------------------------------------------------------------
    expect(rawStatus.split("\r\n")[0]).toMatch(/40[34]/);
    expect(rawStatus).not.toContain("secret\n");
    expect((await fetch(origin + "/assets/missing.js")).status).toBe(404);
    const spa = await fetch(origin + "/dashboard/anything");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("portal");
    expect((await fetch(origin + "/api/v2/nope")).status).toBe(404);
  });

  test("files CRUD (一時 root)", async () => {
    expect((await post("/api/v2/files/mkdir", { path: "/docs" })).status).toBe(200);
    expect((await post("/api/v2/files/save", { path: "/docs/a.txt", content: "abc" })).status).toBe(200);
    const read = await (await fetch(origin + "/api/v2/files/read?path=/docs/a.txt")).json() as any;
    expect(read.content).toBe("abc");
    const list = await (await fetch(origin + "/api/v2/files?path=/docs")).json() as any;
    expect(list.entries[0].name).toBe("a.txt");

    const upload = await fetch(origin + "/api/v2/files/upload?path=/docs&name=up.bin", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Portal-Request": "1" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(upload.status).toBe(200);
    const download = await fetch(origin + "/api/v2/files/download?path=/docs/up.bin");
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    expect((await post("/api/v2/files/rename", { from: "/docs/a.txt", to: "/docs/b.txt" })).status).toBe(200);
    // ------------------------------------------------
    // symlink 脱出の読み取りは 403、ルート外指定も拒否
    // ------------------------------------------------
    expect((await fetch(origin + "/api/v2/files/read?path=/escape.txt")).status).toBe(403);
    expect((await fetch(origin + "/api/v2/files/read?path=/../secret.txt")).status).toBe(403);
    expect((await post("/api/v2/files/delete", { path: "/" })).status).toBe(400);
    expect((await post("/api/v2/files/delete", { path: "/docs" })).status).toBe(200);
    expect(existsSync(join(root, "docs"))).toBe(false);

    // ------------------------
    // 監査ログに記録されている
    // ------------------------
    const audit = await (await fetch(origin + "/api/v2/audit?limit=50")).json() as any;
    const actions = audit.entries.map((e: any) => e.action);
    expect(actions).toContain("files.save");
    expect(actions).toContain("files.delete");
    expect(audit.entries[0].actor).toBe("127.0.0.1");
  });

  test("deploy upload → apply (HTTP 経由)", async () => {
    const zip = makeZip([
      { name: "main.py", content: "new-code" },
      { name: ".env", content: "TOKEN=evil" },
    ]);
    const up = await fetch(origin + "/api/v2/deploy/upload?target=bot&name=bot.zip", {
      method: "POST",
      headers: { "Content-Type": "application/zip", "X-Portal-Request": "1" },
      body: new Uint8Array(zip),
    });
    expect(up.status).toBe(200);
    const inspected = await up.json() as any;
    expect(inspected.files.find((f: any) => f.path === ".env").protected).toBe(true);

    const applied = await post("/api/v2/deploy/apply", { target: "bot" });
    expect(applied.status).toBe(200);
    const body = await applied.json() as any;
    expect(body.copied).toContain("main.py");
    expect(body.backup).toEndWith(".tar.gz");
  });

  test("SSE hello が届く", async () => {
    const controller = new AbortController();
    const res = await fetch(origin + "/api/v2/events", { signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("event: hello");
    controller.abort();
    await reader.cancel().catch(() => {});
  });

  test("features 有効時: サービス操作・再起動がゲートを通る", async () => {
    // --------------------------------------------
    // 不明な種別は 400 (403 ではない = ゲート通過)
    // --------------------------------------------
    expect((await post("/api/v2/services/action", { kind: "nope", name: "x", action: "restart" })).status).toBe(400);
    // ----------------------------------------------------------
    // rebootCmd は "true" に差し替え済みなので実際に再起動しない
    // ----------------------------------------------------------
    expect((await post("/api/v2/reboot", {})).status).toBe(200);
  });

  test("features 無効時 (既定): 危険操作は 403、閲覧は可、peers 未設定でも自台のみ表示", async () => {
    const disabled = await startPortalServer(buildConfig({}, {
      SABAKAN_PORTAL_NAME: "testhost",
      SABAKAN_PORTAL_ROOT: root,
      SABAKAN_PORTAL_DATA_DIR: join(base, "data-disabled"),
      SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy-disabled"),
      // --------------------------------------------------
      // peers / features は未設定 = 既定 (空 / 全て false)
      // --------------------------------------------------
    }), {
      port: 0, bindIp: "127.0.0.1", enableTimers: false,
      assets: {}, webDistDir: join(base, "no-web-dist"),
    });
    try {
      const o = `http://127.0.0.1:${disabled.port}`;
      const postD = (path: string, body?: unknown) =>
        fetch(o + path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Portal-Request": "1" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });

      const meta = await (await fetch(o + "/api/v2/meta")).json() as any;
      expect(meta.features.terminal).toBe(false);
      expect(meta.features.fileWrite).toBe(false);
      expect(meta.features.serviceActions).toBe(false);
      expect(meta.features.reboot).toBe(false);
      expect(meta.peers).toEqual([]);

      // ------------------------------
      // peers 未設定でも自台のみが返る
      // ------------------------------
      const peers = await (await fetch(o + "/api/v2/peers")).json() as any;
      expect(peers.peers).toHaveLength(1);
      expect(peers.peers[0].me).toBe(true);
      expect(peers.peers[0].name).toBe("testhost");

      // ---------------------------------------------------------
      // ターミナル WS はアップグレード前に 403 + 有効化方法の案内
      // ---------------------------------------------------------
      const wsRes = await fetch(o + "/ws/terminal");
      expect(wsRes.status).toBe(403);
      expect((await wsRes.json() as any).error).toContain("SABAKAN_PORTAL_ENABLE_TERMINAL");

      // --------------------------
      // ファイル書込み系は全て 403
      // --------------------------
      for (const [path, body] of [
        ["/api/v2/files/save", { path: "/hello.txt", content: "x" }],
        ["/api/v2/files/mkdir", { path: "/newdir" }],
        ["/api/v2/files/delete", { path: "/hello.txt" }],
        ["/api/v2/files/rename", { from: "/hello.txt", to: "/renamed.txt" }],
      ] as const) {
        const res = await postD(path, body);
        expect(res.status).toBe(403);
        expect((await res.json() as any).error).toContain("SABAKAN_PORTAL_ENABLE_FILE_WRITE");
      }
      const upload = await fetch(o + "/api/v2/files/upload?path=/&name=up.bin", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Portal-Request": "1" },
        body: new Uint8Array([1]),
      });
      expect(upload.status).toBe(403);
      expect(existsSync(join(root, "hello.txt"))).toBe(true);
      expect(existsSync(join(root, "newdir"))).toBe(false);

      // --------------------------
      // サービス操作・再起動も 403
      // --------------------------
      const svc = await postD("/api/v2/services/action", { kind: "systemd", name: "x", action: "restart" });
      expect(svc.status).toBe(403);
      expect((await svc.json() as any).error).toContain("SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS");
      const reboot = await postD("/api/v2/reboot", {});
      expect(reboot.status).toBe(403);
      expect((await reboot.json() as any).error).toContain("SABAKAN_PORTAL_ENABLE_REBOOT");

      // ----------------------
      // 閲覧・ダウンロードは可
      // ----------------------
      expect((await fetch(o + "/api/v2/files?path=/")).status).toBe(200);
      const read = await (await fetch(o + "/api/v2/files/read?path=/hello.txt")).json() as any;
      expect(read.content).toBe("hello");
      expect((await fetch(o + "/api/v2/files/download?path=/hello.txt")).status).toBe(200);
    } finally {
      await disabled.stop();
    }
  });

  test("WS ターミナルで echo が返る", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${portal.port}/ws/terminal`);
    ws.binaryType = "arraybuffer";
    const received: string[] = [];
    const done = new Promise<void>((resolveP, reject) => {
      const timer = setTimeout(() => reject(new Error("terminal timeout: " + received.join(""))), 8000);
      ws.onmessage = (ev) => {
        const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        received.push(text);
        if (received.join("").includes("portal-echo-ok")) {
          clearTimeout(timer);
          resolveP();
        }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
    });
    await new Promise<void>((resolveP) => { ws.onopen = () => resolveP(); });
    // --------------------
    // クランプされ落ちない
    // --------------------
    ws.send(JSON.stringify({ type: "resize", cols: 99999, rows: -5 }));
    ws.send(new TextEncoder().encode("echo portal-echo-ok\n"));
    await done;
    ws.send(JSON.stringify({ type: "input", data: "exit\n" }));
    ws.close();
  });
});
