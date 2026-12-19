// ------------------------------------------------------------
// Bot デプロイ: ZIP 検査 → tar.gz バックアップ → 上書きのみ反映 → pm2 再起動。
// 現行 portal_deploy.py の仕様を移植し、同一 target の同時 apply ロック (409) を追加。
// ------------------------------------------------------------
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync,
  mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createGzip } from "node:zlib";
import type {
  DeployApplyResponse, DeployBackupsResponse, DeployDiffResponse, DeployInspectResponse,
  DeployRestoreResponse, DeployTargetsResponse, HealthCheckResult,
} from "../shared/types";
import type { DeployTargetConfig, PortalConfig } from "./config";
import { HttpError } from "./errors";
import { runCommand, sleep, which } from "./exec";
import { isInside } from "./files";
import { runHealthCheck, type HealthDeps } from "./health";
import { getPm2Apps } from "./services";
import { parseTarGz } from "./tar";
import { inspectZip, isProtected, ZipArchive } from "./zip";

const KEEP_BACKUPS = 5;
const BACKUP_SKIP_DIRS = new Set(["venv", "__pycache__", ".git"]);

interface StagedMeta { file: string; ts: number }
interface DeployState {
  [name: string]: { last_deploy?: { ts: number; file: string | null; copied: number; skipped: number; backup: string | null } };
}
// ------------------
// v1 の秒表記を吸収
// ------------------
const toMs = (ts: number) => (ts < 1e12 ? Math.round(ts * 1000) : ts);

export class DeployManager {
  private applying = new Set<string>();
  readonly stagingDir: string;
  readonly backupsDir: string;
  private statePath: string;

  constructor(
    private config: PortalConfig,
    private healthDeps: HealthDeps = {},
  ) {
    this.stagingDir = join(config.deployDir, "staging");
    this.backupsDir = join(config.deployDir, "backups");
    this.statePath = join(config.deployDir, "state.json");
  }

  private target(name: string): DeployTargetConfig {
    const t = this.config.deployTargets.find((x) => x.name === name);
    if (!t) throw new HttpError(400, "対象外のデプロイ先です");
    return t;
  }
  private stagedZip(name: string) { return join(this.stagingDir, `${name}.zip`); }
  private stagedMetaPath(name: string) { return join(this.stagingDir, `${name}.json`); }

