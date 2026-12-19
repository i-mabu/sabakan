// ------------------------------------------------------------
// エンジン: チェック評価 → インシデント状態機械 → 対処 → 通知 → ボード更新。
// dry-run では対処・通知・状態保存のいずれも行わない (本番状態を汚染しない)。
// ------------------------------------------------------------
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { evaluateCheck } from "./checks.ts";
import {
  Notifier,
  buildAdminPayload,
  buildBoardPayload,
  buildPublicPayload,
  enqueue,
  flushQueue,
  renderTemplate,
  type AdminMessage,
} from "./notify.ts";
import type { Providers } from "./providers.ts";
import { StateStore } from "./state.ts";
import {
  emptyIncident,
  type CheckConfig,
  type CheckResult,
  type GuardConfig,
  type GuardEvent,
  type GuardState,
} from "./types.ts";

export interface EngineDeps {
  providers: Providers;
  notifier: Notifier;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface RunSummary {
  results: CheckResult[];
  events: GuardEvent[];
  exitCode: number;
  dryRun: boolean;
  lockedOut: boolean;
}

function acquireLock(lockFile: string, staleMs: number, now: number): (() => void) | null {
  mkdirSync(dirname(lockFile), { recursive: true });
  const tryOpen = () => {
    const fd = openSync(lockFile, "wx", 0o600);
    writeSync(fd, `${process.pid}\n${now}\n`);
    closeSync(fd);
  };
  try {
    tryOpen();
  } catch {
    // ----------------------------------------------------
    // 既存ロック: 保持プロセスが死んでいるか古すぎれば奪う
    // ----------------------------------------------------
    try {
      const [pidStr, atStr] = readFileSync(lockFile, "utf8").split("\n");
      const pid = Number(pidStr);
      const at = Number(atStr);
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive && now - at < staleMs) return null;
      unlinkSync(lockFile);
      tryOpen();
    } catch {
      return null;
    }
  }
  return () => {
    try {
      unlinkSync(lockFile);
    } catch {
      // ------------------
      // 既に無い
      // ------------------
    }
  };
}

function rotateLog(logFile: string, maxBytes: number, keep: number): void {
  try {
    if (!existsSync(logFile) || statSync(logFile).size < maxBytes) return;
    for (let i = keep - 1; i >= 1; i--) {
      const src = `${logFile}.${i}`;
      if (existsSync(src)) renameSync(src, `${logFile}.${i + 1}`);
    }
    if (keep >= 1) renameSync(logFile, `${logFile}.1`);
    else renameSync(logFile, `${logFile}.old`);
  } catch {
    // ----------------------------------
    // ローテーション失敗で監視を止めない
    // ----------------------------------
  }
}

const fmtTime = (ms: number) => new Date(ms).toLocaleString("ja-JP");

export async function runGuard(cfg: GuardConfig, deps: EngineDeps): Promise<RunSummary> {
  const now = deps.now?.() ?? Date.now();
  const events: GuardEvent[] = [];
  const logLines: string[] = [];
  const log = (msg: string) => {
    const line = `[${new Date(now).toISOString()}] ${cfg.dryRun ? "[dry-run] " : ""}${msg}`;
    logLines.push(line);
    deps.log?.(line);
  };
  const event = (
    kind: GuardEvent["kind"],
    message: string,
    checkId?: string,
    data?: Record<string, unknown>,
  ) => {
    events.push({
      at: new Date(now).toISOString(),
      host: cfg.name,
      checkId,
      kind,
      message,
      dryRun: cfg.dryRun,
      ...(data ? { data } : {}),
    });
  };
  for (const w of cfg.warnings) log(`WARN: ${w}`);

  const lockFile = cfg.dryRun
    ? cfg.dryRunStateDir && resolve(cfg.dryRunStateDir) !== resolve(cfg.stateDir)
      ? join(cfg.dryRunStateDir, "guard.lock")
      : `${cfg.lockFile}.dry-run`
    : cfg.lockFile;
  const release = acquireLock(lockFile, cfg.runTimeoutSec * 2000, now);
  if (!release) {
    log("別の sabakan-guard が実行中のためスキップします");
    return { results: [], events, exitCode: 0, dryRun: cfg.dryRun, lockedOut: true };
  }

  try {
    return await runLocked(cfg, deps, now, log, event, events, logLines);
  } finally {
    release();
  }
}

