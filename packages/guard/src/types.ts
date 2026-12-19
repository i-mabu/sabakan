// ---------------------------------------------------
// sabakan-guard v2: 型定義 (設定・チェック結果・状態)
// ---------------------------------------------------

export type CheckType =
  // --------------------------------
  // pm2 / systemd プロセスの稼働確認
  // --------------------------------
  | "process"
  // ---------------------------------
  // 確立済み接続の有無 (接続喪失検知)
  // ---------------------------------
  | "connection"
  // --------------------------------
  // ディスク / メモリ / スワップ閾値
  // --------------------------------
  | "resource"
  // ------------------
  // ログファイル肥大
  // ------------------
  | "log-file"
  // -------------------
  // HTTP ヘルスチェック
  // -------------------
  | "http"
  // ---------------------------------------
  // TLS 証明書の期限 (接続先またはファイル)
  // ---------------------------------------
  | "certificate"
  // ------------------
  // inode 使用率
  // ------------------
  | "inode"
  // ----------------------------------
  // 待ち受けポートの有無・想定外ポート
  // ----------------------------------
  | "listening-port"
  // --------------------------------
  // systemd タイマーの状態・最終結果
  // --------------------------------
  | "systemd-timer"
  // ------------------------
  // 任意コマンドの終了コード
  // ------------------------
  | "command";

export type Manager = "pm2" | "systemd";

export interface ActionConfig {
  kind: "restart" | "truncate" | "command";
  manager?: Manager;
  target?: string;
  command?: string[];
  // -----------------------------------------------------
  // truncate 時に末尾に残すバイト数 (既定 0 = 全切り捨て)
  // -----------------------------------------------------
  keepBytes?: number;
}

export interface PublicNoticeConfig {
  // -------------------------------------------------
  // 利用者向けに表示する機能名 (設定側で自由に決める)
  // -------------------------------------------------
  feature: string;
  // -------------------------------------------------------
  // 障害がこの秒数継続したらお知らせを出す (既定は全体設定)
  // -------------------------------------------------------
  afterSec?: number;
}

export interface CheckConfig {
  id: string;
  type: CheckType;
  // ------------------
  // 表示名 (既定は id)
  // ------------------
  label: string;
  enabled: boolean;
  // ------------------------------------------
  // 連続失敗がこの回数に達したら異常として扱う
  // ------------------------------------------
  failureThreshold: number;
  action?: ActionConfig;
  publicNotice?: PublicNoticeConfig;
  // --------------------
  // process / connection
  // --------------------
  manager?: Manager;
  target?: string;
  // ------------------
  // connection
  // ------------------
  port?: number;
  graceSec?: number;
  // ------------------
  // resource
  // ------------------
  metric?: "disk" | "memory" | "swap";
  path?: string;
  thresholdPct?: number;
  // ------------------
  // log-file
  // ------------------
  maxBytes?: number;
  // ------------------
  // http
  // ------------------
  url?: string;
  expectStatus?: number;
  expectBodyIncludes?: string;
  timeoutSec?: number;
  // ------------------
  // command
  // ------------------
  command?: string[];
  expectExit?: number;
  // ------------------------------------------------------------
  // certificate (host への TLS 接続か、path の証明書ファイルのどちらか一方)
  // ------------------------------------------------------------
  host?: string;
  serverName?: string;
  // ------------------------------------
  // 残日数がこれ未満で failing (既定 14)
  // ------------------------------------
  warnDays?: number;
  // ------------------
  // listening-port
  // ------------------
  // -----------------------------------
  // LISTEN していることを期待するポート
  // -----------------------------------
  ports?: number[];
  // ------------------------------------------------------------
  // 想定外検知時に許容する追加ポート (ports と合わせた以外を想定外とする)
  // ------------------------------------------------------------
  allowedPorts?: number[];
  // ------------------------------------------------------------
  // 想定外ポートの検知を行うか (既定 false = 期待ポートの有無のみ)
  // ------------------------------------------------------------
  detectUnexpected?: boolean;
  protocol?: "tcp" | "udp" | "both";
  // ------------------------------------------
  // systemd-timer (units 未指定なら全タイマー)
  // ------------------------------------------
  units?: string[];
  // ------------------------------------------------------------
  // active でないタイマーを failing とするか (既定: units 指定時は true、全件時は false)
  // ------------------------------------------------------------
  expectActive?: boolean;
  // ------------------------------------------------------------
  // 起動先サービスの最終結果 (Result) の失敗を failing とするか (既定 true)
  // ------------------------------------------------------------
  checkLastResult?: boolean;
  // ------------------------------------------------------------
  // 次回実行予定がこの秒数以上過去なら failing (0 / 未指定 = 判定しない)
  // ------------------------------------------------------------
  overdueGraceSec?: number;
}

export interface NotifyTemplates {
  title: string;
  recoveredTitle: string;
  unknownTitle: string;
  username: string;
  boardTitle: string;
  publicOutage: string;
  publicRecovered: string;
}

