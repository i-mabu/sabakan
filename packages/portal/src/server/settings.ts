// ------------------------------------------------------------
// 設定 GUI: portal.toml の安全な読み書き。
// - 編集対象は許可リスト項目のみ (監視サービス / アラート閾値 / guard チェック /
// features / 履歴保持日数)。未知キー・秘密キーは拒否する。
// - 秘密 (Webhook URL 等) は表示も保存もしない。既存ファイルに混入していれば保存時に除去する。
// - 保存は検証 (buildConfig で全体再検証) → バックアップ → 一時ファイル → rename の原子的置換。
// - コメントは保持されない (保存前にバックアップを作る旨を UI に明示する)。
// ------------------------------------------------------------
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync,
  statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SettingsSaveResponse, SettingsView } from "../shared/types";
import { buildConfig, ConfigError, type FeatureConfig, type PortalConfig } from "./config";
import { HttpError } from "./errors";

const SECRET_KEYS = new Set([
  "webhookUrl", "webhook_url", "webhook", "password", "token", "secret", "apiKey", "api_key",
]);
const FEATURE_KEYS: (keyof FeatureConfig)[] = [
  "terminal", "fileWrite", "serviceActions", "reboot",
  "deployRestore", "configEdit", "bulkActions", "selfUpdate", "push",
];

// --------------------------------------------
// TOML シリアライザ (設定ファイルで使う型のみ)
// --------------------------------------------

function tomlValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new HttpError(400, "数値として保存できない値です");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  throw new HttpError(400, `TOML へ保存できない値の型です: ${typeof v}`);
}

const isTable = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTableArray = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.length > 0 && v.every(isTable);
const bareKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