async function runLocked(
  cfg: GuardConfig,
  deps: EngineDeps,
  now: number,
  log: (m: string) => void,
  event: (k: GuardEvent["kind"], m: string, id?: string, data?: Record<string, unknown>) => void,
  events: GuardEvent[],
  logLines: string[],
): Promise<RunSummary> {
  // ------------------------------------------------------------
  // dry-run 専用出力先がある場合はそちらの状態を引き継いで判定を継続させ、
  // 無ければ本番状態を read-only で種として読む (本番ファイルを一切触らない)
  // ------------------------------------------------------------
  const dryOutDir =
    cfg.dryRun && cfg.dryRunStateDir && resolve(cfg.dryRunStateDir) !== resolve(cfg.stateDir)
      ? cfg.dryRunStateDir
      : undefined;
  const store = new StateStore(cfg.stateDir);
  const dryStore = dryOutDir ? new StateStore(dryOutDir) : undefined;
  const state: GuardState =
    dryStore && existsSync(dryStore.file)
      ? dryStore.load(log)
      : store.load(log, { readOnly: cfg.dryRun });
  const startedReal = Date.now();

  const activeChecks = cfg.checks.filter(
    (c) => c.enabled && !cfg.exclude.includes(c.id) && !(c.target && cfg.exclude.includes(c.target)),
  );
  state.checks ??= {};
  for (const c of cfg.checks) {
    if (!activeChecks.includes(c)) {
      log(`チェック ${c.id} は無効化/除外されているためスキップします`);
      state.checks[c.id] = {
        id: c.id, type: c.type, label: c.label, status: "skipped",
        detail: "無効化/除外されているためスキップしました", summary: `${c.label}: skipped`,
        checkedAt: now,
      };
    }
  }
  // ------------------------------
  // 消えたチェックの状態は掃除する
  // ------------------------------
  for (const id of Object.keys(state.incidents)) {
    if (!cfg.checks.some((c) => c.id === id)) delete state.incidents[id];
  }
  for (const id of Object.keys(state.checks)) {
    if (!cfg.checks.some((c) => c.id === id)) delete state.checks[id];
  }

  // ---------------------------------------
  // 通知キューの再送 (dry-run では触らない)
  // ---------------------------------------
  if (!cfg.dryRun && state.queue.length > 0) {
    const flushed = await flushQueue(state.queue, deps.notifier, now, log);
    if (flushed.boardMessageId) state.boardMessageId = flushed.boardMessageId;
  }

  const results: CheckResult[] = [];
  const incidentLines: string[] = [];
  const recoveredLines: string[] = [];
  const unknownLines: string[] = [];
  let worst: AdminMessage["severity"] = "ok";

  for (const check of activeChecks) {
    if (Date.now() - startedReal > cfg.runTimeoutSec * 1000) {
      log(`実行タイムアウト (${cfg.runTimeoutSec}秒) のため残りのチェックをスキップします`);
      event("error", "実行タイムアウト");
      break;
    }
    const result = await evaluateCheck(check, deps.providers, now);
    results.push(result);
    const inc = (state.incidents[check.id] ??= emptyIncident());
    inc.lastDetail = result.detail;
    inc.lastCheckedAt = now;
    inc.lastStatus = result.status;
    inc.lastSummary = result.summary;
    inc.lastData = result.data;
    state.checks[check.id] = {
      id: check.id, type: check.type, label: check.label, status: result.status,
      detail: result.detail, summary: result.summary, checkedAt: now, data: result.data,
    };

    if (result.status === "skipped") {
      log(`${check.id}: skip (${result.detail})`);
      continue;
    }

    if (result.status === "unknown") {
      // ----------------------------------------------------------
      // 取得失敗: 異常とは扱わず、対処もしない。遷移時だけ通知する
      // ----------------------------------------------------------
      if (inc.status !== "unknown" || !inc.unknownNotified) {
        unknownLines.push(`❓ ${check.label}: ${result.detail}`);
        event("unknown", result.detail, check.id, result.data);
      }
      inc.status = "unknown";
      inc.unknownNotified = true;
      if (worst === "ok") worst = "unknown";
      log(`${check.id}: unknown (${result.detail})`);
      continue;
    }

    if (result.status === "ok") {
      const wasFailing = inc.status === "failing" && inc.notified;
      const wasUnknown = inc.status === "unknown" && inc.unknownNotified;
      if (wasFailing) {
        recoveredLines.push(`✅ ${check.label}: 復旧しました`);
        event("recovered", result.detail, check.id, result.data);
      } else if (wasUnknown) {
        recoveredLines.push(`✅ ${check.label}: 状態取得が回復しました`);
        event("recovered", result.detail, check.id, result.data);
      }
      // ----------------------
      // 利用者向け復旧お知らせ
      // ----------------------
      if (inc.publicActive) {
        await sendPublic(cfg, deps, state, check, "recovered", inc.publicSince ?? now, now, log, event);
        inc.publicActive = false;
        inc.publicSince = undefined;
      }
      inc.status = "ok";
      inc.consecutiveFailures = 0;
      inc.firstFailureAt = undefined;
      inc.notified = false;
      inc.unknownNotified = false;
      inc.actionAttempts = 0;
      inc.nextActionAt = undefined;
      log(`${check.id}: ok`);
      continue;
    }

    // ------------------
    // failing
    // ------------------
    inc.consecutiveFailures += 1;
    inc.firstFailureAt ??= now;
    const confirmed = inc.consecutiveFailures >= check.failureThreshold;
    log(
      `${check.id}: failing (${inc.consecutiveFailures}/${check.failureThreshold}) ${result.detail}`,
    );
    if (!confirmed) continue;
    inc.status = "failing";
    inc.unknownNotified = false;
    worst = "critical";

    // -----------------------------------------
    // 対処 (クールダウン + バックオフ + opt-in)
    // -----------------------------------------
    const actionNote = await maybeAct(cfg, deps, check, inc, now, log, event);

    // -------------------------------------------------
    // 管理者通知: 初回 + クールダウン経過後の再通知のみ
    // -------------------------------------------------
    const cooldownMs = cfg.notify.cooldownSec * 1000;
    const shouldNotify =
      !inc.notified || inc.lastNotifiedAt === undefined || now - inc.lastNotifiedAt >= cooldownMs;
    if (shouldNotify) {
      incidentLines.push(`⚠️ ${check.label}: ${result.detail}${actionNote ? `\n　→ ${actionNote}` : ""}`);
      event("incident", result.detail, check.id, result.data);
      inc.notified = true;
      inc.lastNotifiedAt = now;
    } else {
      log(`${check.id}: 通知クールダウン中のため再通知しません`);
    }

    // ------------------------------------------------------
    // 利用者向けお知らせ: 継続時間で判定し、障害1回・復旧1回
    // ------------------------------------------------------
    if (cfg.publicNotice.enabled && check.publicNotice && !inc.publicActive) {
      const afterMs = (check.publicNotice.afterSec ?? cfg.publicNotice.afterSec) * 1000;
      if (now - (inc.firstFailureAt ?? now) >= afterMs) {
        const sent = await sendPublic(cfg, deps, state, check, "outage", inc.firstFailureAt ?? now, now, log, event);
        if (sent || cfg.dryRun) {
          inc.publicActive = true;
          inc.publicSince = inc.firstFailureAt ?? now;
        }
      }
    }
  }

  // ------------------------------
  // 管理者通知の送信 (まとめて1通)
  // ------------------------------
  if (incidentLines.length > 0) {
    await sendAdmin(
      cfg, deps, state,
      { title: renderTemplate(cfg.notify.templates.title, { host: cfg.name }), lines: incidentLines, severity: "critical" },
      now, log, event,
    );
  }
  if (unknownLines.length > 0) {
    await sendAdmin(
      cfg, deps, state,
      { title: renderTemplate(cfg.notify.templates.unknownTitle, { host: cfg.name }), lines: unknownLines, severity: "unknown" },
      now, log, event,
    );
    if (worst === "ok") worst = "unknown";
  }
  if (recoveredLines.length > 0) {
    await sendAdmin(
      cfg, deps, state,
      { title: renderTemplate(cfg.notify.templates.recoveredTitle, { host: cfg.name }), lines: recoveredLines, severity: "ok" },
      now, log, event,
    );
  }

  // ---------------------------------
  // ステータスボード (PATCH 編集方式)
  // ---------------------------------
  if (cfg.notify.enabled && cfg.notify.board && cfg.notify.type === "discord" && cfg.notify.webhookUrl) {
    const due =
      state.boardUpdatedAt === undefined ||
      now - state.boardUpdatedAt >= cfg.notify.boardMinIntervalSec * 1000;
    if (due) {
      const lines = results.map((r) => {
        const icon = r.status === "ok" ? "🟢" : r.status === "failing" ? "🔴" : r.status === "unknown" ? "❓" : "⚪";
        return `${icon} ${r.summary}`;
      });
      if (lines.length === 0) lines.push("(監視対象なし)");
      await updateBoard(cfg, deps, state, lines, worst, now, log, event);
    }
  }

  state.lastRunAt = now;
  state.host = cfg.name;
  state.dryRun = cfg.dryRun;
  state.actionsEnabled = cfg.actions.enabled;
  const count = (st: CheckResult["status"]) => results.filter((r) => r.status === st).length;
  state.lastRunSummary = {
    at: now,
    dryRun: cfg.dryRun,
    total: results.length,
    ok: count("ok"),
    failing: count("failing"),
    unknown: count("unknown"),
    skipped: count("skipped"),
    queuedDeliveries: state.queue.length,
  };
  event("run", `チェック ${results.length} 件を実行しました`, undefined, { ...state.lastRunSummary });

  const writeOutputs = (outDir: string, outState: GuardState, outLogFile: string) => {
    mkdirSync(outDir, { recursive: true });
    new StateStore(outDir).save(outState);
    // ------------------------------------------------------------
    // 構造化イベント (他ツールが読める疎結合連携用) とテキストログ
    // ------------------------------------------------------------
    const eventsFile = join(outDir, "events.jsonl");
    rotateLog(eventsFile, cfg.log.maxBytes, cfg.log.keep);
    appendFileSync(eventsFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    rotateLog(outLogFile, cfg.log.maxBytes, cfg.log.keep);
    mkdirSync(dirname(outLogFile), { recursive: true });
    appendFileSync(outLogFile, logLines.join("\n") + "\n");
  };

  if (!cfg.dryRun) {
    writeOutputs(cfg.stateDir, state, cfg.logFile);
  } else if (dryOutDir && dryStore) {
    // ------------------------------------------------------------
    // dry-run 専用出力: 本番 stateDir / logFile には書かない。
    // キュー (Webhook URL を含む) とボード ID は持ち込まず、件数だけ残す。
    // ------------------------------------------------------------
    const dryState: GuardState = { ...state, queue: [], boardMessageId: undefined, boardUpdatedAt: undefined };
    log(`dry-run の結果を専用出力先へ書きました: ${dryOutDir} (対処・通知は行っていません)`);
    writeOutputs(dryOutDir, dryState, join(dryOutDir, "guard.log"));
  } else {
    log("dry-run のため対処・通知・状態保存は行いませんでした");
  }

  const hasIncident = results.some((r) => r.status === "failing");
  return { results, events, exitCode: hasIncident ? 1 : 0, dryRun: cfg.dryRun, lockedOut: false };
}

async function maybeAct(
  cfg: GuardConfig,
  deps: EngineDeps,
  check: CheckConfig,
  inc: ReturnType<typeof emptyIncident>,
  now: number,
  log: (m: string) => void,
  event: (k: GuardEvent["kind"], m: string, id?: string, data?: Record<string, unknown>) => void,
): Promise<string | undefined> {
  const action = check.action;
  if (!action) return undefined;
  if (cfg.dryRun) {
    const note = `対処を実行するはずでした: ${describeAction(check)}`;
    log(`${check.id}: ${note}`);
    inc.lastActionDetail = note;
    inc.lastActionKind = action.kind;
    inc.lastActionOk = undefined;
    inc.lastActionDryRun = true;
    event("action-skipped", note, check.id, { kind: action.kind, dryRun: true });
    return note;
  }
  if (!cfg.actions.enabled) {
    log(`${check.id}: 対処は無効化されています (actions.enabled=false)`);
    event("action-skipped", "対処が無効化されています", check.id);
    return "対処は無効化されています (actions.enabled=false)";
  }
  if (cfg.actions.maxAttempts > 0 && inc.actionAttempts >= cfg.actions.maxAttempts) {
    log(`${check.id}: 対処の最大試行回数 (${cfg.actions.maxAttempts}) に達しています`);
    return `対処の最大試行回数に達しています (${inc.actionAttempts}回)`;
  }
  if (inc.nextActionAt !== undefined && now < inc.nextActionAt) {
    log(`${check.id}: 対処クールダウン/バックオフ中のため実行しません`);
    return undefined;
  }
  if (
    inc.lastActionAt !== undefined &&
    now - inc.lastActionAt < cfg.actions.restartCooldownSec * 1000 &&
    inc.actionAttempts === 0
  ) {
    log(`${check.id}: 再起動クールダウン中のため実行しません`);
    return undefined;
  }

  let result: { ok: boolean; value?: string; error?: string };
  if (action.kind === "restart") {
    const r = await deps.providers.restart(action.manager!, action.target!);
    result = r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
  } else if (action.kind === "truncate") {
    const r = deps.providers.truncateFile(check.path!, action.keepBytes ?? 0);
    result = r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
  } else {
    const r = await deps.providers.runCommand(action.command!, 60_000);
    result =
      r.ok && r.value.code === 0
        ? { ok: true, value: `対処コマンドを実行しました` }
        : { ok: false, error: r.ok ? `対処コマンドが exit ${r.value.code} で失敗: ${r.value.output.slice(0, 200)}` : r.error };
  }

  inc.lastActionAt = now;
  inc.lastActionKind = action.kind;
  inc.lastActionOk = result.ok;
  inc.lastActionDryRun = false;
  inc.lastActionDetail = result.ok ? result.value : `対処失敗: ${result.error}`;
  if (result.ok) {
    inc.actionAttempts = 0;
    inc.nextActionAt = now + cfg.actions.restartCooldownSec * 1000;
    log(`${check.id}: 対処成功: ${result.value}`);
    event("action", result.value!, check.id, { kind: action.kind, ok: true });
    return result.value;
  }
  inc.actionAttempts += 1;
  const backoffSec = Math.min(
    cfg.actions.backoffMaxSec,
    cfg.actions.backoffBaseSec * 2 ** (inc.actionAttempts - 1),
  );
  inc.nextActionAt = now + backoffSec * 1000;
  log(`${check.id}: 対処失敗 (${inc.actionAttempts}回目、次回は ${backoffSec}秒後): ${result.error}`);
  event("action", `対処失敗: ${result.error}`, check.id, { kind: action.kind, ok: false, attempts: inc.actionAttempts });
  return `対処に失敗しました: ${result.error}`;
}

function describeAction(check: CheckConfig): string {
  const a = check.action!;
  if (a.kind === "restart") return `${a.manager} ${a.target} を再起動`;
  if (a.kind === "truncate") return `${check.path} を切り捨て`;
  return `コマンド実行: ${a.command?.join(" ")}`;
}

async function sendAdmin(
  cfg: GuardConfig,
  deps: EngineDeps,
  state: GuardState,
  msg: AdminMessage,
  now: number,
  log: (m: string) => void,
  event: (k: GuardEvent["kind"], m: string, id?: string, data?: Record<string, unknown>) => void,
): Promise<void> {
  if (!cfg.notify.enabled) return;
  if (cfg.dryRun) {
    log(`管理者通知を送るはずでした: ${msg.title} / ${msg.lines.join(" | ")}`);
    event("notify", msg.title);
    return;
  }
  if (!cfg.notify.webhookUrl) {
    log("WARN: Webhook URL 未設定のため管理者通知を送れません");
    return;
  }
  const body = buildAdminPayload(cfg, msg);
  const r = await deps.notifier.sendWithRetry(cfg.notify.webhookUrl, "POST", body);
  if (r.ok) {
    log(`管理者通知を送信しました: ${msg.title}`);
    event("notify", msg.title);
  } else {
    log(`管理者通知の送信に失敗しました: ${r.error} (キューへ積みます)`);
    event("error", `通知送信失敗: ${r.error}`);
    enqueue(state.queue, {
      kind: "admin",
      url: cfg.notify.webhookUrl,
      method: "POST",
      body,
      nextAttemptAt: now + (r.retryAfterMs ?? 60_000),
      createdAt: now,
    });
  }
}

async function sendPublic(
  cfg: GuardConfig,
  deps: EngineDeps,
  state: GuardState,
  check: CheckConfig,
  kind: "outage" | "recovered",
  since: number,
  now: number,
  log: (m: string) => void,
  event: (k: GuardEvent["kind"], m: string, id?: string, data?: Record<string, unknown>) => void,
): Promise<boolean> {
  if (!cfg.publicNotice.enabled || !check.publicNotice) return false;
  const tpl = kind === "outage" ? cfg.notify.templates.publicOutage : cfg.notify.templates.publicRecovered;
  const content = renderTemplate(tpl, {
    host: cfg.name,
    feature: check.publicNotice.feature,
    since: fmtTime(since),
    until: fmtTime(now),
  });
  if (cfg.dryRun) {
    log(`利用者向けお知らせを送るはずでした: ${content.replace(/\n/g, " / ")}`);
    event("public-notice", content, check.id);
    return true;
  }
  if (!cfg.publicNotice.webhookUrl) {
    log("WARN: 利用者向け Webhook URL 未設定のためお知らせを送れません");
    return false;
  }
  const body = buildPublicPayload(cfg, content);
  const r = await deps.notifier.sendWithRetry(cfg.publicNotice.webhookUrl, "POST", body);
  if (r.ok) {
    log(`利用者向けお知らせを送信しました (${kind}): ${check.publicNotice.feature}`);
    event("public-notice", content, check.id);
    return true;
  }
  log(`利用者向けお知らせの送信に失敗しました: ${r.error} (キューへ積みます)`);
  enqueue(state.queue, {
    kind: "public",
    url: cfg.publicNotice.webhookUrl,
    method: "POST",
    body,
    nextAttemptAt: now + (r.retryAfterMs ?? 60_000),
    createdAt: now,
  });
  // ------------------------------------------------------------
  // キュー経由で届く前提で「通知済み」として扱い、二重投稿を防ぐ
  // ------------------------------------------------------------
  return true;
}

async function updateBoard(
  cfg: GuardConfig,
  deps: EngineDeps,
  state: GuardState,
  lines: string[],
  severity: AdminMessage["severity"],
  now: number,
  log: (m: string) => void,
  event: (k: GuardEvent["kind"], m: string, id?: string, data?: Record<string, unknown>) => void,
): Promise<void> {
  const body = buildBoardPayload(cfg, lines, severity);
  const base = cfg.notify.webhookUrl!;
  if (cfg.dryRun) {
    log(`ステータスボードを更新するはずでした: ${lines.join(" | ")}`);
    return;
  }
  // --------------------------------------------------------
  // 既存ボードがあれば PATCH で編集する (孤児化・未読の防止)
  // --------------------------------------------------------
  if (state.boardMessageId) {
    const url = `${base}/messages/${state.boardMessageId}`;
    const r = await deps.notifier.sendWithRetry(url, "PATCH", body);
    if (r.ok) {
      state.boardUpdatedAt = now;
      log("ステータスボードを更新しました (PATCH)");
      return;
    }
    if (r.status === 404) {
      log("ステータスボードが見つからないため新規作成します");
      state.boardMessageId = undefined;
    } else {
      log(`ステータスボード更新に失敗しました: ${r.error} (キューへ積みます)`);
      event("error", `ボード更新失敗: ${r.error}`);
      enqueue(state.queue, {
        kind: "board",
        url,
        method: "PATCH",
        body,
        nextAttemptAt: now + (r.retryAfterMs ?? 60_000),
        createdAt: now,
      });
      return;
    }
  }
  const url = `${base}?wait=true`;
  const r = await deps.notifier.sendWithRetry(url, "POST", body);
  if (r.ok && r.messageId) {
    state.boardMessageId = r.messageId;
    state.boardUpdatedAt = now;
    log("ステータスボードを作成しました");
  } else if (r.ok) {
    log("WARN: ボードを作成しましたがメッセージIDを取得できませんでした (次回も新規作成になります)");
    state.boardUpdatedAt = now;
  } else {
    log(`ステータスボード作成に失敗しました: ${r.error} (キューへ積みます)`);
    event("error", `ボード作成失敗: ${r.error}`);
    enqueue(state.queue, {
      kind: "board",
      url,
      method: "POST",
      body,
      nextAttemptAt: now + (r.retryAfterMs ?? 60_000),
      createdAt: now,
    });
  }
}
