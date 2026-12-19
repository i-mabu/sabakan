// ------------------------------------------------------------
// 状態保存: JSON を原子的 (tmp + fsync + rename) に書き込む。
// 破損した状態ファイルは退避して空状態から始める (監視を止めない)。
// ------------------------------------------------------------
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  emptyIncident,
  emptyState,
  type CheckSnapshot,
  type CheckStatus,
  type GuardState,
  type IncidentState,
  type RunSummaryState,
} from "./types.ts";

// ------------------------------------------------------------
// 構造化観測値の取り込み。巨大・循環・非JSON値は捨てる (状態ファイルを守る)。
// ------------------------------------------------------------
function sanitizeData(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  try {
    const json = JSON.stringify(raw);
    if (!json || json.length > 65_536) return undefined;
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const CHECK_STATUSES: CheckStatus[] = ["ok", "failing", "unknown", "skipped"];

function sanitizeSnapshot(id: string, raw: unknown): CheckSnapshot | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (!CHECK_STATUSES.includes(r.status as CheckStatus)) return undefined;
  if (typeof r.checkedAt !== "number" || !Number.isFinite(r.checkedAt)) return undefined;
  const str = (k: string, def: string) =>
    typeof r[k] === "string" ? (r[k] as string).slice(0, 500) : def;
  return {
    id,
    type: str("type", "command") as CheckSnapshot["type"],
    label: str("label", id),
    status: r.status as CheckStatus,
    detail: str("detail", ""),
    summary: str("summary", ""),
    checkedAt: r.checkedAt,
    data: sanitizeData(r.data),
  };
}

function sanitizeRunSummary(raw: unknown): RunSummaryState | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const num = (k: string) =>
    typeof r[k] === "number" && Number.isFinite(r[k]) && (r[k] as number) >= 0
      ? Math.floor(r[k] as number)
      : undefined;
  const at = num("at");
  if (at === undefined) return undefined;
  return {
    at,
    dryRun: r.dryRun === true,
    total: num("total") ?? 0,
    ok: num("ok") ?? 0,
    failing: num("failing") ?? 0,
    unknown: num("unknown") ?? 0,
    skipped: num("skipped") ?? 0,
    queuedDeliveries: num("queuedDeliveries") ?? 0,
  };
}

