// ------------------------------------------------------------
// tar.gz の安全な読み取り (バックアップ復元用)。
// 書き込み側は deploy.ts の ustar 生成。ここでは復元に必要な型のみ受け付け、
// ../・絶対パス・hardlink・デバイス等の危険エントリは明示エラーにする。
// ------------------------------------------------------------
import { gunzipSync } from "node:zlib";
import { HttpError } from "./errors";

export interface TarEntry {
  // ----------------------------------------------
  // 正規化済み相対パス ("/" 区切り、末尾 "/" なし)
  // ----------------------------------------------
  path: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  linkname: string;
  // ------------------
  // file のみ
  // ------------------
  data: Buffer;
}

export const TAR_MAX_TOTAL = 500 * 1024 * 1024;
export const TAR_MAX_ENTRIES = 10000;

function parseOctal(buf: Buffer, offset: number, len: number): number {
  const raw = buf.subarray(offset, offset + len).toString("ascii").replace(/\0.*$/, "").trim();
  if (raw === "") return 0;
  // ---------------------------------------
  // GNU base-256 形式は未対応として拒否する
  // ---------------------------------------
  if (buf[offset]! & 0x80) throw new HttpError(400, "未対応の tar 形式です (base-256)");
  const n = parseInt(raw, 8);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, "tar ヘッダが壊れています");
  return n;
}

function parseString(buf: Buffer, offset: number, len: number): string {
  const slice = buf.subarray(offset, offset + len);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString("utf-8");
}

export function normalizeTarPath(raw: string): string {
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0") || raw.includes("\\")) {
    throw new HttpError(400, `不正なパスを含むバックアップです: ${raw}`);
  }
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new HttpError(400, `不正なパスを含むバックアップです: ${raw}`);
  }
  return parts.join("/");
}

export function parseTarGz(gz: Buffer): TarEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: TAR_MAX_TOTAL + 64 * 1024 * 1024 });
  } catch {
    throw new HttpError(400, "バックアップ (tar.gz) として読み込めませんでした");
  }
  const entries: TarEntry[] = [];
  let total = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  let pos = 0;
  while (pos + 512 <= tar.length) {
    const header = tar.subarray(pos, pos + 512);
    // ------------------
    // 終端ブロック
    // ------------------
    if (header.every((b) => b === 0)) break;
    // ------------------
    // チェックサム検証
    // ------------------
    const stored = parseOctal(header, 148, 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (sum !== stored) throw new HttpError(400, "tar チェックサムが一致しません (破損の可能性)");
    const name = parseString(header, 0, 100);
    const prefix = parseString(header, 345, 155);
    const mode = parseOctal(header, 100, 8);
    const size = parseOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156]!);
    const linkname = parseString(header, 157, 100);
    const dataStart = pos + 512;
    if (dataStart + size > tar.length) throw new HttpError(400, "tar が途中で切れています");
    const data = tar.subarray(dataStart, dataStart + size);
    pos = dataStart + Math.ceil(size / 512) * 512;

    // ------------------
    // GNU longname
    // ------------------
    if (typeFlag === "L") {
      longName = data.toString("utf-8").replace(/\0.*$/, "");
      continue;
    }
    // ------------------
    // pax 拡張ヘッダ
    // ------------------
    if (typeFlag === "x" || typeFlag === "g") {
      if (typeFlag === "x") {
        const m = data.toString("utf-8").match(/\d+ path=([^\n]*)\n/);
        if (m) paxPath = m[1]!;
      }
      continue;
    }
    const rawPath = paxPath ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = null;
    paxPath = null;
    const path = normalizeTarPath(rawPath);
    if (!path) continue;
    if (entries.length >= TAR_MAX_ENTRIES) throw new HttpError(400, `エントリ数が多すぎます (上限 ${TAR_MAX_ENTRIES})`);
    if (typeFlag === "5") {
      entries.push({ path, type: "dir", size: 0, mode, linkname: "", data: Buffer.alloc(0) });
    } else if (typeFlag === "2") {
      entries.push({ path, type: "symlink", size: 0, mode, linkname, data: Buffer.alloc(0) });
    } else if (typeFlag === "0" || typeFlag === "\0" || typeFlag === "") {
      total += size;
      if (total > TAR_MAX_TOTAL) throw new HttpError(400, "バックアップの展開後サイズが大きすぎます");
      entries.push({ path, type: "file", size, mode, linkname: "", data: Buffer.from(data) });
    } else {
      throw new HttpError(400, `未対応の tar エントリ種別です (${typeFlag}): ${path}`);
    }
  }
  return entries;
}
