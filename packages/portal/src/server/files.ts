// ------------------------------------------------------------
// ファイルマネージャー。root 配下への閉じ込め (realpath 検証・symlink 脱出拒否) を担う。
// API のパスは root 相対 ("/etc/passwd" は <root>/etc/passwd)。root="/" の場合は
// 現行互換で全許可だが、静的配信は http.ts 側で常に配信ルート内に限定する。
// ------------------------------------------------------------
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { FileEntry, FilesResponse, ReadResponse } from "../shared/types";
import { HttpError } from "./errors";

export const MAX_EDIT_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export function resolveRoot(root: string): string {
  try { return realpathSync(root); } catch { return resolve(root); }
}

export function isInside(parent: string, child: string): boolean {
  if (parent === "/") return child.startsWith("/");
  return child === parent || child.startsWith(parent + sep);
}

// ------------------------------------------------------------
// 要求パスを root 相対として正規化する。root 外へ出る ".." は拒否。
// ------------------------------------------------------------
export function normalizeReqPath(reqPath: string): string[] {
  if (reqPath.includes("\0")) throw new HttpError(400, "不正なパスです");
  const parts: string[] = [];
  for (const seg of reqPath.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) throw new HttpError(403, "ルート外のパスです");
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts;
}

const joinParts = (root: string, parts: string[]) => (parts.length ? join(root, ...parts) : root);

// ------------------------------------------------------------
// 既存パス用: realpath が root 内にあることを検証して実パスを返す。
// allowSymlinkItself=true のときは symlink 自体への操作 (delete/rename 元) を許可し、
// リンク先には触れないようリンクパス自体を返す (親の realpath は検証する)。
// ------------------------------------------------------------
export function safeExistingPath(rootReal: string, reqPath: string, opts: { allowSymlinkItself?: boolean } = {}): string {
  const parts = normalizeReqPath(reqPath);
  const joined = joinParts(rootReal, parts);
  let st;
  try { st = lstatSync(joined); } catch { throw new HttpError(404, "ファイルが見つかりません"); }
  if (opts.allowSymlinkItself && st.isSymbolicLink()) {
    const parentReal = realpathSync(dirname(joined));
    if (!isInside(rootReal, parentReal)) throw new HttpError(403, "ルート外のパスです");
    return joined;
  }
  const real = realpathSync(joined);
  if (!isInside(rootReal, real)) throw new HttpError(403, "ルート外のパスです (symlink)");
  return joined;
}

// ------------------------------------------------------------
// 新規作成用 (save/mkdir/upload/rename 先): 親の realpath 検証 + basename 検証。
// 既存ファイルへの上書き保存では、symlink 先が root 外なら拒否する。
// ------------------------------------------------------------
export function safeNewPath(rootReal: string, reqPath: string, opts: { parentMustExist?: boolean } = {}): string {
  const parts = normalizeReqPath(reqPath);
  if (parts.length === 0) throw new HttpError(400, "ルート自体は対象にできません");
  const base = parts[parts.length - 1]!;
  if (base === "." || base === ".." || base.includes("/") || base.includes("\0")) {
    throw new HttpError(400, "不正なファイル名です");
  }
  const parentParts = parts.slice(0, -1);
  // ------------------------------------------------------------
  // 既存の最寄り祖先まで遡って realpath 検証する (mkdir の中間作成に対応)
  // ------------------------------------------------------------
  let ancestorParts = [...parentParts];
  while (ancestorParts.length > 0 && !existsSync(joinParts(rootReal, ancestorParts))) {
    ancestorParts.pop();
  }
  const ancestor = joinParts(rootReal, ancestorParts);
  if (opts.parentMustExist && ancestorParts.length !== parentParts.length) {
    throw new HttpError(404, "親フォルダが見つかりません");
  }
  let ancestorReal: string;
  try { ancestorReal = realpathSync(ancestor); } catch { throw new HttpError(404, "親フォルダが見つかりません"); }
  if (!isInside(rootReal, ancestorReal)) throw new HttpError(403, "ルート外のパスです (symlink)");
  const dest = join(ancestorReal, ...parentParts.slice(ancestorParts.length), base);
  if (!isInside(rootReal, dest)) throw new HttpError(403, "ルート外のパスです");
  // -------------------------------------------------
  // 既存の symlink へ書き込む場合はリンク先も検証する
  // -------------------------------------------------
  try {
    const st = lstatSync(dest);
    if (st.isSymbolicLink()) {
      let targetReal: string | null = null;
      try { targetReal = realpathSync(dest); } catch { targetReal = null; }
      if (targetReal !== null && !isInside(rootReal, targetReal)) {
        throw new HttpError(403, "ルート外のパスです (symlink)");
      }
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // ----------------------------------
    // 存在しない場合は新規作成として許可
    // ----------------------------------
  }
  return dest;
}

function relPath(rootReal: string, abs: string): string {
  if (abs === rootReal) return "/";
  const rel = abs.startsWith(rootReal + sep) ? abs.slice(rootReal.length) : abs;
  return rel.startsWith("/") ? rel : "/" + rel;
}

export function listDir(rootReal: string, reqPath: string): FilesResponse {
  const path = safeExistingPath(rootReal, reqPath || "/");
  let st;
  try { st = statSync(path); } catch { throw new HttpError(404, "ファイルが見つかりません"); }
  if (!st.isDirectory()) throw new HttpError(400, "フォルダではありません");
  const entries: FileEntry[] = [];
  for (const name of readdirSync(path)) {
    try {
      const lst = lstatSync(join(path, name));
      entries.push({
        name,
        dir: lst.isDirectory(),
        symlink: lst.isSymbolicLink(),
        size: lst.size,
        mtime: Math.round(lst.mtimeMs),
        mode: "0o" + (lst.mode & 0o777).toString(8),
      });
    // -----------------------------
    // stat できないエントリは落とす
    // -----------------------------
    } catch { }
  }
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: relPath(rootReal, resolve(path)), entries };
}

