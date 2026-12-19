// ------------------------------------------------------------
// 設定の読み込みと検証。
// 優先順位: 環境変数 > portal.toml (SABAKAN_PORTAL_CONFIG または ./portal.toml) > 既定値。
// 環境変数は SABAKAN_PORTAL_* が正。旧 PORTAL_* も後方互換として読む
// (新名が設定されていれば新名を優先する)。
// 検証方針: 起動に必須の項目 (port/bind/peers/deployTargets 等) の不正は起動時エラーで
// 明示して終了する。links のような任意表示項目の軽微な不正は WARN + 無視で起動を続ける
// (リンク集の typo でポータル全体が落ちる方が運用上悪いため)。
// ------------------------------------------------------------
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { LinkItem, PeerConfig } from "../shared/types";

export const VERSION = "2.1.0";

export interface DeployTargetConfig {
  name: string; dir: string; protect: string[];
  // ------------------------------------------------------------
  // 反映後ヘルスチェック (任意)。URL は 2xx、コマンドは終了コード 0 で成功。
  // ------------------------------------------------------------
  healthUrl?: string; healthCmd?: string;
  healthTimeoutMs: number; healthRetries: number;
  // ------------------------------------------------------------
  // ヘルスチェック失敗時に反映前バックアップへ自動復元するか (既定 true)。
  // ------------------------------------------------------------
  autoRollback: boolean;
}
// ------------------------------------------------------------
// 自己アップデート対象コンポーネント (portal 本体 / 外部監視エージェント等)。
// ------------------------------------------------------------
export interface UpdateComponentConfig {
  name: string;
  // ------------------------------------------
  // 取得元 (https 必須、loopback のみ http 可)
  // ------------------------------------------
  url: string;
  // -------------------------------------------------
  // 期待する SHA-256 (小文字 hex 64 桁)。不一致は拒否
  // -------------------------------------------------
  sha256: string;
  // ------------------------
  // 配置先バイナリの絶対パス
  // ------------------------
  installPath: string;
  // -----------------------------
  // 表示用バージョン文字列 (任意)
  // -----------------------------
  version?: string;
  // -----------------------------------------------
  // 切替後の再起動コマンド (任意、設定宣言者の責任)
  // -----------------------------------------------
  restartCmd?: string;
  // -----------------------------------------------------------
  // 切替前検証コマンド。"{path}" が新バイナリのパスに置換される
  // -----------------------------------------------------------
  verifyCmd?: string;
  healthUrl?: string; healthCmd?: string; healthTimeoutMs: number;
}
// ------------------------------------------------------------
// 外部自己監視 (guard) のチェック宣言 ([guardChecks])。状態連携の [guard] とは別。
// portal 自体は対処を実行せず、設定 GUI の編集対象として保持する。
// ------------------------------------------------------------
export interface GuardChecksConfig {
  enabled: boolean;
  intervalMin: number;
  // ------------------
  // 監視対象サービス名
  // ------------------
  services: string[];
  // -----------------------------------------
  // 失敗サービスを自動再起動するか (危険設定)
  // -----------------------------------------
  restartFailed: boolean;
  // -------------------------------
  // ログ切り捨てしきい値 (0 = 無効)
  // -------------------------------
  logTruncateMb: number;
}
export interface AlertConfig {
  cpuPct: number; memPct: number; diskPct: number; cooldownMin: number; checkPeers: boolean;
}
// ------------------------------------------------------------
// 危険機能の opt-in フラグ。全て既定 false で、明示的に有効化した場合のみ使える。
// ------------------------------------------------------------
export interface FeatureConfig {
  terminal: boolean;
  fileWrite: boolean;
  serviceActions: boolean;
  reboot: boolean;
  // ---------------------------------------------------------
  // バックアップからのワンクリック復元 (上書き・削除を伴う)。
  // ---------------------------------------------------------
  deployRestore: boolean;
  // --------------------------------------
  // 設定 GUI からの portal.toml 書き込み。
  // --------------------------------------
  configEdit: boolean;
  // ------------------------------
  // 全台一括操作 (ピア API 経由)。
  // ------------------------------
  bulkActions: boolean;
  // ------------------------------------------------
  // 自己アップデート (宣言済み URL + SHA-256 のみ)。
  // ------------------------------------------------
  selfUpdate: boolean;
  // -------------------------
  // Web Push 購読の受け付け。
  // -------------------------
  push: boolean;
}
// ------------------------------------------------------------
// 自己監視 (guard) 状態連携。stateDir 未設定なら無効 (UI 非表示) が既定。
// guard の dry-run は状態ファイルへ何も書かないため、dry-run 中は
// dryRun=true の宣言か、dry-run 出力を別ディレクトリへ出す運用での
// dryRunStateDir 指定で「dry-run/未取得」を正しく表示する。
// ------------------------------------------------------------
export interface GuardConfig {
  stateDir: string | null;
  dryRunStateDir: string | null;
  dryRun: boolean;
  staleAfterSec: number;
}
// ------------------------------------------------------------
// ディスク内訳の走査設定。paths が走査許可範囲 (既定は root のみ)。
// ------------------------------------------------------------
export interface DiskConfig {
  paths: string[];
  cacheTtlSec: number;
  timeoutMs: number;
}
export interface PortalConfig {
  name: string;
  port: number;
  // ----------------------
  // "auto" | IP | ホスト名
  // ----------------------
  bind: string;
  root: string;
  services: string[];
  peers: PeerConfig[];
  links: LinkItem[];
  deployTargets: DeployTargetConfig[];
  deployDir: string;
  dataDir: string;
  historyRetentionDays: number;
  allowedUsers: string[];
  allowedHosts: string[];
  rebootCmd: string;
  // --------------------------------------------------
  // 秘密のため環境変数 SABAKAN_PORTAL_WEBHOOK_URL のみ
  // --------------------------------------------------
  webhookUrl: string | null;
  alerts: AlertConfig;
  features: FeatureConfig;
  guard: GuardConfig;
  disk: DiskConfig;
  guardChecks: GuardChecksConfig;
  updateComponents: UpdateComponentConfig[];
  // ------------------------------------------------------------
  // 更新アーティファクト配布ディレクトリ (任意)。設定すると配下のファイルを
  // /updates/<filename> で読み取り専用配信する。未設定 (null) が既定で無効。
  // 自己アップデートの取得元をプライベートネットワーク内で完結させる用途。
  // ------------------------------------------------------------
  updateArtifactsDir: string | null;
  // ------------------------------------------------------------
  // VAPID subject (mailto: または https:)。秘密鍵は環境変数か権限付きファイルのみ。
  // ------------------------------------------------------------
  pushSubject: string;
  // ------------------------------------------------------------
  // 環境変数で上書きされている項目名 (設定 GUI で「ファイル編集が効かない」旨を示す)。
  // ------------------------------------------------------------
  envOverrides: string[];
  configPath: string | null;
}