export interface GuardConfig {
  name: string;
  stateDir: string;
  logFile: string;
  dryRun: boolean;
  // ------------------------------------------------------------
  // dry-run 専用の状態出力先 (任意)。設定すると dry-run の結果を
  // 本番 stateDir とは別の場所へ state.json / events.jsonl / guard.log として書き、
  // ポータル等が dry-run の判定を読める。stateDir と同じ場合は書き込まない。
  // ------------------------------------------------------------
  dryRunStateDir?: string;
  runTimeoutSec: number;
  lockFile: string;
  exclude: string[];
  actions: {
    enabled: boolean;
    restartCooldownSec: number;
    backoffBaseSec: number;
    backoffMaxSec: number;
    // ---------------------------
    // 0 = 無制限 (バックオフのみ)
    // ---------------------------
    maxAttempts: number;
  };
  notify: {
    enabled: boolean;
    type: "discord" | "generic";
    webhookUrl?: string;
    webhookUrlFile?: string;
    cooldownSec: number;
    board: boolean;
    boardMinIntervalSec: number;
    templates: NotifyTemplates;
  };
  publicNotice: {
    enabled: boolean;
    webhookUrl?: string;
    webhookUrlFile?: string;
    afterSec: number;
  };
  log: { maxBytes: number; keep: number };
  checks: CheckConfig[];
  warnings: string[];
}

export type CheckStatus = "ok" | "failing" | "unknown" | "skipped";

export interface CheckResult {
  checkId: string;
  status: CheckStatus;
  detail: string;
  // -------------------------------
  // 観測値の表示用文字列 (ボード等)
  // -------------------------------
  summary: string;
  // ------------------------------------------------------------
  // 構造化された観測値 (証明書の残日数、タイマー一覧等)。
  // state.json の checks スナップショットと events.jsonl にそのまま載るため、
  // 秘密情報は含めないこと。ポータル等の読み手は未知のキーを無視する前提。
  // ------------------------------------------------------------
  data?: Record<string, unknown>;
}

export interface IncidentState {
  status: "ok" | "failing" | "unknown";
  consecutiveFailures: number;
  firstFailureAt?: number;
  lastNotifiedAt?: number;
  notified: boolean;
  unknownNotified: boolean;
  lastActionAt?: number;
  actionAttempts: number;
  nextActionAt?: number;
  publicActive: boolean;
  publicSince?: number;
  lastDetail?: string;
  // ------------------------------------------------------------
  // 以下はポータル等の読み手向けの後方互換な追加情報 (旧 state.json には無い)
  // ------------------------------------------------------------
  // ---------------------------
  // 最終チェック時刻 (epoch ms)
  // ---------------------------
  lastCheckedAt?: number;
  // ------------------------------------------------------------
  // 最終チェックの生ステータス (skipped を含む。status は状態機械側の値)
  // ------------------------------------------------------------
  lastStatus?: CheckStatus;
  lastSummary?: string;
  lastData?: Record<string, unknown>;
  // -----------------------------------------------------------
  // 最終対処の内容 (dry-run の「実行するはずだった」対処も含む)
  // -----------------------------------------------------------
  lastActionDetail?: string;
  lastActionKind?: ActionConfig["kind"];
  // ---------------------------------------------
  // 最終対処が成功したか (dry-run の場合は未設定)
  // ---------------------------------------------
  lastActionOk?: boolean;
  // -------------------------------------
  // 最終対処が dry-run の想定実行だったか
  // -------------------------------------
  lastActionDryRun?: boolean;
}

// ------------------------------------------------------------
// state.json に載るチェックごとの最終観測スナップショット (ポータル表示用)
// ------------------------------------------------------------
export interface CheckSnapshot {
  id: string;
  type: CheckType;
  label: string;
  status: CheckStatus;
  detail: string;
  summary: string;
  // -------------------
  // 観測時刻 (epoch ms)
  // -------------------
  checkedAt: number;
  data?: Record<string, unknown>;
}

export interface RunSummaryState {
  // -------------------
  // 実行時刻 (epoch ms)
  // -------------------
  at: number;
  dryRun: boolean;
  total: number;
  ok: number;
  failing: number;
  unknown: number;
  skipped: number;
  queuedDeliveries: number;
}

export interface QueuedDelivery {
  id: string;
  kind: "admin" | "public" | "board";
  url: string;
  method: "POST" | "PATCH";
  body: string;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
}

export interface GuardState {
  version: 1;
  incidents: Record<string, IncidentState>;
  boardMessageId?: string;
  boardUpdatedAt?: number;
  // ------------------------------------------------------------
  // 未送信通知キュー。Webhook URL (秘密情報) を含むため、
  // state.json をそのまま外部へ公開してはならない。
  // dry-run 専用出力では queue は空にして件数だけ lastRunSummary に残す。
  // ------------------------------------------------------------
  queue: QueuedDelivery[];
  lastRunAt?: number;
  // ------------------------------------------------------------
  // 以下はポータル等の読み手向けの後方互換な追加情報 (旧 state.json には無い)
  // ------------------------------------------------------------
  host?: string;
  // ------------------------------------------------------------
  // この状態を書いた実行が dry-run だったか (本番 state.json では false)
  // ------------------------------------------------------------
  dryRun?: boolean;
  actionsEnabled?: boolean;
  checks?: Record<string, CheckSnapshot>;
  lastRunSummary?: RunSummaryState;
}

export interface GuardEvent {
  at: string;
  host: string;
  checkId?: string;
  kind:
    | "run"
    | "incident"
    | "recovered"
    | "unknown"
    | "action"
    | "action-skipped"
    | "notify"
    | "public-notice"
    | "error";
  message: string;
  dryRun: boolean;
  // ------------------------------------------------------------
  // 構造化された補足 (観測値・対処結果・実行サマリ等。秘密情報は含めない)
  // ------------------------------------------------------------
  data?: Record<string, unknown>;
}

export function emptyIncident(): IncidentState {
  return {
    status: "ok",
    consecutiveFailures: 0,
    notified: false,
    unknownNotified: false,
    actionAttempts: 0,
    publicActive: false,
  };
}

export function emptyState(): GuardState {
  return { version: 1, incidents: {}, queue: [] };
}
