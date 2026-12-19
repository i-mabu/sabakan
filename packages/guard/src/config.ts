// ------------------------------------------------------------
// 設定の読み込みと検証。
// 優先順位: 環境変数 > guard.toml > 既定値。
// 秘密情報 (Webhook URL) は TOML に書かれていても無視し、
// 環境変数または権限付きファイルからのみ受け取る。
// 環境変数は SABAKAN_GUARD_* が正。旧 GUARD_* も後方互換として読む (新名優先)。
// ------------------------------------------------------------
import { existsSync, readFileSync, statSync} from "node:fs";
import { hostname} from "node:os";
import { dirname, isAbsolute, join, resolve} from "node:path";
import type { CheckConfig, CheckType, GuardConfig} from "./types.ts";

export class ConfigError extends Error {}

// ------------------------------------------------------------
// 旧環境変数名 (GUARD_*) を新名 (SABAKAN_GUARD_*) へ寄せる。新名優先。
// ------------------------------------------------------------
export function normalizeGuardEnv(
env: Record<string, string | undefined>,
): Record<string, string | undefined> {
const out = {...env};
for (const [k, v] of Object.entries(env)) {
if (k.startsWith("GUARD_") && v!== undefined) {
const nk = `SABAKAN_${k}`;
if (out[nk] === undefined) out[nk] = v;
}
}
return out;
}


type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
return typeof v === "object" && v!== null &&!Array.isArray(v);
}
function asObj(v: unknown, path: string): Obj {
if (v === undefined) return {};
if (!isObj(v)) throw new ConfigError(`${path} はテーブルである必要があります`);
return v;
}
function asString(v: unknown, path: string): string {
if (typeof v!== "string" || v.length === 0)
throw new ConfigError(`${path} は空でない文字列である必要があります`);
return v;
}
function asBool(v: unknown, path: string): boolean {
if (typeof v!== "boolean") throw new ConfigError(`${path} は true/false である必要があります`);
return v;
}
function asNum(v: unknown, path: string, min = 0): number {
if (typeof v!== "number" ||!Number.isFinite(v) || v < min)
throw new ConfigError(`${path} は ${min} 以上の数値である必要があります`);
return v;
}
function asStringArray(v: unknown, path: string): string[] {
if (!Array.isArray(v) || v.some((x) => typeof x!== "string"))
throw new ConfigError(`${path} は文字列の配列である必要があります`);
return v as string[];
}
function abs(p: string, base: string): string {
return isAbsolute(p)? p: resolve(base, p);
}
function envBool(v: string | undefined, name: string): boolean | undefined {
if (v === undefined) return undefined;
if (["1", "true", "yes"].includes(v.toLowerCase())) return true;
if (["0", "false", "no"].includes(v.toLowerCase())) return false;
throw new ConfigError(`環境変数 ${name} は 1/0 または true/false で指定してください`);
}

function asPortArray(v: unknown, path: string): number[] {
if (!Array.isArray(v) || v.some((x) => typeof x!== "number" ||!Number.isInteger(x) || x < 1 || x > 65535))
throw new ConfigError(`${path} は 1〜65535 の整数の配列である必要があります`);
return [...new Set(v as number[])];
}

const CHECK_TYPES: CheckType[] = [
"process", "connection", "resource", "log-file", "http",
"certificate", "inode", "listening-port", "systemd-timer", "command",
];

