// ------------------------------------------------------------
// sabakan-portal 共有型定義（バックエンド / フロントエンド共通）
// ------------------------------------------------------------

// ------------------------------------------------------------
// 自分自身の systemd ユニット名。新名に加え、並行稼働・移行期間中の
// 旧ユニット名も「自分」として扱い、誤って停止できないようにする。
// ------------------------------------------------------------
export const SELF_UNIT_NAMES = [
  "sabakan-portal",
  "sabakan-portal-parallel",
  "server-portal",
  "server-portal-v2",
] as const;

export function isSelfUnitName(name: string): boolean {
  const base = name.replace(/\.service$/, "");
  return (SELF_UNIT_NAMES as readonly string[]).includes(base);
}
// ------------------------------------------------------------
// API は /api/v2 配下。エラーは常に { error: string } + HTTP ステータス。
// ------------------------------------------------------------

export interface ApiError { error: string }

export interface LinkItem { name: string; url: string; info: string; desc: string }
export interface PeerConfig { name: string; host: string; port?: number }

export interface Meta {
  version: string;
  hostname: string;
  // ------------------------
  // 設定上の台名 (host-a 等)
  // ------------------------
  hostName: string;
  // ------------------
  // epoch ms
  // ------------------
  serverTime: number;
  user: { login: string; name: string; source: "tailscale-serve" } | null;
  features: {
    deploy: boolean; webhook: boolean; tailscale: boolean;
    // -----------------------------------------
    // 危険機能の opt-in 状態 (既定は全て false)
    // -----------------------------------------
    terminal: boolean; fileWrite: boolean; serviceActions: boolean; reboot: boolean;
    // -------------------------------------
    // 自己監視 (guard) 状態連携が設定済みか
    // -------------------------------------
    guard: boolean;
    deployRestore: boolean; configEdit: boolean; bulkActions: boolean;
    selfUpdate: boolean; push: boolean;
  };
  links: LinkItem[];
  peers: PeerConfig[];
}

export interface Usage { total: number; used: number; free: number; pct: number | null }
export interface ProcessInfo { pid: number; name: string; cpu: number; mem: number; rss: number }

export interface SystemStatus {
  version: string;
  hostname: string;
  hostName: string;
  // ------------------
  // epoch ms
  // ------------------
  time: number;
  cpuPct: number | null;
  cpuCores: number;
  load: [number, number, number];
  uptimeSec: number;
  mem: Usage & { available: number };
  swap: Usage;
  disk: Usage & { path: string };
  net: { rxTotal: number; txTotal: number; rxRate: number | null; txRate: number | null };
  processes: ProcessInfo[];
}

export interface ServiceInfo {
  name: string;
  kind: "systemd" | "pm2";
  // -----------------------------------------------------------
  // active / inactive / failed / online / stopped / unknown ...
  // -----------------------------------------------------------
  state: string;
  sub: string;
  restarts: number | null;
  memoryBytes?: number | null;
  uptimeSec?: number | null;
}
export interface ServicesResponse { services: ServiceInfo[]; available: { systemd: boolean; pm2: boolean } }

export interface UpdatesResponse {
  updates: { name: string; new: string; old: string }[];
  count: number;
  rebootRequired: boolean;
  rebootPkgs: string[];
  checkedAt: number;
  // ------------------------
  // apt が無い環境では false
  // ------------------------
  available: boolean;
}

export interface Summary {
  name: string;
  hostname: string | null;
  version: string | null;
  ok: boolean;
  me: boolean;
  url: string;
  cpuPct: number | null;
  memPct: number | null;
  diskPct: number | null;
  load1: number | null;
  uptimeSec: number | null;
  services: { total: number; failed: number } | null;
  activeAlerts: number | null;
  // ----------------------------------
  // 未設定/旧版ピアでは null/undefined
  // ----------------------------------
  guard?: GuardSummary | null;
  error?: string;
}
export interface PeersResponse { peers: Summary[]; checkedAt: number }

export interface HistoryPoint {
  // ------------------
  // epoch ms (分粒度)
  // ------------------
  ts: number;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  rxRate: number | null;
  txRate: number | null;
  load1: number | null;
}
export interface HistoryResponse { range: string; points: HistoryPoint[] }