export class ConfigError extends Error {}

// ------------------------------------------------------------
// 旧環境変数名 (PORTAL_*) を新名 (SABAKAN_PORTAL_*) へ寄せる。
// 新名が既にあれば新名を優先し、旧名は無視する。
// ------------------------------------------------------------
export function normalizePortalEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("PORTAL_") && v !== undefined) {
      const nk = `SABAKAN_${k}`;
      if (out[nk] === undefined) out[nk] = v;
    }
  }
  return out;
}


// -------------------------------------------------------
// peers の既定は空 (単一台運用)。複数台は設定で明示する。
// -------------------------------------------------------

export const DEFAULT_PROTECT = [".env", "venv", ".git", "__pycache__"];

function fail(msg: string): never { throw new ConfigError(msg); }
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function asString(v: unknown, key: string): string {
  if (typeof v !== "string" || v.trim() === "") fail(`設定 ${key} は空でない文字列が必要です`);
  return (v as string).trim();
}
function asPort(v: unknown, key: string): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 65535) {
    fail(`設定 ${key} は 1..65535 の整数が必要です: ${String(v)}`);
  }
  return n;
}
function asStringArray(v: unknown, key: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    fail(`設定 ${key} は文字列の配列が必要です`);
  }
  return (v as string[]).map((s) => s.trim()).filter(Boolean);
}
function absPath(p: string, cwd: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}
const splitCsv = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

// ------------------------------------------------------------
// SABAKAN_PORTAL_PEERS の "名前=host[,名前=host:port]" 形式を解析する。
// ------------------------------------------------------------
export function parsePeersEnv(raw: string): PeerConfig[] {
  const peers: PeerConfig[] = [];
  for (const part of splitCsv(raw)) {
    const eq = part.indexOf("=");
    if (eq <= 0) fail(`SABAKAN_PORTAL_PEERS の形式が不正です: ${part} (名前=host)`);
    const name = part.slice(0, eq).trim();
    let host = part.slice(eq + 1).trim();
    let port = 8800;
    const m = host.match(/^(.+):(\d+)$/);
    if (m && !host.startsWith("[")) { host = m[1]!; port = asPort(m[2], "peers.port"); }
    if (!name || !host) fail(`SABAKAN_PORTAL_PEERS の形式が不正です: ${part}`);
    peers.push({ name, host, port });
  }
  return peers;
}

