// ------------------------------------------------------------
// 更新アーティファクト配布: updateArtifactsDir 配下のファイルを
// /updates/<filename> で読み取り専用配信する。
// 用途は自己アップデートの取得元をプライベートネットワーク内で完結させること
// (例: 1台が配布元になり、他台の [[updateComponents]] url がその HTTPS URL を指す。
// 取得側は SHA-256 検証を行うため、配布物の改ざんは検出される)。
// 安全側の制約:
// - 既定は未設定 = 無効 (404)。設定すること自体が opt-in
// - basename のみ許可 (サブディレクトリ・一覧表示なし)
// - realpath 検証で配布ディレクトリ外 (symlink 脱出含む) を拒否
// - GET / HEAD のみ (呼び出し側でメソッドを制限する)
// ------------------------------------------------------------
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { applySecurityHeaders } from "./security";

// ------------------------------------------------------------
// basename として許可する文字 (先頭ドット・空白・制御文字は不可)。
// ------------------------------------------------------------
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

// ------------------------------------------------------------
// /updates/<filename> の生パスからファイル名を取り出して検証する。
// URL 正規化で消える %2e%2e 等も検出するため、呼び出し側は生パスを渡すこと。
// ------------------------------------------------------------
export function parseUpdateArtifactName(rawPath: string): string {
  const prefix = "/updates/";
  if (!rawPath.startsWith(prefix)) throw new HttpError(404, "見つかりません");
  const rest = rawPath.slice(prefix.length);
  let decoded: string;
  try { decoded = decodeURIComponent(rest); } catch { throw new HttpError(400, "不正なパスです"); }
  if (
    !decoded || decoded !== basename(decoded) ||
    decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0") ||
    decoded === "." || decoded === ".." || !FILENAME_RE.test(decoded)
  ) {
    throw new HttpError(403, "不正なパスです");
  }
  return decoded;
}

// ------------------------------------------------------------
// 配布ディレクトリ内の実ファイルパスを解決する (脱出・不在は HttpError)。
// ------------------------------------------------------------
export function resolveUpdateArtifact(dir: string, name: string): string {
  let dirReal: string;
  try { dirReal = realpathSync(dir); } catch { throw new HttpError(404, "見つかりません"); }
  const candidate = join(dirReal, name);
  if (!existsSync(candidate)) throw new HttpError(404, "見つかりません");
  let real: string;
  try { real = realpathSync(candidate); } catch { throw new HttpError(404, "見つかりません"); }
  if (!real.startsWith(dirReal + "/")) throw new HttpError(403, "不正なパスです");
  if (!statSync(real).isFile()) throw new HttpError(404, "見つかりません");
  return real;
}

// -----------------------------------------------
// GET / HEAD でアーティファクトを配信する。
// 未設定 (updateArtifactsDir=null) なら常に 404。
// -----------------------------------------------
export function serveUpdateArtifact(config: PortalConfig, req: Request, rawPath: string): Response {
  if (!config.updateArtifactsDir) throw new HttpError(404, "見つかりません");
  const name = parseUpdateArtifactName(rawPath);
  const filePath = resolveUpdateArtifact(config.updateArtifactsDir, name);
  const size = statSync(filePath).size;
  const headers = applySecurityHeaders(new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Cache-Control": "no-cache",
  }));
  if (req.method === "HEAD") return new Response(null, { headers });
  return new Response(Bun.file(filePath), { headers });
}