export interface AlertRecord {
  id: number;
  ts: number;
  rule: string;
  level: "warn" | "crit" | "recovery";
  message: string;
  value: number | null;
  notified: boolean;
}
export interface AlertsResponse { active: { rule: string; since: number; message: string }[]; recent: AlertRecord[] }

export interface TailscalePeer {
  name: string;
  dnsName: string;
  ips: string[];
  online: boolean;
  os: string;
  relay: string;
  direct: boolean;
  lastSeen: string | null;
  keyExpiry: string | null;
}
export interface TailscaleResponse {
  available: boolean;
  self: TailscalePeer | null;
  peers: TailscalePeer[];
  error?: string;
}

export interface AuditEntry {
  id: number;
  ts: number;
  // ----------------------------
  // Tailscale login or remote IP
  // ----------------------------
  actor: string;
  action: string;
  detail: string;
  ok: boolean;
}
export interface AuditResponse { entries: AuditEntry[] }

export interface LogSource { id: string; name: string; kind: "pm2" | "journal" | "file" | "guard" }
export interface LogTailResponse { source: string; lines: string[] }

export interface FileEntry { name: string; dir: boolean; symlink: boolean; size: number; mtime: number; mode: string }
export interface FilesResponse { path: string; entries: FileEntry[] }
export interface ReadResponse { path: string; content: string }

export interface DeployTargetInfo {
  name: string;
  dir: string;
  exists: boolean;
  hasEnv: boolean;
  hasStart: boolean;
  pm2: { status: string; restarts: number | null } | null;
  protect: string[];
  lastDeploy: { ts: number; file: string | null; copied: number; skipped: number; backup: string | null } | null;
  staged: { file: string; ts: number } | null;
}
export interface DeployTargetsResponse { enabled: boolean; targets: DeployTargetInfo[] }
export interface DeployInspectResponse {
  ok: true; file: string; root: string; total: number;
  files: { path: string; size: number; protected: boolean }[];
  diff?: DeployDiffResponse;
}
export interface DeployApplyResponse {
  ok: true; backup: string | null; copied: string[]; skipped: string[];
  pm2: { status: string; restarts: number | null } | null; note: string;
  health?: HealthCheckResult;
  rolledBack?: boolean;
}
export interface DeployBackupsResponse { backups: { name: string; size: number; mtime: number }[] }

// ------------------------------------------------------------
// SSE (/api/v2/events): event 名 = "status" | "services" | "peers" | "alert" | "hello"
// data は JSON。hello は { version, hostName, serverTime }
// ------------------------------------------------------------
export type SseEventName = "hello" | "status" | "services" | "peers" | "alert";

// ------------------------------------------------------------
// 自己監視 (guard) 連携: 状態ファイル (state.json / events.jsonl) の読み取り専用表示
// ------------------------------------------------------------
export type GuardStateKind =
  // ------------------
  // 未設定 (UI 非表示)
  // ------------------
  | "disabled"
  | "ok" | "failing" | "unknown"
  // ---------------------------------------------------------
  // 設定済みだが状態ファイル不在 (dry-run 中・未実行の可能性)
  // ---------------------------------------------------------
  | "missing"
  // -------------------------
  // 破損・読取不可 (劣化表示)
  // -------------------------
  | "corrupt"
  // ------------------
  // 最終実行が古い
  // ------------------
  | "stale";
export interface GuardCheckInfo {
  id: string;
  status: "ok" | "failing" | "unknown";
  consecutiveFailures: number;
  firstFailureAt: number | null;
  lastActionAt: number | null;
  actionAttempts: number;
  nextActionAt: number | null;
  publicActive: boolean;
  lastDetail: string | null;
}
export interface GuardEventInfo {
  // ------------------
  // epoch ms
  // ------------------
  at: number;
  // ------------------------------------------------------------
  // run / incident / recovered / unknown / action / action-skipped / notify / public-notice / error
  // ------------------------------------------------------------
  kind: string;
  checkId: string | null;
  message: string;
  dryRun: boolean;
}
export interface GuardStatus {
  configured: boolean;
  state: GuardStateKind;
  // --------------------------------------------------
  // 設定で宣言、または dry-run 出力先/イベントから判定
  // --------------------------------------------------
  dryRun: boolean;
  // ----------------------------------------------
  // missing / corrupt / stale 等の劣化表示が必要か
  // ----------------------------------------------
  degraded: boolean;
  lastRunAt: number | null;
  checkedAt: number;
  counts: { total: number; ok: number; failing: number; unknown: number };
  checks: GuardCheckInfo[];
  recentEvents: GuardEventInfo[];
  lastAction: { at: number; checkId: string | null; message: string | null } | null;
  error?: string;
}
export interface GuardSummary {
  state: GuardStateKind;
  dryRun: boolean;
  total: number;
  failing: number;
  unknown: number;
  lastRunAt: number | null;
  lastActionAt: number | null;
}
export interface GuardAllResponse {
  hosts: { name: string; me: boolean; ok: boolean; guard: GuardStatus | null; error?: string }[];
  checkedAt: number;
}