// ------------------------------------------------------------
// SABAKAN_PORTAL_DEPLOY_TARGETS の現行書式 "名前=dir::保護::保護[,名前=dir...]" を解析する。
// ------------------------------------------------------------
export function parseDeployTargetsEnv(raw: string, cwd: string): DeployTargetConfig[] {
  const targets: DeployTargetConfig[] = [];
  for (const part of splitCsv(raw)) {
    const eq = part.indexOf("=");
    if (eq <= 0) fail(`SABAKAN_PORTAL_DEPLOY_TARGETS の形式が不正です: ${part} (名前=dir)`);
    const name = part.slice(0, eq).trim();
    const segments = part.slice(eq + 1).split("::").map((s) => s.trim());
    const dir = segments[0] ?? "";
    if (!name || !dir) fail(`SABAKAN_PORTAL_DEPLOY_TARGETS の形式が不正です: ${part}`);
    const protect = [...new Set([...DEFAULT_PROTECT, ...segments.slice(1).filter(Boolean)])];
    targets.push({
      name, dir: absPath(dir, cwd), protect,
      healthTimeoutMs: 10000, healthRetries: 3, autoRollback: true,
    });
  }
  return targets;
}

function parsePeersToml(v: unknown): PeerConfig[] {
  if (!Array.isArray(v)) fail("設定 peers はテーブル配列 ([[peers]]) が必要です");
  return v.map((item, i) => {
    if (!isObj(item)) fail(`設定 peers[${i}] はテーブルが必要です`);
    return {
      name: asString(item.name, `peers[${i}].name`),
      host: asString(item.host, `peers[${i}].host`),
      port: item.port === undefined ? 8800 : asPort(item.port, `peers[${i}].port`),
    };
  });
}

function parseDeployTargetsToml(v: unknown, cwd: string): DeployTargetConfig[] {
  if (!Array.isArray(v)) fail("設定 deployTargets はテーブル配列 ([[deployTargets]]) が必要です");
  return v.map((item, i) => {
    if (!isObj(item)) fail(`設定 deployTargets[${i}] はテーブルが必要です`);
    const extra = item.protect === undefined ? [] : asStringArray(item.protect, `deployTargets[${i}].protect`);
    return {
      name: asString(item.name, `deployTargets[${i}].name`),
      dir: absPath(asString(item.dir, `deployTargets[${i}].dir`), cwd),
      protect: [...new Set([...DEFAULT_PROTECT, ...extra])],
      healthUrl: optUrl(item.healthUrl, `deployTargets[${i}].healthUrl`),
      healthCmd: optString(item.healthCmd, `deployTargets[${i}].healthCmd`),
      healthTimeoutMs: optTimeoutMs(item.healthTimeoutMs, `deployTargets[${i}].healthTimeoutMs`),
      healthRetries: optRetries(item.healthRetries, `deployTargets[${i}].healthRetries`),
      autoRollback: optBool(item.autoRollback, `deployTargets[${i}].autoRollback`, true),
    };
  });
}

function parseLinks(v: unknown): LinkItem[] {
  // ---------------------------------------------------------
  // links は任意項目: 不正な要素は WARN + 無視 (起動は続ける)
  // ---------------------------------------------------------
  if (v === undefined) return [];
  if (!Array.isArray(v)) { console.warn("[portal] WARN: links が配列でないため無視します"); return []; }
  const links: LinkItem[] = [];
  for (const item of v) {
    if (!isObj(item) || typeof item.name !== "string" || !item.name.trim()) {
      console.warn("[portal] WARN: 不正な links 要素を無視します:", item);
      continue;
    }
    links.push({
      name: item.name.trim(),
      url: typeof item.url === "string" ? item.url : "",
      info: typeof item.info === "string" ? item.info : "",
      desc: typeof item.desc === "string" ? item.desc : "",
    });
  }
  return links;
}

