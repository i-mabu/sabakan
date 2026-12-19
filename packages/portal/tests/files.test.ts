import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deletePath, listDir, makeDir, normalizeReqPath, readTextFile, renamePath,
  resolveRoot, safeExistingPath, safeNewPath, saveTextFile,
} from "../src/server/files";

let base: string, root: string, outside: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "portal-files-"));
  root = join(base, "root");
  outside = join(base, "outside");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, "a.txt"), "hello");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(root, "escape.txt"));
  symlinkSync(outside, join(root, "escape-dir"));
  symlinkSync(join(root, "a.txt"), join(root, "inside-link.txt"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("files safePath", () => {
  test("通常パスと root 相対の絶対パス表記", () => {
    const r = resolveRoot(root);
    expect(safeExistingPath(r, "/a.txt")).toBe(join(r, "a.txt"));
    expect(safeExistingPath(r, "sub/../a.txt")).toBe(join(r, "a.txt"));
    // ------------------------------------------------------------
    // "/etc/passwd" は root 相対として解釈され root の外には出ない
    // ------------------------------------------------------------
    expect(normalizeReqPath("/etc/passwd")).toEqual(["etc", "passwd"]);
  });

  test("../ 脱出は拒否", () => {
    const r = resolveRoot(root);
    expect(() => safeExistingPath(r, "/../outside/secret.txt")).toThrow();
    expect(() => safeNewPath(r, "/../evil.txt")).toThrow();
    expect(() => normalizeReqPath("..")).toThrow();
  });

  test("symlink 脱出は拒否、root 内 symlink は許可", () => {
    const r = resolveRoot(root);
    expect(() => safeExistingPath(r, "/escape.txt")).toThrow();
    expect(() => safeExistingPath(r, "/escape-dir/secret.txt")).toThrow();
    expect(() => readTextFile(r, "/escape.txt")).toThrow();
    expect(readTextFile(r, "/inside-link.txt").content).toBe("hello");
    // --------------------------------------------
    // symlink 自体の削除は許可され、リンク先は残る
    // --------------------------------------------
    expect(safeExistingPath(r, "/escape.txt", { allowSymlinkItself: true })).toBe(join(r, "escape.txt"));
  });

  test("新規作成は親の realpath を検証する", () => {
    const r = resolveRoot(root);
    expect(safeNewPath(r, "/sub/new.txt")).toBe(join(r, "sub", "new.txt"));
    expect(() => safeNewPath(r, "/escape-dir/new.txt")).toThrow();
    expect(() => safeNewPath(r, "/no-such-dir/new.txt", { parentMustExist: true })).toThrow();
    expect(() => saveTextFile(r, "/escape.txt", "overwrite")).toThrow();
  });

  test("CRUD 一式", () => {
    const r = resolveRoot(root);
    saveTextFile(r, "/sub/b.txt", "world");
    expect(readTextFile(r, "/sub/b.txt").content).toBe("world");
    makeDir(r, "/sub/nested/deep");
    expect(existsSync(join(root, "sub/nested/deep"))).toBe(true);
    renamePath(r, "/sub/b.txt", "/sub/c.txt");
    expect(existsSync(join(root, "sub/c.txt"))).toBe(true);
    const listing = listDir(r, "/sub");
    expect(listing.entries.map((e) => e.name)).toContain("c.txt");
    // ------------------
    // フォルダ優先
    // ------------------
    expect(listing.entries[0]!.dir).toBe(true);
    deletePath(r, "/sub/c.txt");
    expect(existsSync(join(root, "sub/c.txt"))).toBe(false);
    // ------------------
    // root 削除禁止
    // ------------------
    expect(() => deletePath(r, "/")).toThrow();
    // ------------------
    // symlink 自体の削除
    // ------------------
    deletePath(r, "/escape.txt");
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
  });

  test("非 UTF8 は 415、巨大ファイルは 413", () => {
    const r = resolveRoot(root);
    writeFileSync(join(root, "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    try {
      readTextFile(r, "/bin.dat");
      expect.unreachable();
    } catch (e) {
      expect((e as { status: number }).status).toBe(415);
    }
    writeFileSync(join(root, "big.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    try {
      readTextFile(r, "/big.txt");
      expect.unreachable();
    } catch (e) {
      expect((e as { status: number }).status).toBe(413);
    }
  });
});