// ------------------------------------------------------------
// TOML オブジェクトを文字列化する (スカラー → テーブル → テーブル配列の順)。
// ------------------------------------------------------------
export function serializeToml(obj: Record<string, unknown>): string {
  const lines: string[] = [
    "# sabakan (sabakan-portal) 設定 (設定 GUI で保存。コメントは保持されません)",
    "# 秘密情報 (Webhook URL 等) はここに書かず環境変数で渡してください。",
    "",
  ];
  const writeTable = (table: Record<string, unknown>, path: string[]) => {
    const scalars = Object.entries(table).filter(([, v]) => !isTable(v) && !isTableArray(v));
    const tables = Object.entries(table).filter(([, v]) => isTable(v));
    const arrays = Object.entries(table).filter(([, v]) => isTableArray(v));
    if (path.length > 0) lines.push(`[${path.map(bareKey).join(".")}]`);
    for (const [k, v] of scalars) {
      if (v === undefined) continue;
      lines.push(`${bareKey(k)} = ${tomlValue(v)}`);
    }
    if (path.length > 0 || scalars.length > 0) lines.push("");
    for (const [k, v] of tables) writeTable(v as Record<string, unknown>, [...path, k]);
    for (const [k, v] of arrays) {
      for (const item of v as Record<string, unknown>[]) {
        lines.push(`[[${[...path, k].map(bareKey).join(".")}]]`);
        for (const [ik, iv] of Object.entries(item)) {
          if (iv === undefined || isTable(iv) || isTableArray(iv)) continue;
          lines.push(`${bareKey(ik)} = ${tomlValue(iv)}`);
        }
        lines.push("");
        // -----------------------------------------------------
        // ネストしたテーブル (現行設定では未使用だが落とさない)
        // -----------------------------------------------------
        for (const [ik, iv] of Object.entries(item)) {
          if (isTable(iv)) writeTable(iv, [...path, k, ik]);
        }
      }
    }
  };
  writeTable(obj, []);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function stripSecrets(obj: Record<string, unknown>): string[] {
  const removed: string[] = [];
  for (const k of Object.keys(obj)) {
    if (SECRET_KEYS.has(k)) { delete obj[k]; removed.push(k); }
    else if (isTable(obj[k])) removed.push(...stripSecrets(obj[k] as Record<string, unknown>));
    else if (isTableArray(obj[k])) {
      for (const item of obj[k] as Record<string, unknown>[]) removed.push(...stripSecrets(item));
    }
  }
  return removed;
}

// ------------------
// 設定 GUI サービス
// ------------------

export interface SettingsPatch {
  services?: string[];
  alerts?: Partial<SettingsView["alerts"]>;
  guardChecks?: Partial<SettingsView["guardChecks"]>;
  features?: Partial<FeatureConfig>;
  historyRetentionDays?: number;
  // ------------------------------------------------------------
  // 危険設定の変更を含む場合に必須 (UI の確認モーダル通過を示す)。
  // ------------------------------------------------------------
  confirm?: boolean;
}

function assertNoUnknown(obj: Record<string, unknown>, allowed: string[], label: string): void {
  for (const k of Object.keys(obj)) {
    if (SECRET_KEYS.has(k)) {
      throw new HttpError(400, `秘密情報 (${k}) は設定 GUI では扱いません (環境変数で渡してください)`);
    }
    if (!allowed.includes(k)) throw new HttpError(400, `${label} の未知の項目です: ${k}`);
  }
}

export class SettingsService {
  constructor(private config: PortalConfig) {}

  view(): SettingsView {
    const c = this.config;
    return {
      configPath: c.configPath,
      editable: c.features.configEdit && c.configPath !== null,
      webhookConfigured: Boolean(c.webhookUrl),
      envOverrides: [...c.envOverrides],
      services: [...c.services],
      alerts: { ...c.alerts },
      guardChecks: { ...c.guardChecks, services: [...c.guardChecks.services] },
      features: { ...c.features },
      historyRetentionDays: c.historyRetentionDays,
    };
  }

  // ------------------------------------------------------------
  // パッチを検証して portal.toml へ原子的に保存する。
  // services / alerts は実行中設定へ即時反映し、features / guardChecks /
  // historyRetentionDays は再起動が必要な項目として返す
  // (features の即時有効化は安全側に倒して行わない)。
  // ------------------------------------------------------------
  save(patch: SettingsPatch & Record<string, unknown>): SettingsSaveResponse {
    const c = this.config;
    if (!c.configPath) {
      throw new HttpError(409, "設定ファイルが無いため保存できません (portal.toml を配置して再起動してください)");
    }
    assertNoUnknown(patch, ["services", "alerts", "guardChecks", "features", "historyRetentionDays", "confirm"], "設定");
    if (patch.alerts) assertNoUnknown(patch.alerts as Record<string, unknown>,
      ["cpuPct", "memPct", "diskPct", "cooldownMin", "checkPeers"], "alerts");
    if (patch.guardChecks) assertNoUnknown(patch.guardChecks as Record<string, unknown>,
      ["enabled", "intervalMin", "services", "restartFailed", "logTruncateMb"], "guardChecks");
    if (patch.features) assertNoUnknown(patch.features as Record<string, unknown>, FEATURE_KEYS, "features");

    // ------------------------------------------------------------
    // 危険設定の変更は確認必須: features の有効化、guard の自動再起動有効化
    // ------------------------------------------------------------
    const dangerous: string[] = [];
    if (patch.features) {
      for (const k of FEATURE_KEYS) {
        if (patch.features[k] === true && !c.features[k]) dangerous.push(`features.${k} の有効化`);
      }
    }
    if (patch.guardChecks?.restartFailed === true && !c.guardChecks.restartFailed) {
      dangerous.push("guardChecks.restartFailed の有効化");
    }
    if (dangerous.length > 0 && patch.confirm !== true) {
      throw new HttpError(400, `危険設定の変更には確認が必要です: ${dangerous.join(", ")}`);
    }

    // ------------------------------------------------------------
    // 既存 TOML を読み、編集対象だけを差し替える (他項目は保持、秘密は除去)
    // ------------------------------------------------------------
    let toml: Record<string, unknown> = {};
    if (existsSync(c.configPath)) {
      try {
        const parsed = Bun.TOML.parse(readFileSync(c.configPath, "utf-8"));
        if (!isTable(parsed)) throw new Error("not a table");
        toml = parsed as Record<string, unknown>;
      } catch (e) {
        throw new HttpError(400, `既存の設定ファイルを読み込めません: ${e instanceof Error ? e.message : e}`);
      }
    }
    const removedSecrets = stripSecrets(toml);

    const changed: string[] = [];
    if (patch.services !== undefined) { toml.services = patch.services; changed.push("services"); }
    if (patch.historyRetentionDays !== undefined) {
      toml.historyRetentionDays = patch.historyRetentionDays;
      changed.push("historyRetentionDays");
    }
    const mergeTable = (key: string, value: Record<string, unknown> | undefined) => {
      if (!value) return;
      const cur = isTable(toml[key]) ? { ...(toml[key] as Record<string, unknown>) } : {};
      Object.assign(cur, value);
      toml[key] = cur;
      changed.push(key);
    };
    mergeTable("alerts", patch.alerts as Record<string, unknown> | undefined);
    mergeTable("guardChecks", patch.guardChecks as Record<string, unknown> | undefined);
    mergeTable("features", patch.features as Record<string, unknown> | undefined);
    if (changed.length === 0 && removedSecrets.length === 0) {
      throw new HttpError(400, "変更項目がありません");
    }

    // ---------------------------------------------
    // 全体を再検証する (不正ならファイルに触れない)
    // ---------------------------------------------
    let validated: PortalConfig;
    try {
      validated = buildConfig(toml, {}, { cwd: dirname(c.configPath), configPath: c.configPath });
    } catch (e) {
      if (e instanceof ConfigError) throw new HttpError(400, `設定の検証に失敗しました: ${e.message}`);
      throw e;
    }
    // ------------------------------------------------------------
    // 型の混入チェック (文字列配列でない services 等は buildConfig が弾く)
    // ------------------------------------------------------------

    // ------------------------------------------------------------
    // バックアップ → 一時ファイル → rename (原子的)。権限は既存ファイルに合わせる
    // ------------------------------------------------------------
    const dir = dirname(c.configPath);
    mkdirSync(dir, { recursive: true });
    let backup: string | null = null;
    let mode = 0o600;
    if (existsSync(c.configPath)) {
      mode = statSync(c.configPath).mode & 0o777;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backup = `${basename(c.configPath)}.bak-${stamp}`;
      copyFileSync(c.configPath, join(dir, backup));
      // ------------------
      // ignore
      // ------------------
      try { chmodSync(join(dir, backup), mode); } catch { }
    }
    const tmp = join(dir, `.${basename(c.configPath)}.tmp-${process.pid}-${Date.now()}`);
    writeFileSync(tmp, serializeToml(toml), { mode });
    // ------------------
    // ignore
    // ------------------
    try { chmodSync(tmp, mode); } catch { }
    renameSync(tmp, c.configPath);

    // ------------------------------------------------------------
    // 即時反映できる項目だけ実行中設定へ反映する (環境変数上書き中は除く)
    // ------------------------------------------------------------
    const appliedLive: string[] = [];
    const restartRequired: string[] = [];
    if (patch.services !== undefined && !c.envOverrides.includes("services")) {
      c.services = [...validated.services];
      appliedLive.push("services");
    } else if (patch.services !== undefined) restartRequired.push("services (環境変数 SABAKAN_PORTAL_SERVICES が優先中)");
    if (patch.alerts !== undefined) {
      Object.assign(c.alerts, validated.alerts);
      appliedLive.push("alerts");
    }
    if (patch.guardChecks !== undefined) restartRequired.push("guardChecks");
    if (patch.features !== undefined) restartRequired.push("features");
    if (patch.historyRetentionDays !== undefined) restartRequired.push("historyRetentionDays");

    const notes: string[] = [];
    if (removedSecrets.length > 0) notes.push(`秘密項目を除去しました: ${removedSecrets.join(", ")}`);
    if (restartRequired.length > 0) notes.push("再起動が必要な項目があります");
    return {
      ok: true, backup, appliedLive, restartRequired,
      note: notes.join(" / ") || "保存しました",
    };
  }
}
