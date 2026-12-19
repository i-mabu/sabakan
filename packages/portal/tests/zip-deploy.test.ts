import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig } from "../src/server/config";
import { DeployManager } from "../src/server/deploy";
import { inspectZip, isProtected, ZipArchive } from "../src/server/zip";
import { makeZip } from "./helpers";

const protect = [".env", "venv", ".git", "__pycache__", "start.sh"];

describe("zip 検査", () => {
  test("正常系 (ルートに main.py、deflate 含む)", () => {
    const zip = new ZipArchive(makeZip([
      { name: "main.py", content: "print(1)", deflate: true },
      { name: "lib/util.py", content: "x=1" },
      { name: ".env", content: "SECRET=1" },
    ]));
    const result = inspectZip(zip, protect);
    expect(result.root).toBe("");
    expect(result.files).toHaveLength(3);
    expect(result.files.find((f) => f.path === ".env")!.protected).toBe(true);
    expect(zip.extract(zip.entries[0]!).toString()).toBe("print(1)");
  });

  test("main.py が 1 階層下", () => {
    const zip = new ZipArchive(makeZip([
      { name: "bot/main.py", content: "" },
      { name: "bot/data.txt", content: "d" },
      { name: "README.md", content: "r" },
    ]));
    const result = inspectZip(zip, protect);
    expect(result.root).toBe("bot/");
    expect(result.files.map((f) => f.path)).toContain("main.py");
  });

  test("main.py が無い / 2 階層下は拒否", () => {
    expect(() => inspectZip(new ZipArchive(makeZip([
      { name: "app.py", content: "" },
    ])), protect)).toThrow();
    expect(() => inspectZip(new ZipArchive(makeZip([
      { name: "a/b/main.py", content: "" },
    ])), protect)).toThrow();
  });

  test("../・絶対パス・symlink は拒否", () => {
    for (const entries of [
      [{ name: "main.py", content: "" }, { name: "../evil.py", content: "" }],
      [{ name: "main.py", content: "" }, { name: "/etc/cron.d/evil", content: "" }],
      [{ name: "main.py", content: "" }, { name: "link", content: "/etc", symlink: true }],
    ]) {
      expect(() => inspectZip(new ZipArchive(makeZip(entries)), protect)).toThrow();
    }
    expect(() => new ZipArchive(Buffer.from("not a zip"))).toThrow();
  });

  test("保護判定", () => {
    expect(isProtected(".env", protect)).toBe(true);
    // ------------------
    // .env 系は任意階層
    // ------------------
    expect(isProtected("sub/.env.local", protect)).toBe(true);
    expect(isProtected("venv/lib/x.py", protect)).toBe(true);
    expect(isProtected("__pycache__/a.pyc", protect)).toBe(true);
    expect(isProtected("start.sh", protect)).toBe(true);
    // ----------------------
    // 追加保護は先頭要素のみ
    // ----------------------
    expect(isProtected("sub/start.sh", protect)).toBe(false);
    expect(isProtected("main.py", protect)).toBe(false);
  });
});

describe("deploy 反映", () => {
  let base: string, targetDir: string, manager: DeployManager;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "portal-deploy-"));
    targetDir = join(base, "bot");
    mkdirSync(join(targetDir, "venv"), { recursive: true });
    writeFileSync(join(targetDir, "main.py"), "old");
    writeFileSync(join(targetDir, ".env"), "TOKEN=keep");
    writeFileSync(join(targetDir, "venv", "marker"), "v");
    const cfg = buildConfig({}, {
      SABAKAN_PORTAL_DEPLOY_TARGETS: `bot=${targetDir}::start.sh`,
      SABAKAN_PORTAL_DEPLOY_DIR: join(base, "deploy"),
      SABAKAN_PORTAL_DATA_DIR: join(base, "data"),
    });
    manager = new DeployManager(cfg);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  test("upload → apply で保護対象を守って上書きし、バックアップを作る", async () => {
    const zipBuf = makeZip([
      { name: "main.py", content: "new" },
      { name: ".env", content: "TOKEN=evil" },
      { name: "extra.py", content: "e" },
    ]);
    const tmp = join(base, "upload.tmp");
    writeFileSync(tmp, zipBuf);
    const inspected = manager.stageUpload("bot", "bot.zip", tmp);
    expect(inspected.ok).toBe(true);
    expect(inspected.files.find((f) => f.path === ".env")!.protected).toBe(true);

    const applied = await manager.apply("bot");
    expect(applied.copied).toContain("main.py");
    expect(applied.skipped).toContain(".env");
    expect(readFileSync(join(targetDir, "main.py"), "utf-8")).toBe("new");
    expect(readFileSync(join(targetDir, ".env"), "utf-8")).toBe("TOKEN=keep");
    expect(applied.backup).toEndWith(".tar.gz");
    expect(existsSync(join(base, "deploy", "backups", applied.backup!))).toBe(true);
    // --------------------------------
    // バックアップが gzip として読める
    // --------------------------------
    const gz = readFileSync(join(base, "deploy", "backups", applied.backup!));
    expect(gz[0]).toBe(0x1f); expect(gz[1]).toBe(0x8b);
    const tar = Buffer.from(Bun.gunzipSync(gz));
    expect(tar.toString("latin1")).toContain("main.py");
    // ------------------
    // venv 除外
    // ------------------
    expect(tar.toString("latin1")).not.toContain("venv/marker");

    const targets = await manager.targets();
    expect(targets.enabled).toBe(true);
    expect(targets.targets[0]!.lastDeploy?.copied).toBe(2);
    expect(manager.backups("bot").backups).toHaveLength(1);
    // ------------------
    // staging 破棄済み
    // ------------------
    expect(readdirSync(join(base, "deploy", "staging"))).toHaveLength(0);
  });

  test("対象外 target と staged 無し apply はエラー", async () => {
    expect(() => manager.backups("nope")).toThrow();
    await expect(manager.apply("bot")).rejects.toThrow();
  });
});
