// ---------------------------------------------------------
// 更新アーティファクト配布 (/updates/<filename>) のテスト。
// ---------------------------------------------------------
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig } from "../src/server/config";
import { startPortalServer, type RunningPortal } from "../src/server/main";
import { parseUpdateArtifactName } from "../src/server/updates";

let base: string, artifacts: string;
let portal: RunningPortal, origin: string;
let disabledPortal: RunningPortal, disabledOrigin: string;

async function start(extraEnv: Record<string, string>): Promise<RunningPortal> {
  const config = buildConfig({}, {
    SABAKAN_PORTAL_NAME: "testhost",
    SABAKAN_PORTAL_ROOT: base,
    SABAKAN_PORTAL_DATA_DIR: join(base, `data-${Math.random().toString(36).slice(2)}`),
    SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy"),
    ...extraEnv,
  });
  return startPortalServer(config, {
    port: 0, bindIp: "127.0.0.1", enableTimers: false,
    assets: { "index.html": Buffer.from("<html>portal</html>").toString("base64") },
    webDistDir: join(base, "no-web-dist"),
  });
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "portal-updates-"));
  artifacts = join(base, "artifacts");
  mkdirSync(join(artifacts, "sub"), { recursive: true });
  writeFileSync(join(artifacts, "sabakan-portal-linux-x64"), "portal-binary");
  writeFileSync(join(artifacts, "SHA256SUMS"), "abc  sabakan-portal-linux-x64\n");
  writeFileSync(join(artifacts, "sub", "nested.txt"), "nested");
  writeFileSync(join(base, "secret.txt"), "secret");
  symlinkSync(join(base, "secret.txt"), join(artifacts, "escape.txt"));

  portal = await start({ SABAKAN_PORTAL_UPDATE_ARTIFACTS_DIR: artifacts });
  origin = `http://127.0.0.1:${portal.port}`;
  disabledPortal = await start({});
  disabledOrigin = `http://127.0.0.1:${disabledPortal.port}`;
});
afterAll(async () => {
  await portal.stop();
  await disabledPortal.stop();
  rmSync(base, { recursive: true, force: true });
});

describe("更新アーティファクト配布", () => {
  test("設定解析: TOML / 環境変数、既定は無効", () => {
    expect(buildConfig({}, {}).updateArtifactsDir).toBeNull();
    expect(buildConfig({ updateArtifactsDir: "/srv/updates" }, {}).updateArtifactsDir)
      .toBe("/srv/updates");
    expect(buildConfig({}, { SABAKAN_PORTAL_UPDATE_ARTIFACTS_DIR: "/srv/updates" })
      .updateArtifactsDir).toBe("/srv/updates");
  });

  test("正常取得 (GET / HEAD)", async () => {
    const res = await fetch(`${origin}/updates/sabakan-portal-linux-x64`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("13");
    expect(await res.text()).toBe("portal-binary");

    const head = await fetch(`${origin}/updates/SHA256SUMS`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("30");
    expect(await head.text()).toBe("");
  });

  test("一覧・サブディレクトリ・不在は 404/403", async () => {
    expect((await fetch(`${origin}/updates`)).status).toBe(404);
    expect((await fetch(`${origin}/updates/`)).status).toBe(403);
    expect((await fetch(`${origin}/updates/sub/nested.txt`)).status).toBe(403);
    expect((await fetch(`${origin}/updates/no-such-file`)).status).toBe(404);
  });

  test("パストラバーサル・symlink 脱出を拒否", async () => {
    for (const p of [
      "/updates/../secret.txt",
      "/updates/%2e%2e/secret.txt",
      "/updates/%2e%2e%2fsecret.txt",
      "/updates/..%2fsecret.txt",
      "/updates/%2fetc%2fpasswd",
      "/updates/escape.txt", // 配布ディレクトリ外への symlink
      "/updates/.hidden",
    ]) {
      const res = await fetch(origin + p);
      expect([400, 403, 404]).toContain(res.status);
      expect(await res.text()).not.toContain("secret");
    }
    expect(() => parseUpdateArtifactName("/updates/a/b")).toThrow();
    expect(parseUpdateArtifactName("/updates/a-1.2.3_linux+x64")).toBe("a-1.2.3_linux+x64");
  });

  test("GET/HEAD 以外は 405", async () => {
    const res = await fetch(`${origin}/updates/sabakan-portal-linux-x64`, {
      method: "POST",
      headers: { "X-Portal-Request": "1" },
    });
    expect(res.status).toBe(405);
    const put = await fetch(`${origin}/updates/sabakan-portal-linux-x64`, { method: "PUT" });
    expect(put.status).toBe(405);
  });

  test("未設定時は 404 (既定無効)", async () => {
    expect((await fetch(`${disabledOrigin}/updates/sabakan-portal-linux-x64`)).status).toBe(404);
    expect((await fetch(`${disabledOrigin}/updates/`)).status).toBe(404);
  });
});