  private loadState(): DeployState {
    try { return JSON.parse(readFileSync(this.statePath, "utf-8")); } catch { return {}; }
  }
  private saveState(state: DeployState): void {
    mkdirSync(this.config.deployDir, { recursive: true });
    const tmp = this.statePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, this.statePath);
  }
  private readStagedMeta(name: string): StagedMeta | null {
    try {
      const m = JSON.parse(readFileSync(this.stagedMetaPath(name), "utf-8"));
      return { file: String(m.file ?? ""), ts: toMs(Number(m.ts ?? 0)) };
    } catch { return null; }
  }

  async targets(): Promise<DeployTargetsResponse> {
    const apps = (await getPm2Apps()) ?? [];
    const pm2Map = new Map(apps.map((a) => [a.name, {
      status: a.pm2_env?.status ?? "unknown", restarts: a.pm2_env?.restart_time ?? null,
    }]));
    const state = this.loadState();
    return {
      enabled: this.config.deployTargets.length > 0,
      targets: this.config.deployTargets.map((t) => {
        const last = state[t.name]?.last_deploy;
        return {
          name: t.name, dir: t.dir,
          exists: existsSync(t.dir) && statSync(t.dir).isDirectory(),
          hasEnv: existsSync(join(t.dir, ".env")),
          hasStart: existsSync(join(t.dir, "start.sh")),
          pm2: pm2Map.get(t.name) ?? null,
          protect: [...t.protect].sort(),
          lastDeploy: last ? { ...last, ts: toMs(last.ts) } : null,
          staged: this.readStagedMeta(t.name),
        };
      }),
    };
  }

  backups(name: string): DeployBackupsResponse {
    this.target(name);
    let names: string[] = [];
    // ------------------
    // 無ければ空
    // ------------------
    try { names = readdirSync(this.backupsDir).sort().reverse(); } catch { }
    const backups = names
      .filter((fn) => fn.startsWith(name + "-") && fn.endsWith(".tar.gz"))
      .map((fn) => {
        const st = statSync(join(this.backupsDir, fn));
        return { name: fn, size: st.size, mtime: Math.round(st.mtimeMs) };
      });
    return { backups };
  }

  // -----------------------------------------------------------
  // アップロード済み一時ファイルを検査して staging へ確定する。
  // -----------------------------------------------------------
  stageUpload(name: string, filename: string, tmpPath: string): DeployInspectResponse {
    const target = this.target(name);
    const file = basename(filename);
    if (!file.toLowerCase().endsWith(".zip")) throw new HttpError(400, "ZIP ファイルを選んでください");
    const buf = readFileSync(tmpPath);
    if (buf.length === 0) throw new HttpError(400, "ファイルが空です");
    const { root, files, total } = inspectZip(new ZipArchive(buf), target.protect);
    mkdirSync(this.stagingDir, { recursive: true });
    renameSync(tmpPath, this.stagedZip(name));
    writeFileSync(this.stagedMetaPath(name), JSON.stringify({ file, ts: Date.now() }));
    let diff: DeployDiffResponse | undefined;
    // --------------------------------
    // 差分が取れなくても検査結果は返す
    // --------------------------------
    try { diff = this.diff(name); } catch { }
    return { ok: true, file, root, total, files, diff };
  }

  discard(name: string): { ok: true } {
    this.target(name);
    for (const p of [this.stagedZip(name), this.stagedMetaPath(name)]) {
      // ------------------
      // ignore
      // ------------------
      try { rmSync(p, { force: true }); } catch { }
    }
    return { ok: true };
  }

  async apply(name: string): Promise<DeployApplyResponse> {
    const target = this.target(name);
    if (this.applying.has(name)) throw new HttpError(409, "この対象への反映が実行中です");
    const zipPath = this.stagedZip(name);
    if (!existsSync(zipPath)) throw new HttpError(404, "アップロード済みの ZIP がありません");
    this.applying.add(name);
    try {
      const meta = this.readStagedMeta(name);
      const zip = new ZipArchive(readFileSync(zipPath));
      const { root, files } = inspectZip(zip, target.protect);
      const backup = existsSync(target.dir) ? await this.makeBackup(target) : null;
      const tmp = mkdtempSync(join(this.config.deployDir, ".extract-"));
      let copied: string[], skipped: string[];
      try {
        this.extractAll(zip, tmp);
        ({ copied, skipped } = this.copyFiles(target, files, root, tmp));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      let { pm2, note } = await this.restartTarget(target);
      const health = await this.healthCheck(target);
      let rolledBack = false;
      if (health.configured && !health.ok && target.autoRollback) {
        // ----------------------------------------------------------
        // 反映後ヘルスチェック失敗: 反映前バックアップへ自動復元する
        // ----------------------------------------------------------
        if (backup) {
          this.restoreFromBackup(target, backup);
        } else {
          for (const rel of copied) {
            // ------------------
            // ignore
            // ------------------
            try { rmSync(join(target.dir, ...rel.split("/")), { force: true }); } catch { }
          }
        }
        const again = await this.restartTarget(target);
        pm2 = again.pm2;
        rolledBack = true;
        note = `ヘルスチェック失敗のため反映前へロールバックしました (${health.detail})`;
      } else if (health.configured && !health.ok) {
        note += ` / ヘルスチェック失敗 (autoRollback=false のため現状維持): ${health.detail}`;
      }
      const state = this.loadState();
      state[name] = {
        last_deploy: {
          ts: Date.now(), file: meta?.file ?? null,
          copied: copied.length, skipped: skipped.length, backup,
        },
      };
      this.saveState(state);
      this.discard(name);
      return { ok: true, backup, copied, skipped, pm2, note, health, rolledBack };
    } finally {
      this.applying.delete(name);
    }
  }

  private healthCheck(target: DeployTargetConfig): Promise<HealthCheckResult> {
    return runHealthCheck({
      url: target.healthUrl, cmd: target.healthCmd,
      timeoutMs: target.healthTimeoutMs, retries: target.healthRetries,
      cwd: target.dir,
    }, this.healthDeps);
  }

  // ------------------------------------------------------------
  // ステージング済み ZIP と配置先の差分プレビュー (追加/変更/同一/保護/残留)。
  // ------------------------------------------------------------
  diff(name: string): DeployDiffResponse {
    const target = this.target(name);
    const zipPath = this.stagedZip(name);
    if (!existsSync(zipPath)) throw new HttpError(404, "アップロード済みの ZIP がありません");
    const meta = this.readStagedMeta(name);
    const zip = new ZipArchive(readFileSync(zipPath));
    const { root, files } = inspectZip(zip, target.protect);
    // --------------------------------------------
    // rel パス → ZIP エントリ (内容ハッシュ比較用)
    // --------------------------------------------
    const entryByRel = new Map<string, (typeof zip.entries)[number]>();
    for (const entry of zip.entries) {
      if (entry.isDir) continue;
      const parts = entry.name.split("/").filter((x) => x !== "" && x !== ".");
      const full = parts.join("/");
      const rel = root && full.startsWith(root) ? full.slice(root.length) : full;
      if (rel) entryByRel.set(rel, entry);
    }
    const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
    const diff: DeployDiffResponse = {
      target: name, file: meta?.file ?? "",
      added: [], modified: [], unchanged: [], protectedSkipped: [],
      deleted: [], retained: [], retainedTruncated: false,
    };
    const zipPaths = new Set<string>();
    for (const f of files) {
      zipPaths.add(f.path);
      const dest = join(target.dir, ...f.path.split("/"));
      let currentSize: number | null = null;
      let isFile = false;
      try {
        const st = lstatSync(dest);
        if (st.isFile()) { isFile = true; currentSize = st.size; }
      // ------------------
      // 無ければ追加
      // ------------------
      } catch { }
      const entry = { path: f.path, size: f.size, currentSize };
      if (f.protected) { diff.protectedSkipped.push(entry); continue; }
      if (!isFile) { diff.added.push(entry); continue; }
      const zipEntry = entryByRel.get(f.path);
      const same = zipEntry !== undefined && currentSize === f.size &&
        sha(zip.extract(zipEntry)) === sha(readFileSync(dest));
      (same ? diff.unchanged : diff.modified).push(entry);
    }
    // ------------------------------------------------------------
    // 配置先にだけあるファイル = 削除されず残る (反映は上書きのみ)
    // ------------------------------------------------------------
    const RETAINED_CAP = 500;
    const walk = (abs: string, rel: string): void => {
      if (diff.retained.length >= RETAINED_CAP) { diff.retainedTruncated = true; return; }
      let names: string[] = [];
      try { names = readdirSync(abs).sort(); } catch { return; }
      for (const child of names) {
        const childRel = rel ? `${rel}/${child}` : child;
        const childAbs = join(abs, child);
        let st;
        try { st = lstatSync(childAbs); } catch { continue; }
        const prot = isProtected(childRel, target.protect);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          if (prot) {
            // ---------------------------------------------
            // venv / .git 等は中身を走査せず 1 件として示す
            // ---------------------------------------------
            if (diff.retained.length < RETAINED_CAP) {
              diff.retained.push({ path: childRel + "/", size: 0, protected: true });
            } else diff.retainedTruncated = true;
            continue;
          }
          walk(childAbs, childRel);
        } else if (!zipPaths.has(childRel)) {
          if (diff.retained.length < RETAINED_CAP) {
            diff.retained.push({ path: childRel, size: st.size, protected: prot });
          } else diff.retainedTruncated = true;
        }
      }
    };
    if (existsSync(target.dir)) walk(target.dir, "");
    return diff;
  }

  // ------------------------------------------------------------
  // バックアップ一覧からのワンクリック復元。
  // 復元直前の状態を安全バックアップし、保護対象 (.env 等) は現状を維持する。
  // 復元後ヘルスチェック失敗時は安全バックアップへ自動で戻す。
  // ------------------------------------------------------------
  async restore(name: string, backupName: string): Promise<DeployRestoreResponse> {
    const target = this.target(name);
    if (this.applying.has(name)) throw new HttpError(409, "この対象への反映が実行中です");
    const file = basename(backupName);
    if (file !== backupName || !file.startsWith(name + "-") || !file.endsWith(".tar.gz")) {
      throw new HttpError(400, "対象外のバックアップです");
    }
    if (!existsSync(join(this.backupsDir, file))) {
      throw new HttpError(404, "バックアップが見つかりません");
    }
    this.applying.add(name);
    try {
      const safetyBackup = existsSync(target.dir) ? await this.makeBackup(target) : null;
      const result = this.restoreFromBackup(target, file);
      let { pm2, note } = await this.restartTarget(target);
      const health = await this.healthCheck(target);
      let rolledBack = false;
      if (health.configured && !health.ok && target.autoRollback && safetyBackup) {
        this.restoreFromBackup(target, safetyBackup);
        const again = await this.restartTarget(target);
        pm2 = again.pm2;
        rolledBack = true;
        note = `ヘルスチェック失敗のため復元前へロールバックしました (${health.detail})`;
      }
      return {
        ok: true, target: name, restoredFrom: file, safetyBackup,
        restored: result.restored, removed: result.removed,
        protectedKept: result.protectedKept, pm2, health, rolledBack, note,
      };
    } finally {
      this.applying.delete(name);
    }
  }

  // ------------------------------------------------------------
  // tar.gz バックアップの内容で配置先を同期する (保護対象は触らない)。
  // バックアップに無い非保護ファイルは削除する (= 真の復元)。
  // ------------------------------------------------------------
  private restoreFromBackup(
    target: DeployTargetConfig, backupName: string,
  ): { restored: string[]; removed: string[]; protectedKept: string[] } {
    const entries = parseTarGz(readFileSync(join(this.backupsDir, backupName)));
    // ------------------------------------------------------------
    // バックアップは arcRoot (配置先フォルダ名) を先頭に含む。全エントリ共通なら剥がす
    // ------------------------------------------------------------
    let strip = "";
    if (entries.length > 0) {
      const first = entries[0]!.path.split("/")[0]!;
      if (entries.every((e) => e.path === first || e.path.startsWith(first + "/"))) strip = first + "/";
    }
    const desired = new Map<string, (typeof entries)[number]>();
    const protectedKept: string[] = [];
    for (const e of entries) {
      const rel = strip && e.path.startsWith(strip) ? e.path.slice(strip.length) : e.path;
      if (!rel) continue;
      if (isProtected(rel, target.protect)) {
        if (e.type !== "dir") protectedKept.push(rel);
        continue;
      }
      desired.set(rel, e);
    }
    mkdirSync(target.dir, { recursive: true });
    const targetReal = realpathSync(target.dir);

    // --------------------------------------------------------
    // 既存の非保護ファイルで、バックアップに無いものを削除する
    // --------------------------------------------------------
    const removed: string[] = [];
    const existingDirs: string[] = [];
    const walkExisting = (abs: string, rel: string): void => {
      let names: string[] = [];
      try { names = readdirSync(abs).sort(); } catch { return; }
      for (const child of names) {
        const childRel = rel ? `${rel}/${child}` : child;
        // ----------------------
        // 保護対象は一切触らない
        // ----------------------
        if (isProtected(childRel, target.protect)) continue;
        const childAbs = join(abs, child);
        let st;
        try { st = lstatSync(childAbs); } catch { continue; }
        if (st.isDirectory() && !st.isSymbolicLink()) {
          existingDirs.push(childRel);
          walkExisting(childAbs, childRel);
        } else if (!desired.has(childRel)) {
          rmSync(childAbs, { force: true });
          removed.push(childRel);
        }
      }
    };
    walkExisting(target.dir, "");

    const restored: string[] = [];
    for (const [rel, e] of desired) {
      const dest = join(targetReal, ...rel.split("/"));
      if (e.type === "dir") { mkdirSync(dest, { recursive: true }); continue; }
      mkdirSync(dirname(dest), { recursive: true });
      if (!isInside(targetReal, realpathSync(dirname(dest)))) {
        throw new HttpError(403, `復元先が対象フォルダの外を指しています: ${rel}`);
      }
      try {
        const st = lstatSync(dest);
        if (st.isDirectory() && !st.isSymbolicLink()) rmSync(dest, { recursive: true, force: true });
        else if (st.isSymbolicLink()) rmSync(dest, { force: true });
      // ------------------
      // 無ければそのまま
      // ------------------
      } catch { }
      if (e.type === "symlink") {
        // ------------------------------------------
        // 絶対パス / 対象外を指す symlink は作らない
        // ------------------------------------------
        const resolved = join(dirname(dest), e.linkname);
        if (e.linkname.startsWith("/") || !isInside(targetReal, resolved)) {
          protectedKept.push(`${rel} (対象外 symlink のため未復元)`);
          continue;
        }
        symlinkSync(e.linkname, dest);
      } else {
        writeFileSync(dest, e.data);
        // ------------------
        // ignore
        // ------------------
        try { chmodSync(dest, (e.mode & 0o777) || 0o644); } catch { }
      }
      restored.push(rel);
    }
    // -----------------------------------------
    // 空になったディレクトリを掃除する (深い順)
    // -----------------------------------------
    for (const rel of existingDirs.sort((a, b) => b.length - a.length)) {
      if (desired.has(rel)) continue;
      try {
        const abs = join(target.dir, ...rel.split("/"));
        if (readdirSync(abs).length === 0) rmSync(abs, { force: true });
      // ------------------
      // ignore
      // ------------------
      } catch { }
    }
    return { restored, removed, protectedKept };
  }

  private extractAll(zip: ZipArchive, tmp: string): void {
    for (const entry of zip.entries) {
      if (entry.isDir) continue;
      const parts = entry.name.split("/").filter((p) => p !== "" && p !== ".");
      if (parts.some((p) => p === "..")) throw new HttpError(400, `不正なパスを含む ZIP です: ${entry.name}`);
      const dest = join(tmp, ...parts);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, zip.extract(entry));
    }
  }

  private copyFiles(
    target: DeployTargetConfig,
    files: { path: string; protected: boolean }[],
    root: string, tmp: string,
  ): { copied: string[]; skipped: string[] } {
    const srcRoot = root ? join(tmp, root.replace(/\/$/, "")) : tmp;
    mkdirSync(target.dir, { recursive: true });
    const targetReal = realpathSync(target.dir);
    const copied: string[] = [], skipped: string[] = [];
    for (const entry of files) {
      const rel = entry.path;
      if (entry.protected) { skipped.push(rel); continue; }
      let src = join(srcRoot, ...rel.split("/"));
      if (!existsSync(src)) src = join(tmp, ...rel.split("/"));
      const dest = join(targetReal, ...rel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      // -------------------------------------------
      // 親が symlink で対象外へ出ていないか検証する
      // -------------------------------------------
      if (!isInside(targetReal, realpathSync(dirname(dest)))) {
        throw new HttpError(403, `反映先が対象フォルダの外を指しています: ${rel}`);
      }
      try {
        // --------------------
        // リンク先には書かない
        // --------------------
        if (lstatSync(dest).isSymbolicLink()) rmSync(dest, { force: true });
      // ------------------
      // 無ければそのまま
      // ------------------
      } catch { }
      copyFileSync(src, dest);
      copied.push(rel);
    }
    return { copied, skipped };
  }

  private async restartTarget(target: DeployTargetConfig): Promise<{
    pm2: { status: string; restarts: number | null } | null; note: string;
  }> {
    const pm2 = which("pm2");
    if (!pm2) return { pm2: null, note: "pm2 が見つからないため起動していません" };
    const statusOf = async () => {
      const apps = (await getPm2Apps()) ?? [];
      const app = apps.find((a) => a.name === target.name);
      return app ? { status: app.pm2_env?.status ?? "unknown", restarts: app.pm2_env?.restart_time ?? null } : null;
    };
    if (await statusOf()) {
      const res = await runCommand([pm2, "restart", target.name], { timeoutMs: 60_000 });
      if (!res.ok) throw new HttpError(500, "pm2 restart に失敗しました: " + (res.stderr || res.stdout).trim().slice(-300));
      await sleep(3000);
      return { pm2: await statusOf(), note: "pm2 で再起動しました" };
    }
    const hasEnv = existsSync(join(target.dir, ".env"));
    const hasStart = existsSync(join(target.dir, "start.sh"));
    if (hasEnv && hasStart) {
      const res = await runCommand([pm2, "start", "./start.sh", "--name", target.name],
        { timeoutMs: 60_000, cwd: target.dir });
      if (!res.ok) throw new HttpError(500, "pm2 start に失敗しました: " + (res.stderr || res.stdout).trim().slice(-300));
      await runCommand([pm2, "save"], { timeoutMs: 30_000 });
      await sleep(3000);
      return { pm2: await statusOf(), note: "pm2 に新規登録して起動しました" };
    }
    return { pm2: null, note: ".env が無いため起動していません (.env を置くと次回の反映で起動します)" };
  }

  // ------------------------------------------------------------
  // tar.gz バックアップ (自前 ustar + gzip、venv/__pycache__/.git 除外、5 世代)
  // 注意: .env は現行互換でバックアップに含まれる (秘密情報のコピーが残る点に留意)
  // ------------------------------------------------------------
  private async makeBackup(target: DeployTargetConfig): Promise<string> {
    mkdirSync(this.backupsDir, { recursive: true });
    const now = new Date();
    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
    const filename = `${target.name}-${stamp}.tar.gz`;
    const dest = join(this.backupsDir, filename);
    const gzip = createGzip();
    const out = createWriteStream(dest);
    gzip.pipe(out);
    const arcRoot = basename(target.dir);
    for await (const chunk of tarChunks(target.dir, arcRoot)) {
      if (!gzip.write(chunk)) await new Promise<void>((r) => gzip.once("drain", r));
    }
    gzip.end();
    await new Promise<void>((resolveP, reject) => {
      out.on("finish", resolveP); out.on("error", reject); gzip.on("error", reject);
    });
    const mine = readdirSync(this.backupsDir)
      .filter((f) => f.startsWith(target.name + "-") && f.endsWith(".tar.gz")).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) {
      // ------------------
      // ignore
      // ------------------
      try { rmSync(join(this.backupsDir, old), { force: true }); } catch { }
    }
    return filename;
  }
}