function parseAlerts(v: unknown): AlertConfig {
  const a: AlertConfig = { cpuPct: 95, memPct: 90, diskPct: 90, cooldownMin: 30, checkPeers: true };
  if (v === undefined) return a;
  if (!isObj(v)) fail("設定 alerts はテーブル ([alerts]) が必要です");
  for (const key of ["cpuPct", "memPct", "diskPct"] as const) {
    if (v[key] !== undefined) {
      const n = v[key];
      if (typeof n !== "number" || n <= 0 || n > 100) fail(`設定 alerts.${key} は 0< x <=100 が必要です`);
      a[key] = n;
    }
  }
  if (v.cooldownMin !== undefined) {
    if (typeof v.cooldownMin !== "number" || v.cooldownMin < 0) fail("設定 alerts.cooldownMin は 0 以上が必要です");
    a.cooldownMin = v.cooldownMin;
  }
  if (v.checkPeers !== undefined) {
    if (typeof v.checkPeers !== "boolean") fail("設定 alerts.checkPeers は真偽値が必要です");
    a.checkPeers = v.checkPeers;
  }
  return a;
}

function optString(v: unknown, key: string): string | undefined {
  if (v === undefined) return undefined;
  return asString(v, key);
}
function optUrl(v: unknown, key: string): string | undefined {
  const s = optString(v, key);
  if (s === undefined) return undefined;
  let u: URL;
  try { u = new URL(s); } catch { return fail(`設定 ${key} は URL が必要です: ${s}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") fail(`設定 ${key} は http/https URL が必要です`);
  return s;
}
function optTimeoutMs(v: unknown, key: string): number {
  if (v === undefined) return 10000;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 100 || v > 300000) {
    fail(`設定 ${key} は 100..300000 の整数 (ms) が必要です`);
  }
  return v;
}
function optRetries(v: unknown, key: string): number {
  if (v === undefined) return 3;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 20) {
    fail(`設定 ${key} は 1..20 の整数が必要です`);
  }
  return v;
}
function optBool(v: unknown, key: string, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") fail(`設定 ${key} は真偽値が必要です`);
  return v;
}

export const DEFAULT_GUARD_CHECKS: GuardChecksConfig = {
  enabled: false, intervalMin: 5, services: [], restartFailed: false, logTruncateMb: 0,
};

function parseGuardChecks(v: unknown): GuardChecksConfig {
  const g: GuardChecksConfig = { ...DEFAULT_GUARD_CHECKS, services: [] };
  if (v === undefined) return g;
  if (!isObj(v)) fail("設定 guardChecks はテーブル ([guardChecks]) が必要です");
  g.enabled = optBool(v.enabled, "guardChecks.enabled", false);
  g.restartFailed = optBool(v.restartFailed, "guardChecks.restartFailed", false);
  if (v.intervalMin !== undefined) {
    if (typeof v.intervalMin !== "number" || v.intervalMin < 1 || v.intervalMin > 1440) {
      fail("設定 guardChecks.intervalMin は 1..1440 が必要です");
    }
    g.intervalMin = v.intervalMin;
  }
  if (v.services !== undefined) g.services = asStringArray(v.services, "guardChecks.services");
  if (v.logTruncateMb !== undefined) {
    if (typeof v.logTruncateMb !== "number" || v.logTruncateMb < 0 || v.logTruncateMb > 102400) {
      fail("設定 guardChecks.logTruncateMb は 0..102400 が必要です");
    }
    g.logTruncateMb = v.logTruncateMb;
  }
  return g;
}

function parseUpdateComponents(v: unknown, cwd: string): UpdateComponentConfig[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail("設定 updateComponents はテーブル配列 ([[updateComponents]]) が必要です");
  return v.map((item, i) => {
    if (!isObj(item)) fail(`設定 updateComponents[${i}] はテーブルが必要です`);
    const url = optUrl(item.url, `updateComponents[${i}].url`);
    if (!url) fail(`設定 updateComponents[${i}].url が必要です`);
    const u = new URL(url!);
    const loopback = ["127.0.0.1", "localhost", "::1"].includes(u.hostname);
    if (u.protocol !== "https:" && !loopback) {
      fail(`設定 updateComponents[${i}].url は https が必要です (loopback のみ http 可)`);
    }
    const sha = asString(item.sha256, `updateComponents[${i}].sha256`).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) fail(`設定 updateComponents[${i}].sha256 は 64 桁 hex が必要です`);
    return {
      name: asString(item.name, `updateComponents[${i}].name`),
      url: url!, sha256: sha,
      installPath: absPath(asString(item.installPath, `updateComponents[${i}].installPath`), cwd),
      version: optString(item.version, `updateComponents[${i}].version`),
      restartCmd: optString(item.restartCmd, `updateComponents[${i}].restartCmd`),
      verifyCmd: optString(item.verifyCmd, `updateComponents[${i}].verifyCmd`),
      healthUrl: optUrl(item.healthUrl, `updateComponents[${i}].healthUrl`),
      healthCmd: optString(item.healthCmd, `updateComponents[${i}].healthCmd`),
      healthTimeoutMs: optTimeoutMs(item.healthTimeoutMs, `updateComponents[${i}].healthTimeoutMs`),
    };
  });
}

function parseFeatures(v: unknown): FeatureConfig {
  const f: FeatureConfig = {
    terminal: false, fileWrite: false, serviceActions: false, reboot: false,
    deployRestore: false, configEdit: false, bulkActions: false, selfUpdate: false, push: false,
  };
  if (v === undefined) return f;
  if (!isObj(v)) fail("設定 features はテーブル ([features]) が必要です");
  for (const key of [
    "terminal", "fileWrite", "serviceActions", "reboot",
    "deployRestore", "configEdit", "bulkActions", "selfUpdate", "push",
  ] as const) {
    if (v[key] !== undefined) {
      if (typeof v[key] !== "boolean") fail(`設定 features.${key} は真偽値が必要です`);
      f[key] = v[key];
    }
  }
  return f;
}

// ------------------------------------------------------------
// 環境変数の真偽値 ("1"/"true" のみ有効、"0"/"false" は無効、それ以外はエラー)。
// ------------------------------------------------------------
function parseEnvFlag(raw: string, key: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false" || v === "") return false;
  return fail(`${key} は 1/true/0/false のいずれかが必要です: ${raw}`);
}

function parseGuard(v: unknown, cwd: string): GuardConfig {
  const g: GuardConfig = { stateDir: null, dryRunStateDir: null, dryRun: false, staleAfterSec: 900 };
  if (v === undefined) return g;
  if (!isObj(v)) fail("設定 guard はテーブル ([guard]) が必要です");
  if (v.stateDir !== undefined) g.stateDir = absPath(asString(v.stateDir, "guard.stateDir"), cwd);
  if (v.dryRunStateDir !== undefined) g.dryRunStateDir = absPath(asString(v.dryRunStateDir, "guard.dryRunStateDir"), cwd);
  if (v.dryRun !== undefined) {
    if (typeof v.dryRun !== "boolean") fail("設定 guard.dryRun は真偽値が必要です");
    g.dryRun = v.dryRun;
  }
  if (v.staleAfterSec !== undefined) {
    if (typeof v.staleAfterSec !== "number" || v.staleAfterSec < 0) fail("設定 guard.staleAfterSec は 0 以上が必要です");
    g.staleAfterSec = v.staleAfterSec;
  }
  return g;
}

function parseDisk(v: unknown, cwd: string): DiskConfig {
  const d: DiskConfig = { paths: [], cacheTtlSec: 600, timeoutMs: 15_000 };
  if (v === undefined) return d;
  if (!isObj(v)) fail("設定 disk はテーブル ([disk]) が必要です");
  if (v.paths !== undefined) d.paths = asStringArray(v.paths, "disk.paths").map((x) => absPath(x, cwd));
  if (v.cacheTtlSec !== undefined) {
    if (typeof v.cacheTtlSec !== "number" || v.cacheTtlSec < 0) fail("設定 disk.cacheTtlSec は 0 以上が必要です");
    d.cacheTtlSec = v.cacheTtlSec;
  }
  if (v.timeoutMs !== undefined) {
    if (typeof v.timeoutMs !== "number" || v.timeoutMs < 100 || v.timeoutMs > 300_000) {
      fail("設定 disk.timeoutMs は 100..300000 が必要です");
    }
    d.timeoutMs = Math.floor(v.timeoutMs);
  }
  return d;
}

// ------------------------------------------------------------
// TOML オブジェクト + 環境変数から設定を組み立てる (テスト可能な純粋関数)。
// ------------------------------------------------------------
export function buildConfig(
  toml: Record<string, unknown>,
  env: Record<string, string | undefined>,
  opts: { cwd?: string; configPath?: string | null } = {},
): PortalConfig {
  env = normalizePortalEnv(env);
  const cwd = opts.cwd ?? process.cwd();

  // ----------------------------------------
  // 秘密情報は TOML に書かれていても無視する
  // ----------------------------------------
  for (const k of ["webhookUrl", "webhook_url", "webhook"]) {
    if (k in toml) console.warn(`[portal] WARN: TOML の ${k} は無視します (SABAKAN_PORTAL_WEBHOOK_URL 環境変数を使ってください)`);
  }

  const cfg: PortalConfig = {
    name: hostname().split(".")[0] || "portal",
    port: 8800,
    // ------------------------------------------------------------
    // 安全な既定値: ローカルホストのみ。外部 (例: プライベートネットワーク内) へ
    // 開く場合は bind="auto" や具体的な IP を明示的に設定する (opt-in)。
    // ------------------------------------------------------------
    bind: "127.0.0.1",
    // ------------------------------------------------------------
    // ファイル閲覧ルートの既定はホームディレクトリ ($HOME、無ければ cwd)。
    // "/" 全体を開く場合は root="/" を明示する (起動時に WARN)。
    // ------------------------------------------------------------
    root: env.HOME?.trim() ? absPath(env.HOME.trim(), cwd) : cwd,
    services: [],
    peers: [],
    links: [],
    deployTargets: [],
    deployDir: absPath("./deploy", cwd),
    dataDir: absPath("./data", cwd),
    historyRetentionDays: 7,
    allowedUsers: [],
    allowedHosts: [],
    rebootCmd: "systemctl reboot",
    webhookUrl: null,
    alerts: parseAlerts(undefined),
    features: parseFeatures(undefined),
    guard: parseGuard(undefined, cwd),
    disk: parseDisk(undefined, cwd),
    guardChecks: parseGuardChecks(undefined),
    updateComponents: [],
    updateArtifactsDir: null,
    pushSubject: "mailto:admin@example.com",
    envOverrides: [],
    configPath: opts.configPath ?? null,
  };

  // ------------------
  // TOML
  // ------------------
  if (toml.name !== undefined) cfg.name = asString(toml.name, "name");
  if (toml.port !== undefined) cfg.port = asPort(toml.port, "port");
  if (toml.bind !== undefined) cfg.bind = asString(toml.bind, "bind");
  if (toml.root !== undefined) cfg.root = absPath(asString(toml.root, "root"), cwd);
  if (toml.services !== undefined) cfg.services = asStringArray(toml.services, "services");
  if (toml.peers !== undefined) cfg.peers = parsePeersToml(toml.peers);
  cfg.links = parseLinks(toml.links);
  if (toml.deployTargets !== undefined) cfg.deployTargets = parseDeployTargetsToml(toml.deployTargets, cwd);
  if (toml.deployDir !== undefined) cfg.deployDir = absPath(asString(toml.deployDir, "deployDir"), cwd);
  if (toml.dataDir !== undefined) cfg.dataDir = absPath(asString(toml.dataDir, "dataDir"), cwd);
  if (toml.historyRetentionDays !== undefined) {
    const n = toml.historyRetentionDays;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 3650) {
      fail("設定 historyRetentionDays は 1..3650 の整数が必要です");
    }
    cfg.historyRetentionDays = n;
  }
  if (toml.allowedUsers !== undefined) cfg.allowedUsers = asStringArray(toml.allowedUsers, "allowedUsers");
  if (toml.allowedHosts !== undefined) cfg.allowedHosts = asStringArray(toml.allowedHosts, "allowedHosts");
  if (toml.rebootCmd !== undefined) cfg.rebootCmd = asString(toml.rebootCmd, "rebootCmd");
  cfg.alerts = parseAlerts(toml.alerts);
  cfg.features = parseFeatures(toml.features);
  cfg.guard = parseGuard(toml.guard, cwd);
  cfg.disk = parseDisk(toml.disk, cwd);
  cfg.guardChecks = parseGuardChecks(toml.guardChecks);
  cfg.updateComponents = parseUpdateComponents(toml.updateComponents, cwd);
  if (toml.updateArtifactsDir !== undefined) {
    cfg.updateArtifactsDir = absPath(asString(toml.updateArtifactsDir, "updateArtifactsDir"), cwd);
  }
  if (toml.pushSubject !== undefined) cfg.pushSubject = asString(toml.pushSubject, "pushSubject");

  // ------------------
  // 環境変数上書き
  // ------------------
  if (env.SABAKAN_PORTAL_NAME) cfg.name = env.SABAKAN_PORTAL_NAME.trim();
  if (env.SABAKAN_PORTAL_PORT) cfg.port = asPort(env.SABAKAN_PORTAL_PORT, "SABAKAN_PORTAL_PORT");
  // ---------------------------
  // 旧 SABAKAN_PORTAL_HOST も可
  // ---------------------------
  const bindEnv = env.SABAKAN_PORTAL_BIND ?? env.SABAKAN_PORTAL_HOST;
  if (bindEnv) cfg.bind = bindEnv.trim();
  if (env.SABAKAN_PORTAL_ROOT) cfg.root = absPath(env.SABAKAN_PORTAL_ROOT, cwd);
  if (env.SABAKAN_PORTAL_SERVICES !== undefined) cfg.services = splitCsv(env.SABAKAN_PORTAL_SERVICES);
  if (env.SABAKAN_PORTAL_PEERS) cfg.peers = parsePeersEnv(env.SABAKAN_PORTAL_PEERS);
  if (env.SABAKAN_PORTAL_REBOOT_CMD) cfg.rebootCmd = env.SABAKAN_PORTAL_REBOOT_CMD;
  if (env.SABAKAN_PORTAL_DEPLOY_TARGETS) cfg.deployTargets = parseDeployTargetsEnv(env.SABAKAN_PORTAL_DEPLOY_TARGETS, cwd);
  if (env.SABAKAN_PORTAL_DEPLOY_DIR) cfg.deployDir = absPath(env.SABAKAN_PORTAL_DEPLOY_DIR, cwd);
  if (env.SABAKAN_PORTAL_DATA_DIR) cfg.dataDir = absPath(env.SABAKAN_PORTAL_DATA_DIR, cwd);
  if (env.SABAKAN_PORTAL_HISTORY_RETENTION_DAYS) {
    const n = Number(env.SABAKAN_PORTAL_HISTORY_RETENTION_DAYS);
    if (!Number.isInteger(n) || n < 1 || n > 3650) fail("SABAKAN_PORTAL_HISTORY_RETENTION_DAYS は 1..3650 の整数が必要です");
    cfg.historyRetentionDays = n;
  }
  if (env.SABAKAN_PORTAL_ALLOWED_USERS !== undefined) cfg.allowedUsers = splitCsv(env.SABAKAN_PORTAL_ALLOWED_USERS);
  if (env.SABAKAN_PORTAL_WEBHOOK_URL) cfg.webhookUrl = env.SABAKAN_PORTAL_WEBHOOK_URL.trim();
  if (env.SABAKAN_PORTAL_GUARD_STATE_DIR) cfg.guard.stateDir = absPath(env.SABAKAN_PORTAL_GUARD_STATE_DIR, cwd);
  if (env.SABAKAN_PORTAL_GUARD_DRY_RUN_STATE_DIR) cfg.guard.dryRunStateDir = absPath(env.SABAKAN_PORTAL_GUARD_DRY_RUN_STATE_DIR, cwd);
  if (env.SABAKAN_PORTAL_GUARD_DRY_RUN !== undefined) cfg.guard.dryRun = parseEnvFlag(env.SABAKAN_PORTAL_GUARD_DRY_RUN, "SABAKAN_PORTAL_GUARD_DRY_RUN");
  if (env.SABAKAN_PORTAL_DISK_PATHS !== undefined) cfg.disk.paths = splitCsv(env.SABAKAN_PORTAL_DISK_PATHS).map((x) => absPath(x, cwd));
  // --------------------------------------------
  // 危険機能の opt-in (環境変数が TOML より優先)
  // --------------------------------------------
  const featureEnv: [keyof FeatureConfig, string][] = [
    ["terminal", "SABAKAN_PORTAL_ENABLE_TERMINAL"],
    ["fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE"],
    ["serviceActions", "SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS"],
    ["reboot", "SABAKAN_PORTAL_ENABLE_REBOOT"],
    ["deployRestore", "SABAKAN_PORTAL_ENABLE_DEPLOY_RESTORE"],
    ["configEdit", "SABAKAN_PORTAL_ENABLE_CONFIG_EDIT"],
    ["bulkActions", "SABAKAN_PORTAL_ENABLE_BULK_ACTIONS"],
    ["selfUpdate", "SABAKAN_PORTAL_ENABLE_SELF_UPDATE"],
    ["push", "SABAKAN_PORTAL_ENABLE_PUSH"],
  ];
  for (const [key, envKey] of featureEnv) {
    if (env[envKey] !== undefined) {
      cfg.envOverrides.push(`features.${key}`);
      cfg.features[key] = parseEnvFlag(env[envKey]!, envKey);
    }
  }
  if (env.SABAKAN_PORTAL_PUSH_SUBJECT) cfg.pushSubject = env.SABAKAN_PORTAL_PUSH_SUBJECT.trim();
  if (env.SABAKAN_PORTAL_UPDATE_ARTIFACTS_DIR) {
    cfg.updateArtifactsDir = absPath(env.SABAKAN_PORTAL_UPDATE_ARTIFACTS_DIR, cwd);
    cfg.envOverrides.push("updateArtifactsDir");
  }
  // -------------------------------------------------
  // 設定 GUI 用: 環境変数が優先している項目を記録する
  // -------------------------------------------------
  if (env.SABAKAN_PORTAL_SERVICES !== undefined) cfg.envOverrides.push("services");
  if (env.SABAKAN_PORTAL_NAME) cfg.envOverrides.push("name");
  if (env.SABAKAN_PORTAL_PORT) cfg.envOverrides.push("port");
  if (bindEnv) cfg.envOverrides.push("bind");
  if (env.SABAKAN_PORTAL_ROOT) cfg.envOverrides.push("root");
  if (env.SABAKAN_PORTAL_PEERS) cfg.envOverrides.push("peers");
  if (env.SABAKAN_PORTAL_DEPLOY_TARGETS) cfg.envOverrides.push("deployTargets");
  if (env.SABAKAN_PORTAL_HISTORY_RETENTION_DAYS) cfg.envOverrides.push("historyRetentionDays");

  if (cfg.disk.paths.length === 0) cfg.disk.paths = [cfg.root];
  // ------------------
  // 最終検証
  // ------------------
  if (!cfg.name) fail("設定 name が空です");
  if (!/^[A-Za-z0-9._:\[\]-]+$/.test(cfg.bind)) fail(`設定 bind が不正です: ${cfg.bind}`);
  const peerNames = new Set<string>();
  for (const p of cfg.peers) {
    if (peerNames.has(p.name)) fail(`peers に重複した名前があります: ${p.name}`);
    peerNames.add(p.name);
    p.port = asPort(p.port ?? 8800, `peers.${p.name}.port`);
  }
  const targetNames = new Set<string>();
  for (const t of cfg.deployTargets) {
    if (targetNames.has(t.name)) fail(`deployTargets に重複した名前があります: ${t.name}`);
    targetNames.add(t.name);
    if (/[/\\]/.test(t.name) || t.name === "." || t.name === "..") fail(`deployTargets の名前が不正です: ${t.name}`);
  }
  if (cfg.webhookUrl) {
    try { new URL(cfg.webhookUrl); } catch { fail("SABAKAN_PORTAL_WEBHOOK_URL が URL として不正です"); }
  }
  if (!/^(mailto:|https:)/.test(cfg.pushSubject)) {
    fail("設定 pushSubject は mailto: または https: で始まる必要があります");
  }
  const compNames = new Set<string>();
  for (const c of cfg.updateComponents) {
    if (compNames.has(c.name)) fail(`updateComponents に重複した名前があります: ${c.name}`);
    compNames.add(c.name);
    if (/[/\\]/.test(c.name)) fail(`updateComponents の名前が不正です: ${c.name}`);
  }
  return cfg;
}

// ------------------------------------------------------------
// SABAKAN_PORTAL_CONFIG → ./portal.toml → 既定値 の順で設定を読む。
// ------------------------------------------------------------
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): PortalConfig {
  env = normalizePortalEnv(env);
  let configPath: string | null = null;
  if (env.SABAKAN_PORTAL_CONFIG) {
    configPath = absPath(env.SABAKAN_PORTAL_CONFIG, cwd);
    if (!existsSync(configPath)) fail(`SABAKAN_PORTAL_CONFIG のファイルがありません: ${configPath}`);
  } else if (existsSync(resolve(cwd, "portal.toml"))) {
    configPath = resolve(cwd, "portal.toml");
  }
  let toml: Record<string, unknown> = {};
  if (configPath) {
    let text: string;
    try {
      text = readFileSync(configPath, "utf-8");
    } catch (e) {
      fail(`設定ファイルを読めません: ${configPath}: ${e instanceof Error ? e.message : e}`);
    }
    try {
      const parsed = Bun.TOML.parse(text!);
      if (!isObj(parsed)) fail(`設定ファイルの形式が不正です: ${configPath}`);
      toml = parsed as Record<string, unknown>;
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      fail(`設定ファイルの TOML 解析に失敗しました: ${configPath}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return buildConfig(toml, env, { cwd, configPath });
}
