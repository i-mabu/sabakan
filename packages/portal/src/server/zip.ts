// ------------------------------------------------------------
// ZIP の自前パース (中央ディレクトリ読取、store/deflate 展開)。
// zip64 は未対応として明示エラーにする。検査仕様は現行 portal_deploy.py を移植。
// ------------------------------------------------------------
import { inflateRawSync } from "node:zlib";
import { HttpError } from "./errors";

export const DEPLOY_MAX_EXTRACT = 500 * 1024 * 1024;
export const DEPLOY_MAX_FILES = 10000;

export interface ZipEntry {
  // -------------------------------
  // 正規化済み相対パス ("/" 区切り)
  // -------------------------------
  name: string;
  // ------------------
  // 展開後サイズ
  // ------------------
  size: number;
  compressedSize: number;
  method: number;
  localOffset: number;
  externalAttr: number;
  isDir: boolean;
  isSymlink: boolean;
}

export class ZipArchive {
  readonly entries: ZipEntry[] = [];
  constructor(private buf: Buffer) {
    this.parseCentralDirectory();
  }

  private parseCentralDirectory(): void {
    const buf = this.buf;
    // ----------------------------------------------
    // EOCD (End of Central Directory) を末尾から探す
    // ----------------------------------------------
    let eocd = -1;
    const minPos = Math.max(0, buf.length - (65536 + 22));
    for (let i = buf.length - 22; i >= minPos; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new HttpError(400, "ZIP として読み込めませんでした");
    const count = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new HttpError(400, "zip64 形式の ZIP は未対応です");
    }
    let pos = cdOffset;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
        throw new HttpError(400, "ZIP の中央ディレクトリが壊れています");
      }
      const method = buf.readUInt16LE(pos + 10);
      const compressedSize = buf.readUInt32LE(pos + 20);
      const size = buf.readUInt32LE(pos + 24);
      const nameLen = buf.readUInt16LE(pos + 28);
      const extraLen = buf.readUInt16LE(pos + 30);
      const commentLen = buf.readUInt16LE(pos + 32);
      const externalAttr = buf.readUInt32LE(pos + 38);
      const localOffset = buf.readUInt32LE(pos + 42);
      if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
        throw new HttpError(400, "zip64 形式の ZIP は未対応です");
      }
      const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
      let rawName: string;
      try {
        rawName = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
      } catch {
        rawName = nameBytes.toString("latin1");
      }
      const mode = (externalAttr >>> 16) & 0o170000;
      this.entries.push({
        name: rawName.replace(/\\/g, "/"),
        size, compressedSize, method, localOffset, externalAttr,
        isDir: rawName.endsWith("/") || rawName.endsWith("\\"),
        isSymlink: mode === 0o120000,
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
  }

  extract(entry: ZipEntry): Buffer {
    const buf = this.buf;
    const pos = entry.localOffset;
    if (pos + 30 > buf.length || buf.readUInt32LE(pos) !== 0x04034b50) {
      throw new HttpError(400, `ZIP のエントリが壊れています: ${entry.name}`);
    }
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const dataStart = pos + 30 + nameLen + extraLen;
    const data = buf.subarray(dataStart, dataStart + entry.compressedSize);
    if (data.length !== entry.compressedSize) {
      throw new HttpError(400, `ZIP のエントリが壊れています: ${entry.name}`);
    }
    let out: Buffer;
    if (entry.method === 0) {
      out = Buffer.from(data);
    } else if (entry.method === 8) {
      try {
        out = inflateRawSync(data, { maxOutputLength: DEPLOY_MAX_EXTRACT });
      } catch {
        throw new HttpError(400, `ZIP の展開に失敗しました: ${entry.name}`);
      }
    } else {
      throw new HttpError(400, `未対応の圧縮方式です (method=${entry.method}): ${entry.name}`);
    }
    if (out.length !== entry.size) {
      throw new HttpError(400, `ZIP のエントリサイズが一致しません: ${entry.name}`);
    }
    return out;
  }
}

// ------------------------------------------------------------
// 保護判定: 先頭要素が protect に含まれる、または .env 系は任意階層で保護。
// ------------------------------------------------------------
export function isProtected(rel: string, protect: Iterable<string>): boolean {
  const set = protect instanceof Set ? protect : new Set(protect);
  const parts = rel.split("/");
  if (set.has(parts[0]!)) return true;
  const base = parts[parts.length - 1]!;
  return base === ".env" || base.startsWith(".env.");
}

export interface InspectedFile { path: string; size: number; protected: boolean }
export interface InspectResult { root: string; files: InspectedFile[]; total: number }

// ------------------------------------------------------------
// ZIP を検査し、コードルート (main.py のある場所: 直下か 1 階層下) と
// ファイル一覧 (保護判定付き) を返す。../・絶対パス・symlink は拒否。
// ------------------------------------------------------------
export function inspectZip(zip: ZipArchive, protect: Iterable<string>): InspectResult {
  const protectSet = new Set(protect);
  const entries: { name: string; size: number }[] = [];
  let total = 0;
  for (const entry of zip.entries) {
    if (entry.isSymlink) {
      throw new HttpError(400, `シンボリックリンクを含む ZIP は扱えません: ${entry.name}`);
    }
    if (entry.isDir) continue;
    const raw = entry.name;
    const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.length === 0 || parts.some((p) => p === "..") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
      throw new HttpError(400, `不正なパスを含む ZIP です: ${entry.name}`);
    }
    entries.push({ name: parts.join("/"), size: entry.size });
    total += entry.size;
  }
  if (entries.length === 0) throw new HttpError(400, "ZIP にファイルが入っていません");
  if (entries.length > DEPLOY_MAX_FILES) {
    throw new HttpError(400, `ファイル数が多すぎます (上限 ${DEPLOY_MAX_FILES})`);
  }
  if (total > DEPLOY_MAX_EXTRACT) {
    throw new HttpError(400, `展開後のサイズが大きすぎます (上限 ${DEPLOY_MAX_EXTRACT / 1048576} MiB)`);
  }
  const names = entries.map((e) => e.name);
  let root = "";
  if (!names.includes("main.py")) {
    const candidates = names.filter((n) => n.split("/").length === 2 && n.endsWith("/main.py"));
    if (candidates.length !== 1) {
      throw new HttpError(400, "main.py が ZIP のルートにも1階層下にも見つかりません");
    }
    root = candidates[0]!.split("/")[0] + "/";
  }
  const files: InspectedFile[] = [];
  for (const { name, size } of entries) {
    const rel = root && name.startsWith(root) ? name.slice(root.length) : name;
    if (rel) files.push({ path: rel, size, protected: isProtected(rel, protectSet) });
  }
  return { root, files, total: files.reduce((a, f) => a + f.size, 0) };
}