function parseCheck(raw: unknown, i: number): CheckConfig {
const path = `checks[${i}]`;
if (!isObj(raw)) throw new ConfigError(`${path} はテーブルである必要があります`);
const type = asString(raw.type, `${path}.type`) as CheckType;
if (!CHECK_TYPES.includes(type))
throw new ConfigError(`${path}.type は ${CHECK_TYPES.join(" / ")} のいずれかです`);
const id = raw.id!== undefined? asString(raw.id, `${path}.id`): `${type}-${i + 1}`;
if (!/^[A-Za-z0-9._-]+$/.test(id))
throw new ConfigError(`${path}.id は英数字と._- のみ使えます: ${id}`);
const c: CheckConfig = {
id,
type,
label: raw.label!== undefined? asString(raw.label, `${path}.label`): id,
enabled: raw.enabled!== undefined? asBool(raw.enabled, `${path}.enabled`): true,
failureThreshold:
raw.failureThreshold!== undefined
? Math.max(1, Math.floor(asNum(raw.failureThreshold, `${path}.failureThreshold`, 1)))
: type === "connection"
? 2
: 1,
};
if (raw.manager!== undefined) {
const m = asString(raw.manager, `${path}.manager`);
if (m!== "pm2" && m!== "systemd")
throw new ConfigError(`${path}.manager は pm2 / systemd のいずれかです`);
c.manager = m;
}
if (raw.target!== undefined) c.target = asString(raw.target, `${path}.target`);
if (raw.port!== undefined) {
c.port = asNum(raw.port, `${path}.port`, 1);
if (!Number.isInteger(c.port) || c.port > 65535)
throw new ConfigError(`${path}.port は 1〜65535 の整数である必要があります`);
}
if (raw.graceSec!== undefined) c.graceSec = asNum(raw.graceSec, `${path}.graceSec`);
if (raw.metric!== undefined) {
const m = asString(raw.metric, `${path}.metric`);
if (m!== "disk" && m!== "memory" && m!== "swap")
throw new ConfigError(`${path}.metric は disk / memory / swap のいずれかです`);
c.metric = m;
}
if (raw.path!== undefined) c.path = asString(raw.path, `${path}.path`);
if (raw.thresholdPct!== undefined) {
c.thresholdPct = asNum(raw.thresholdPct, `${path}.thresholdPct`);
if (c.thresholdPct > 100) throw new ConfigError(`${path}.thresholdPct は 100 以下です`);
}
if (raw.maxBytes!== undefined) c.maxBytes = asNum(raw.maxBytes, `${path}.maxBytes`, 1);
if (raw.url!== undefined) {
c.url = asString(raw.url, `${path}.url`);
try {
new URL(c.url);
} catch {
throw new ConfigError(`${path}.url が URL として不正です`);
}
}
if (raw.expectStatus!== undefined) c.expectStatus = asNum(raw.expectStatus, `${path}.expectStatus`, 100);
if (raw.expectBodyIncludes!== undefined)
c.expectBodyIncludes = asString(raw.expectBodyIncludes, `${path}.expectBodyIncludes`);
if (raw.timeoutSec!== undefined) c.timeoutSec = asNum(raw.timeoutSec, `${path}.timeoutSec`, 1);
if (raw.command!== undefined) c.command = asStringArray(raw.command, `${path}.command`);
if (raw.expectExit!== undefined) c.expectExit = asNum(raw.expectExit, `${path}.expectExit`);
if (raw.host!== undefined) c.host = asString(raw.host, `${path}.host`);
if (raw.serverName!== undefined) c.serverName = asString(raw.serverName, `${path}.serverName`);
if (raw.warnDays!== undefined) c.warnDays = asNum(raw.warnDays, `${path}.warnDays`);
if (raw.ports!== undefined) c.ports = asPortArray(raw.ports, `${path}.ports`);
if (raw.allowedPorts!== undefined) c.allowedPorts = asPortArray(raw.allowedPorts, `${path}.allowedPorts`);
if (raw.detectUnexpected!== undefined) c.detectUnexpected = asBool(raw.detectUnexpected, `${path}.detectUnexpected`);
if (raw.protocol!== undefined) {
const pr = asString(raw.protocol, `${path}.protocol`);
if (pr!== "tcp" && pr!== "udp" && pr!== "both")
throw new ConfigError(`${path}.protocol は tcp / udp / both のいずれかです`);
c.protocol = pr;
}
if (raw.units!== undefined) c.units = asStringArray(raw.units, `${path}.units`);
if (raw.expectActive!== undefined) c.expectActive = asBool(raw.expectActive, `${path}.expectActive`);
if (raw.checkLastResult!== undefined) c.checkLastResult = asBool(raw.checkLastResult, `${path}.checkLastResult`);
if (raw.overdueGraceSec!== undefined) c.overdueGraceSec = asNum(raw.overdueGraceSec, `${path}.overdueGraceSec`);

// ------------------
// 種別ごとの必須項目
// ------------------
const need = (cond: boolean, msg: string) => {
if (!cond) throw new ConfigError(`${path} (${id}): ${msg}`);
};
if (type === "process") {
c.manager??= "pm2";
need(!!c.target, "target (プロセス名 / unit名) が必要です");
}
if (type === "connection") {
c.manager??= "pm2";
need(!!c.target, "target (プロセス名) が必要です");
c.port??= 443;
c.graceSec??= 180;
}
if (type === "resource") {
need(!!c.metric, "metric が必要です");
c.thresholdPct??= c.metric === "disk"? 85: c.metric === "memory"? 10: 50;
if (c.metric === "disk") c.path??= "/";
}
if (type === "log-file") {
need(!!c.path, "path が必要です");
c.maxBytes??= 200 * 1024 * 1024;
}
if (type === "http") need(!!c.url, "url が必要です");
if (type === "command") need(!!c.command?.length, "command (配列) が必要です");
if (type === "certificate") {
need(!!c.host!== !!c.path, "host (TLS接続先) か path (証明書ファイル) のどちらか一方を指定してください");
if (c.host) c.port??= 443;
c.warnDays??= 14;
}
if (type === "inode") {
c.path??= "/";
c.thresholdPct??= 85;
}
if (type === "listening-port") {
c.ports??= [];
c.detectUnexpected??= false;
c.protocol??= "tcp";
need(c.ports.length > 0 || c.detectUnexpected, "ports (期待ポート) か detectUnexpected = true が必要です");
}
if (type === "systemd-timer") {
const units = [...(c.units?? []), ...(c.target? [c.target]: [])];
c.units = units.length? [...new Set(units.map((u) => (u.includes(".")? u: `${u}.timer`)))]: undefined;
c.checkLastResult??= true;
}

if (raw.action!== undefined) {
const a = asObj(raw.action, `${path}.action`);
const kind = asString(a.kind, `${path}.action.kind`);
if (kind!== "restart" && kind!== "truncate" && kind!== "command")
throw new ConfigError(`${path}.action.kind は restart / truncate / command のいずれかです`);
c.action = { kind};
if (a.manager!== undefined) {
const m = asString(a.manager, `${path}.action.manager`);
if (m!== "pm2" && m!== "systemd")
throw new ConfigError(`${path}.action.manager は pm2 / systemd のいずれかです`);
c.action.manager = m;
}
if (a.target!== undefined) c.action.target = asString(a.target, `${path}.action.target`);
if (a.command!== undefined) c.action.command = asStringArray(a.command, `${path}.action.command`);
if (a.keepBytes!== undefined) c.action.keepBytes = asNum(a.keepBytes, `${path}.action.keepBytes`);
if (kind === "restart") {
c.action.manager??= c.manager?? "pm2";
c.action.target??= c.target;
need(!!c.action.target, "action.target が必要です");
}
if (kind === "command") need(!!c.action.command?.length, "action.command が必要です");
} else if (type === "process" || type === "connection") {
// ------------------------------------------------------------
// 既定の対処: 対象プロセスの再起動 (実行可否は actions.enabled で制御)
// ------------------------------------------------------------
c.action = { kind: "restart", manager: c.manager, target: c.target};
} else if (type === "log-file") {
c.action = { kind: "truncate", keepBytes: 0};
}

if (raw.publicNotice!== undefined) {
const p = asObj(raw.publicNotice, `${path}.publicNotice`);
c.publicNotice = { feature: asString(p.feature, `${path}.publicNotice.feature`)};
if (p.afterSec!== undefined) c.publicNotice.afterSec = asNum(p.afterSec, `${path}.publicNotice.afterSec`);
}
return c;
}