// ------------------
// 障害タイムライン
// ------------------
export type TimelineKind = "metric" | "guard" | "deploy" | "audit" | "alert";
export interface TimelineItem {
  id: string;
  ts: number;
  // --------------------
  // しきい値超過区間など
  // --------------------
  endTs: number | null;
  kind: TimelineKind;
  level: "info" | "warn" | "crit" | "recovery";
  title: string;
  detail: string;
  value: number | null;
}
export interface TimelineResponse {
  from: number;
  to: number;
  items: TimelineItem[];
  truncated: boolean;
  // ---------------------------
  // 部分失敗 (guard 読取不可等)
  // ---------------------------
  errors: string[];
}

// ------------------
// 横断ログ検索
// ------------------
export interface LogHit { source: string; sourceName: string; kind: string; line: string }
export interface LogSearchHostResult {
  name: string; me: boolean; ok: boolean;
  hits: LogHit[]; truncated: boolean; scannedSources: number;
  // --------------------
  // ソース単位の部分失敗
  // --------------------
  errors: string[];
  // -------------------------------
  // 台単位の失敗 (到達不可・旧版等)
  // -------------------------------
  error?: string;
}
export interface LogSearchResponse {
  query: string; regex: boolean; limit: number;
  hosts: LogSearchHostResult[]; totalHits: number; truncated: boolean;
  checkedAt: number;
}

// ------------------
// ディスク内訳
// ------------------
export interface MountInfo {
  mountPoint: string; fsType: string; device: string;
  total: number; used: number; free: number; pct: number | null;
  inodesTotal: number; inodesUsed: number; inodesFree: number; inodePct: number | null;
}
export interface DiskScanResult {
  path: string; scannedAt: number; durationMs: number;
  totalBytes: number; fileCount: number; dirCount: number;
  // ---------------------------------
  // タイムアウト/件数上限で打ち切った
  // ---------------------------------
  truncated: boolean;
  topDirs: { path: string; bytes: number }[];
  errors: string[];
}
export interface DiskResponse {
  mounts: MountInfo[];
  // -------------------------
  // 走査を許可するパス (設定)
  // -------------------------
  scanPaths: string[];
  cacheTtlSec: number;
  // ------------------------------------------------------
  // キャッシュ済み走査結果 (無ければ null、手動実行で取得)
  // ------------------------------------------------------
  scan: DiskScanResult | null;
  scanCached: boolean;
}

// ----------------------------------------------
// 便利機能: デプロイ差分 / 復元 / ヘルスチェック
// ----------------------------------------------
export interface HealthCheckResult {
  configured: boolean;
  ok: boolean;
  detail: string;
  attempts: number;
  durationMs: number;
}
export interface DeployDiffEntry {
  path: string;
  size: number;
  currentSize: number | null;
}
export interface DeployDiffResponse {
  target: string;
  file: string;
  added: DeployDiffEntry[];
  modified: DeployDiffEntry[];
  unchanged: DeployDiffEntry[];
  // -----------------------------------------------
  // 保護対象のため上書きしない (ZIP 内にあるもの)。
  // -----------------------------------------------
  protectedSkipped: DeployDiffEntry[];
  // ------------------------------------------------------------
  // 反映は上書きのみで削除は行わないため常に空。削除されず残るものは retained。
  // ------------------------------------------------------------
  deleted: DeployDiffEntry[];
  // ------------------------------------------------------------
  // 配置先にだけあり ZIP に無いファイル (削除されず残る。保護対象は protected=true)。
  // ------------------------------------------------------------
  retained: { path: string; size: number; protected: boolean }[];
  retainedTruncated: boolean;
}
export interface DeployRestoreResponse {
  ok: true;
  target: string;
  restoredFrom: string;
  // ---------------------------------------------------------
  // 復元直前の状態の安全バックアップ (復元自体を取り消せる)。
  // ---------------------------------------------------------
  safetyBackup: string | null;
  restored: string[];
  removed: string[];
  protectedKept: string[];
  pm2: { status: string; restarts: number | null } | null;
  health: HealthCheckResult;
  rolledBack: boolean;
  note: string;
}