function sanitizeIncident(raw: unknown): IncidentState {
  const inc = emptyIncident();
  if (typeof raw !== "object" || raw === null) return inc;
  const r = raw as Record<string, unknown>;
  if (r.status === "ok" || r.status === "failing" || r.status === "unknown") inc.status = r.status;
  const num = (k: string) => {
    const v = r[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  inc.consecutiveFailures = Math.floor(num("consecutiveFailures") ?? 0);
  inc.firstFailureAt = num("firstFailureAt");
  inc.lastNotifiedAt = num("lastNotifiedAt");
  inc.notified = r.notified === true;
  inc.unknownNotified = r.unknownNotified === true;
  inc.lastActionAt = num("lastActionAt");
  inc.actionAttempts = Math.floor(num("actionAttempts") ?? 0);
  inc.nextActionAt = num("nextActionAt");
  inc.publicActive = r.publicActive === true;
  inc.publicSince = num("publicSince");
  if (typeof r.lastDetail === "string") inc.lastDetail = r.lastDetail.slice(0, 500);
  inc.lastCheckedAt = num("lastCheckedAt");
  if (CHECK_STATUSES.includes(r.lastStatus as CheckStatus)) inc.lastStatus = r.lastStatus as CheckStatus;
  if (typeof r.lastSummary === "string") inc.lastSummary = r.lastSummary.slice(0, 500);
  inc.lastData = sanitizeData(r.lastData);
  if (typeof r.lastActionDetail === "string") inc.lastActionDetail = r.lastActionDetail.slice(0, 500);
  if (r.lastActionKind === "restart" || r.lastActionKind === "truncate" || r.lastActionKind === "command")
    inc.lastActionKind = r.lastActionKind;
  if (typeof r.lastActionOk === "boolean") inc.lastActionOk = r.lastActionOk;
  if (typeof r.lastActionDryRun === "boolean") inc.lastActionDryRun = r.lastActionDryRun;
  return inc;
}

export function sanitizeState(raw: unknown): GuardState {
  const state = emptyState();
  if (typeof raw !== "object" || raw === null) return state;
  const r = raw as Record<string, unknown>;
  if (typeof r.incidents === "object" && r.incidents !== null) {
    for (const [k, v] of Object.entries(r.incidents as Record<string, unknown>))
      state.incidents[k] = sanitizeIncident(v);
  }
  if (typeof r.boardMessageId === "string" && /^[0-9]+$/.test(r.boardMessageId))
    state.boardMessageId = r.boardMessageId;
  if (typeof r.boardUpdatedAt === "number" && Number.isFinite(r.boardUpdatedAt))
    state.boardUpdatedAt = r.boardUpdatedAt;
  if (typeof r.lastRunAt === "number" && Number.isFinite(r.lastRunAt)) state.lastRunAt = r.lastRunAt;
  if (typeof r.host === "string") state.host = r.host.slice(0, 200);
  if (typeof r.dryRun === "boolean") state.dryRun = r.dryRun;
  if (typeof r.actionsEnabled === "boolean") state.actionsEnabled = r.actionsEnabled;
  if (typeof r.checks === "object" && r.checks !== null) {
    state.checks = {};
    for (const [k, v] of Object.entries(r.checks as Record<string, unknown>)) {
      const snap = sanitizeSnapshot(k, v);
      if (snap) state.checks[k] = snap;
    }
  }
  state.lastRunSummary = sanitizeRunSummary(r.lastRunSummary);
  if (Array.isArray(r.queue)) {
    for (const q of r.queue) {
      if (typeof q !== "object" || q === null) continue;
      const d = q as Record<string, unknown>;
      if (
        typeof d.id === "string" &&
        (d.kind === "admin" || d.kind === "public" || d.kind === "board") &&
        typeof d.url === "string" &&
        (d.method === "POST" || d.method === "PATCH") &&
        typeof d.body === "string" &&
        typeof d.attempts === "number" &&
        typeof d.nextAttemptAt === "number" &&
        typeof d.createdAt === "number"
      ) {
        state.queue.push({
          id: d.id,
          kind: d.kind,
          url: d.url,
          method: d.method,
          body: d.body,
          attempts: d.attempts,
          nextAttemptAt: d.nextAttemptAt,
          createdAt: d.createdAt,
        });
      }
    }
  }
  return state;
}

export class StateStore {
  readonly file: string;
  constructor(stateDir: string) {
    this.file = join(stateDir, "state.json");
  }

  load(log: (msg: string) => void = () => {}, opts: { readOnly?: boolean } = {}): GuardState {
    if (!existsSync(this.file)) return emptyState();
    try {
      return sanitizeState(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (e) {
      if (opts.readOnly) {
        // --------------------------------------------------------
        // dry-run が本番状態を読む場合など、ファイルに一切触らない
        // --------------------------------------------------------
        log(`状態ファイルが破損しているため空状態として読みます (read-only): ${this.file} (${(e as Error).message})`);
        return emptyState();
      }
      const backup = `${this.file}.broken-${Date.now()}`;
      try {
        renameSync(this.file, backup);
      } catch {
        // --------------------
        // 退避できなくても続行
        // --------------------
      }
      log(`状態ファイルが破損していたため退避して初期化しました: ${backup} (${(e as Error).message})`);
      return emptyState();
    }
  }

  save(state: GuardState): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(state, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    // ------------------------------------------------------------
    // ディレクトリ自体の fsync で rename の永続化を図る (失敗しても致命ではない)
    // ------------------------------------------------------------
    try {
      const dfd = openSync(dirname(this.file), "r");
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // ------------------
      // 一部 FS では不可
      // ------------------
    }
  }
}

// ------------------------------------------------------------
// 旧版 (Bash) の状態ファイルを取り込む。
// - state.tsv: 名前 \t 最終再起動epoch \t 接続なし連続回数
// - notice_state.tsv: 機能 \t 連続失敗 \t 通知済み(0/1) \t 発生epoch
// - board_message_id: 数字のみのテキスト
// チェック id または対象名に一致するものだけを反映する。
// ------------------------------------------------------------
export function importLegacyState(
  state: GuardState,
  legacyDir: string,
  checkIdsByTarget: Map<string, string>,
  log: (msg: string) => void = () => {},
): { imported: string[] } {
  const imported: string[] = [];
  const resolveId = (name: string) =>
    state.incidents[name] !== undefined || checkIdsByTarget.has(name)
      ? (checkIdsByTarget.get(name) ?? name)
      : undefined;

  const readLines = (file: string): string[] => {
    const p = join(legacyDir, file);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
  };

  for (const line of readLines("state.tsv")) {
    const [name, lastRestart, connFails] = line.split("\t");
    if (!name) continue;
    const id = resolveId(name.trim());
    if (!id) {
      log(`旧状態の取り込みをスキップ (対応するチェックなし): ${name}`);
      continue;
    }
    const inc = (state.incidents[id] ??= emptyIncident());
    const lr = Number(lastRestart);
    if (Number.isFinite(lr) && lr > 0) inc.lastActionAt = lr * 1000;
    const cf = Number(connFails);
    if (Number.isFinite(cf) && cf > 0) inc.consecutiveFailures = Math.floor(cf);
    imported.push(`state.tsv:${name}`);
  }
  for (const line of readLines("notice_state.tsv")) {
    const [feature, fails, active, since] = line.split("\t");
    if (!feature) continue;
    const id = resolveId(feature.trim());
    if (!id) continue;
    const inc = (state.incidents[id] ??= emptyIncident());
    if (active?.trim() === "1") {
      inc.publicActive = true;
      const s = Number(since);
      if (Number.isFinite(s) && s > 0) inc.publicSince = s * 1000;
    }
    const f = Number(fails);
    if (Number.isFinite(f) && f > 0) inc.consecutiveFailures = Math.max(inc.consecutiveFailures, Math.floor(f));
    imported.push(`notice_state.tsv:${feature}`);
  }
  const boardFile = join(legacyDir, "board_message_id");
  if (existsSync(boardFile)) {
    const id = readFileSync(boardFile, "utf8").trim();
    if (/^[0-9]+$/.test(id)) {
      state.boardMessageId = id;
      imported.push("board_message_id");
    }
  }
  return { imported };
}