export function buildConfig(
toml: Obj,
env: Record<string, string | undefined>,
baseDir: string,
): GuardConfig {
env = normalizeGuardEnv(env);
const warnings: string[] = [];
for (const k of ["webhookUrl", "webhook_url"]) {
if (k in toml || (isObj(toml.notify) && k in toml.notify) || (isObj(toml.publicNotice) && k in toml.publicNotice))
warnings.push(
`設定ファイル内の ${k} は無視します。Webhook URL は環境変数 SABAKAN_GUARD_WEBHOOK_URL / SABAKAN_GUARD_PUBLIC_WEBHOOK_URL か権限付きファイルで渡してください`,
);
}
const actions = asObj(toml.actions, "actions");
const notify = asObj(toml.notify, "notify");
const templates = asObj(notify.templates, "notify.templates");
const pub = asObj(toml.publicNotice, "publicNotice");
const log = asObj(toml.log, "log");

const stateDir = abs(
env.SABAKAN_GUARD_STATE_DIR?? (toml.stateDir!== undefined? asString(toml.stateDir, "stateDir"): "state"),
baseDir,
);
const dryRunStateDirRaw = env.SABAKAN_GUARD_DRY_RUN_STATE_DIR??
(toml.dryRunStateDir!== undefined? asString(toml.dryRunStateDir, "dryRunStateDir"): undefined);
const dryRunStateDir = dryRunStateDirRaw? abs(dryRunStateDirRaw, baseDir): undefined;
if (dryRunStateDir && dryRunStateDir === stateDir)
warnings.push("dryRunStateDir が stateDir と同じため、dry-run の状態出力は行いません (本番状態の保護)");
const notifyTypeRaw = notify.type!== undefined? asString(notify.type, "notify.type"): "discord";
if (notifyTypeRaw!== "discord" && notifyTypeRaw!== "generic")
throw new ConfigError("notify.type は discord / generic のいずれかです");

const checksRaw = toml.checks === undefined? []: toml.checks;
if (!Array.isArray(checksRaw)) throw new ConfigError("checks はテーブルの配列である必要があります");
const checks = checksRaw.map(parseCheck);
const ids = new Set<string>();
for (const c of checks) {
if (ids.has(c.id)) throw new ConfigError(`checks の id が重複しています: ${c.id}`);
ids.add(c.id);
}
if (checks.length === 0) warnings.push("checks が空です。監視対象がありません");

const tpl = (key: string, def: string) =>
templates[key]!== undefined? asString(templates[key], `notify.templates.${key}`): def;

const cfg: GuardConfig = {
name: env.SABAKAN_GUARD_NAME?? (toml.name!== undefined? asString(toml.name, "name"): hostname()),
stateDir,
logFile: abs(
toml.logFile!== undefined? asString(toml.logFile, "logFile"): join(stateDir, "guard.log"),
baseDir,
),
dryRun: envBool(env.SABAKAN_GUARD_DRY_RUN, "SABAKAN_GUARD_DRY_RUN")??
(toml.dryRun!== undefined? asBool(toml.dryRun, "dryRun"): false),
dryRunStateDir,
runTimeoutSec: toml.runTimeoutSec!== undefined? asNum(toml.runTimeoutSec, "runTimeoutSec", 5): 120,
lockFile: abs(
toml.lockFile!== undefined? asString(toml.lockFile, "lockFile"): join(stateDir, "guard.lock"),
baseDir,
),
exclude: toml.exclude!== undefined? asStringArray(toml.exclude, "exclude"): [],
actions: {
enabled:
envBool(env.SABAKAN_GUARD_ACTIONS_ENABLED, "SABAKAN_GUARD_ACTIONS_ENABLED")??
(actions.enabled!== undefined? asBool(actions.enabled, "actions.enabled"): false),
restartCooldownSec:
actions.restartCooldownSec!== undefined
? asNum(actions.restartCooldownSec, "actions.restartCooldownSec")
: 1800,
backoffBaseSec:
actions.backoffBaseSec!== undefined? asNum(actions.backoffBaseSec, "actions.backoffBaseSec"): 300,
backoffMaxSec:
actions.backoffMaxSec!== undefined? asNum(actions.backoffMaxSec, "actions.backoffMaxSec"): 3600,
maxAttempts: actions.maxAttempts!== undefined? asNum(actions.maxAttempts, "actions.maxAttempts"): 0,
},
notify: {
enabled: notify.enabled!== undefined? asBool(notify.enabled, "notify.enabled"): true,
type: notifyTypeRaw,
webhookUrl: env.SABAKAN_GUARD_WEBHOOK_URL,
webhookUrlFile:
notify.webhookUrlFile!== undefined
? abs(asString(notify.webhookUrlFile, "notify.webhookUrlFile"), baseDir)
: undefined,
cooldownSec: notify.cooldownSec!== undefined? asNum(notify.cooldownSec, "notify.cooldownSec"): 1800,
board: notify.board!== undefined? asBool(notify.board, "notify.board"): true,
boardMinIntervalSec:
notify.boardMinIntervalSec!== undefined
? asNum(notify.boardMinIntervalSec, "notify.boardMinIntervalSec")
: 60,
templates: {
title: tpl("title", "⚠️ {host}: 異常を検知しました"),
recoveredTitle: tpl("recoveredTitle", "✅ {host}: 復旧しました"),
unknownTitle: tpl("unknownTitle", "❓ {host}: 監視状態を取得できません"),
username: tpl("username", "sabakan"),
boardTitle: tpl("boardTitle", "🛡️ {host} ステータス"),
publicOutage: tpl(
"publicOutage",
"{feature} に障害が発生しています。\n発生日時: {since}\n対応状況: 復旧作業中です。",
),
publicRecovered: tpl(
"publicRecovered",
"{feature} は復旧しました。\n発生日時: {since}\n復旧日時: {until}",
),
},
},
publicNotice: {
enabled: pub.enabled!== undefined? asBool(pub.enabled, "publicNotice.enabled"): false,
webhookUrl: env.SABAKAN_GUARD_PUBLIC_WEBHOOK_URL,
webhookUrlFile:
pub.webhookUrlFile!== undefined
? abs(asString(pub.webhookUrlFile, "publicNotice.webhookUrlFile"), baseDir)
: undefined,
afterSec: pub.afterSec!== undefined? asNum(pub.afterSec, "publicNotice.afterSec"): 600,
},
log: {
maxBytes: log.maxBytes!== undefined? asNum(log.maxBytes, "log.maxBytes", 1024): 5 * 1024 * 1024,
keep: log.keep!== undefined? Math.floor(asNum(log.keep, "log.keep")): 3,
},
checks,
warnings,
};
if (cfg.notify.board && cfg.notify.type!== "discord")
warnings.push("ステータスボードは discord 通知でのみ有効です (generic では無効化します)");
return cfg;
}