function ustarHeader(name: string, mode: number, size: number, mtime: number, type: string, linkname = ""): Buffer {
  const header = Buffer.alloc(512);
  const writeStr = (s: string, offset: number, len: number) => header.write(s, offset, len, "utf-8");
  const writeOct = (n: number, offset: number, len: number) =>
    header.write(n.toString(8).padStart(len - 1, "0") + "\0", offset, len, "ascii");
  let prefix = "";
  let shortName = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.lastIndexOf("/", name.length - 2);
    // ------------------------------------------------------------
    // ustar prefix 分割 (prefix<=155, name<=100)。収まらない場合は呼び出し側で GNU longname を使う
    // ------------------------------------------------------------
    if (idx > 0 && Buffer.byteLength(name.slice(0, idx)) <= 155 && Buffer.byteLength(name.slice(idx + 1)) <= 100) {
      prefix = name.slice(0, idx);
      shortName = name.slice(idx + 1);
    }
  }
  writeStr(shortName, 0, 100);
  writeOct(mode & 0o7777, 100, 8);
  // ------------------
  // uid
  // ------------------
  writeOct(0, 108, 8);
  // ------------------
  // gid
  // ------------------
  writeOct(0, 116, 8);
  writeOct(size, 124, 12);
  writeOct(Math.floor(mtime), 136, 12);
  // -----------------------
  // checksum 計算用スペース
  // -----------------------
  header.write("        ", 148, 8, "ascii");
  header.write(type, 156, 1, "ascii");
  writeStr(linkname, 157, 100);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) writeStr(prefix, 345, 155);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