// ------------------
// 便利機能: 設定 GUI
// ------------------
export interface SettingsView {
  configPath: string | null;
  // ----------------------------------------
  // features.configEdit かつ configPath あり
  // ----------------------------------------
  editable: boolean;
  // ----------------------
  // 秘密そのものは返さない
  // ----------------------
  webhookConfigured: boolean;
  envOverrides: string[];
  services: string[];
  alerts: { cpuPct: number; memPct: number; diskPct: number; cooldownMin: number; checkPeers: boolean };
  guardChecks: {
    enabled: boolean; intervalMin: number; services: string[];
    restartFailed: boolean; logTruncateMb: number;
  };
  features: {
    terminal: boolean; fileWrite: boolean; serviceActions: boolean; reboot: boolean;
    deployRestore: boolean; configEdit: boolean; bulkActions: boolean;
    selfUpdate: boolean; push: boolean;
  };
  historyRetentionDays: number;
}
export interface SettingsSaveResponse {
  ok: true;
  // ---------------------------------------
  // 書き換え前の portal.toml バックアップ名
  // ---------------------------------------
  backup: string | null;
  // -----------------------------------------
  // 即時反映された項目 / 再起動が必要な項目。
  // -----------------------------------------
  appliedLive: string[];
  restartRequired: string[];
  note: string;
}

// ----------------------
// 便利機能: 全台一括操作
// ----------------------
export type BulkOperation =
  | { type: "updates" }
  | { type: "service"; kind: "systemd" | "pm2"; name: string; action: "start" | "stop" | "restart" };
export interface BulkHostResult {
  host: string;
  me: boolean;
  ok: boolean;
  durationMs: number;
  // -----------------------------------------------------------
  // updates: 件数等 / service: note 等。台ごとの生結果 (要約)。
  // -----------------------------------------------------------
  summary: string;
  data?: unknown;
  error?: string;
}
export interface BulkResponse {
  operation: BulkOperation;
  results: BulkHostResult[];
  okCount: number;
  failCount: number;
  checkedAt: number;
}

// --------------------------
// 便利機能: 自己アップデート
// --------------------------
export interface UpdateComponentInfo {
  name: string;
  version: string | null;
  url: string;
  sha256: string;
  installPath: string;
  installed: boolean;
  // -----------------------------------------
  // ロールバック用旧バイナリ (.prev) があるか
  // -----------------------------------------
  hasPrev: boolean;
  hasRestartCmd: boolean;
  hasHealthCheck: boolean;
}
export interface SelfUpdateStatusResponse {
  enabled: boolean;
  components: UpdateComponentInfo[];
}
export interface SelfUpdateApplyResponse {
  ok: boolean;
  component: string;
  host: string;
  sha256: string;
  prevKept: boolean;
  health: HealthCheckResult;
  rolledBack: boolean;
  // ------------------------------------------------------------
  // 自分自身の再起動を伴い、結果確認が後続処理に委ねられた場合 true。
  // ------------------------------------------------------------
  deferred: boolean;
  note: string;
  error?: string;
}
export interface SelfUpdateDistributeResponse {
  component: string;
  results: (SelfUpdateApplyResponse & { me: boolean })[];
  okCount: number;
  failCount: number;
}

// ------------------------
// 便利機能: PWA / Web Push
// ------------------------
export interface PushStatusResponse {
  // ------------------
  // features.push
  // ------------------
  enabled: boolean;
  // ---------------------------------------
  // VAPID 公開鍵 (base64url)。無効時は null
  // ---------------------------------------
  publicKey: string | null;
  subscriptions: number;
  subject: string;
}
export interface PushSubscribeResponse { ok: true; subscriptions: number }