// ------------------------------------------------------------
// 権限付きファイルから Webhook URL を読む。権限が緩い場合は警告する。
// ------------------------------------------------------------
export function readSecretFile(path: string, warnings: string[]): string | undefined {
if (!existsSync(path)) {
warnings.push(`Webhook URL ファイルが見つかりません: ${path}`);
return undefined;
}
try {
const mode = statSync(path).mode & 0o777;
if (mode & 0o077)
warnings.push(
`Webhook URL ファイルの権限が緩すぎます (${mode.toString(8)}): ${path} — chmod 600 を推奨します`,
);
const v = readFileSync(path, "utf8").trim();
return v || undefined;
} catch (e) {
warnings.push(`Webhook URL ファイルを読めません: ${path}: ${(e as Error).message}`);
return undefined;
}
}

export function loadConfig(
configPath: string | undefined,
env: Record<string, string | undefined> = process.env,
): GuardConfig {
env = normalizeGuardEnv(env);
const path = configPath?? env.SABAKAN_GUARD_CONFIG;
let toml: Obj = {};
let baseDir = process.cwd();
if (path) {
const absPath = resolve(path);
if (!existsSync(absPath)) throw new ConfigError(`設定ファイルが見つかりません: ${absPath}`);
baseDir = dirname(absPath);
try {
toml = Bun.TOML.parse(readFileSync(absPath, "utf8")) as Obj;
} catch (e) {
throw new ConfigError(`設定ファイルの解析に失敗しました: ${absPath}: ${(e as Error).message}`);
}
} else if (existsSync(join(process.cwd(), "guard.toml"))) {
return loadConfig(join(process.cwd(), "guard.toml"), env);
}
const cfg = buildConfig(toml, env, baseDir);
cfg.notify.webhookUrl??= cfg.notify.webhookUrlFile
? readSecretFile(cfg.notify.webhookUrlFile, cfg.warnings)
: undefined;
cfg.publicNotice.webhookUrl??= cfg.publicNotice.webhookUrlFile
? readSecretFile(cfg.publicNotice.webhookUrlFile, cfg.warnings)
: undefined;
if (cfg.notify.enabled &&!cfg.notify.webhookUrl)
cfg.warnings.push("管理者通知が有効ですが Webhook URL が未設定です (SABAKAN_GUARD_WEBHOOK_URL)");
if (cfg.publicNotice.enabled &&!cfg.publicNotice.webhookUrl)
cfg.warnings.push("利用者向けお知らせが有効ですが Webhook URL が未設定です (SABAKAN_GUARD_PUBLIC_WEBHOOK_URL)");
return cfg;
}