async function* tarChunks(rootDir: string, arcRoot: string): AsyncGenerator<Buffer> {
  const walk = function* (abs: string, arc: string): Generator<{ abs: string; arc: string }> {
    yield { abs, arc };
    let names: string[] = [];
    try { names = readdirSync(abs).sort(); } catch { return; }
    for (const name of names) {
      if (BACKUP_SKIP_DIRS.has(name)) continue;
      const childAbs = join(abs, name);
      const childArc = `${arc}/${name}`;
      let st;
      try { st = lstatSync(childAbs); } catch { continue; }
      if (st.isDirectory()) yield* walk(childAbs, childArc);
      else yield { abs: childAbs, arc: childArc };
    }
  };
  for (const { abs, arc } of walk(rootDir, arcRoot)) {
    const st = lstatSync(abs);
    const isDir = st.isDirectory();
    const isLink = st.isSymbolicLink();
    const name = isDir ? arc + "/" : arc;
    // ------------------------------------------------
    // 長いパスは GNU longname ('L') エントリで表現する
    // ------------------------------------------------
    if (Buffer.byteLength(name) > 100) {
      const nameBuf = Buffer.from(name + "\0", "utf-8");
      yield ustarHeader("././@LongLink", 0o644, nameBuf.length, st.mtimeMs / 1000, "L");
      yield nameBuf;
      const pad = (512 - (nameBuf.length % 512)) % 512;
      if (pad) yield Buffer.alloc(pad);
    }
    if (isDir) {
      yield ustarHeader(name, st.mode, 0, st.mtimeMs / 1000, "5");
    } else if (isLink) {
      yield ustarHeader(name, 0o777, 0, st.mtimeMs / 1000, "2", readlinkSync(abs));
    } else if (st.isFile()) {
      yield ustarHeader(name, st.mode, st.size, st.mtimeMs / 1000, "0");
      const data = readFileSync(abs);
      yield data;
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) yield Buffer.alloc(pad);
    }
    // ------------------------------------
    // それ以外 (socket/fifo 等) は含めない
    // ------------------------------------
  }
  // ------------------
  // 終端ブロック x2
  // ------------------
  yield Buffer.alloc(1024);
}