export function readTextFile(rootReal: string, reqPath: string): ReadResponse {
  const path = safeExistingPath(rootReal, reqPath);
  const st = statSync(path);
  if (st.isDirectory()) throw new HttpError(400, "フォルダは開けません");
  if (st.size > MAX_EDIT_BYTES) throw new HttpError(413, "大きすぎてエディタでは開けません (上限2MiB)");
  const raw = readFileSync(path);
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new HttpError(415, "テキストファイルではありません");
  }
  return { path: relPath(rootReal, resolve(path)), content };
}

// -----------------------------------------------
// download 用に検証済み実パスとファイル名を返す。
// -----------------------------------------------
export function downloadTarget(rootReal: string, reqPath: string): { path: string; name: string } {
  const path = safeExistingPath(rootReal, reqPath);
  if (statSync(path).isDirectory()) throw new HttpError(400, "フォルダはダウンロードできません");
  return { path, name: basename(path) };
}

export function saveTextFile(rootReal: string, reqPath: string, content: string): void {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > MAX_EDIT_BYTES) throw new HttpError(413, "大きすぎます (上限2MiB)");
  const dest = safeNewPath(rootReal, reqPath, { parentMustExist: true });
  try {
    if (statSync(dest).isDirectory()) throw new HttpError(400, "フォルダには保存できません");
  } catch (e) {
    if (e instanceof HttpError) throw e;
  }
  writeFileSync(dest, bytes);
}

export function makeDir(rootReal: string, reqPath: string): void {
  const dest = safeNewPath(rootReal, reqPath);
  if (existsSync(dest)) throw new HttpError(409, "同名のものが既にあります");
  mkdirSync(dest, { recursive: true });
  // ------------------------------------------------------------
  // 作成後に実パスが root 内か再確認する (中間 symlink 差し替え対策)
  // ------------------------------------------------------------
  if (!isInside(rootReal, realpathSync(dest))) {
    rmSync(dest, { recursive: true, force: true });
    throw new HttpError(403, "ルート外のパスです (symlink)");
  }
}

export function deletePath(rootReal: string, reqPath: string): void {
  const parts = normalizeReqPath(reqPath);
  if (parts.length === 0) throw new HttpError(400, "ルートは削除できません");
  const path = safeExistingPath(rootReal, reqPath, { allowSymlinkItself: true });
  if (resolve(path) === rootReal) throw new HttpError(400, "ルートは削除できません");
  const st = lstatSync(path);
  if (st.isDirectory() && !st.isSymbolicLink()) {
    rmSync(path, { recursive: true, force: false });
  } else {
    // ------------------------------
    // symlink はリンク自体だけ消える
    // ------------------------------
    rmSync(path, { force: false });
  }
}

export function renamePath(rootReal: string, from: string, to: string): void {
  const fromParts = normalizeReqPath(from);
  if (fromParts.length === 0) throw new HttpError(400, "ルートは移動できません");
  const src = safeExistingPath(rootReal, from, { allowSymlinkItself: true });
  const dest = safeNewPath(rootReal, to, { parentMustExist: true });
  if (resolve(dest) === resolve(src)) return;
  if (lstatSync(src).isDirectory() && isInside(resolve(src), resolve(dest)) && resolve(dest) !== resolve(src)) {
    throw new HttpError(400, "フォルダを自分自身の中へは移動できません");
  }
  renameSync(src, dest);
}

// ------------------------------------------------------------
// upload 先 (ディレクトリ + ファイル名) を検証して返す。name は basename 化する。
// ------------------------------------------------------------
export function uploadDest(rootReal: string, dirReqPath: string, rawName: string): string {
  const name = basename(rawName.replace(/\\/g, "/"));
  if (!name || name === "." || name === "..") throw new HttpError(400, "ファイル名がありません");
  const dirParts = normalizeReqPath(dirReqPath || "/");
  return safeNewPath(rootReal, "/" + [...dirParts, name].join("/"), { parentMustExist: true });
}
