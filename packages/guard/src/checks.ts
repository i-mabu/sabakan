// ------------------------------------------------------------
// チェック評価: 宣言されたチェックを実行し ok / failing / unknown / skipped を返す。
// 取得失敗は unknown であり、異常とは扱わない (誤対処の防止)。
// ------------------------------------------------------------
import type { Providers } from "./providers.ts";
import type { CheckConfig, CheckResult } from "./types.ts";

const fmtBytes = (n: number) =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(1)}GiB`
    : n >= 1024 ** 2
      ? `${(n / 1024 ** 2).toFixed(1)}MiB`
      : `${n}B`;

export async function evaluateCheck(
  check: CheckConfig,
  providers: Providers,
  now: number,
): Promise<CheckResult> {
  const base = { checkId: check.id };
  switch (check.type) {
    case "process": {
      if (check.manager === "systemd") {
        const r = await providers.systemdActive(check.target!);
        if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
        return r.value
          ? { ...base, status: "ok", detail: `${check.target} は active です`, summary: `${check.label}: active` }
          : {
              ...base,
              status: "failing",
              detail: `${check.target} が active ではありません`,
              summary: `${check.label}: inactive`,
            };
      }
      const r = await providers.pm2List();
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const proc = r.value.find((p) => p.name === check.target);
      if (!proc)
        return {
          ...base,
          status: "failing",
          detail: `pm2 にプロセス ${check.target} が見つかりません`,
          summary: `${check.label}: not found`,
        };
      return proc.status === "online"
        ? { ...base, status: "ok", detail: `${check.target} は online です`, summary: `${check.label}: online` }
        : {
            ...base,
            status: "failing",
            detail: `${check.target} の状態が ${proc.status} です`,
            summary: `${check.label}: ${proc.status}`,
          };
    }
    case "connection": {
      const list = await providers.pm2List();
      if (!list.ok)
        return { ...base, status: "unknown", detail: list.error, summary: `${check.label}: 取得失敗` };
      const proc = list.value.find((p) => p.name === check.target);
      if (!proc || proc.status !== "online" || !proc.pid)
        return {
          ...base,
          status: "skipped",
          detail: `${check.target} が online でないため接続判定をスキップします`,
          summary: `${check.label}: skipped`,
        };
      if (proc.uptimeMs && check.graceSec && now - proc.uptimeMs < check.graceSec * 1000)
        return {
          ...base,
          status: "skipped",
          detail: `${check.target} は起動直後 (猶予 ${check.graceSec}秒) のため接続判定をスキップします`,
          summary: `${check.label}: grace`,
        };
      const conns = await providers.establishedConnections();
      if (!conns.ok)
        return { ...base, status: "unknown", detail: conns.error, summary: `${check.label}: 取得失敗` };
      const ports = conns.value.get(proc.pid) ?? [];
      const has = check.port ? ports.includes(check.port) : ports.length > 0;
      return has
        ? {
            ...base,
            status: "ok",
            detail: `${check.target} に :${check.port} の確立済み接続があります`,
            summary: `${check.label}: connected`,
          }
        : {
            ...base,
            status: "failing",
            detail: `${check.target} に :${check.port} の確立済み接続がありません`,
            summary: `${check.label}: no connection`,
          };
    }
    case "resource": {
      const r = providers.resources(check.path ?? "/");
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const t = check.thresholdPct!;
      if (check.metric === "disk") {
        const v = r.value.diskUsedPct;
        if (v === undefined)
          return { ...base, status: "unknown", detail: "ディスク使用率を取得できません", summary: `${check.label}: 取得失敗` };
        const s = `${check.label}: ${v.toFixed(1)}%`;
        return v >= t
          ? { ...base, status: "failing", detail: `ディスク使用率 ${v.toFixed(1)}% が閾値 ${t}% 以上です (${check.path})`, summary: s }
          : { ...base, status: "ok", detail: `ディスク使用率 ${v.toFixed(1)}%`, summary: s };
      }
      if (check.metric === "memory") {
        const v = r.value.memAvailablePct;
        if (v === undefined)
          return { ...base, status: "unknown", detail: "メモリ空き率を取得できません", summary: `${check.label}: 取得失敗` };
        const s = `${check.label}: 空き ${v.toFixed(1)}%`;
        return v < t
          ? { ...base, status: "failing", detail: `メモリ空き率 ${v.toFixed(1)}% が閾値 ${t}% 未満です`, summary: s }
          : { ...base, status: "ok", detail: `メモリ空き率 ${v.toFixed(1)}%`, summary: s };
      }
      const v = r.value.swapUsedPct;
      if (v === undefined)
        return { ...base, status: "unknown", detail: "スワップ使用率を取得できません", summary: `${check.label}: 取得失敗` };
      const s = `${check.label}: ${v.toFixed(1)}%`;
      return v >= t
        ? { ...base, status: "failing", detail: `スワップ使用率 ${v.toFixed(1)}% が閾値 ${t}% 以上です`, summary: s }
        : { ...base, status: "ok", detail: `スワップ使用率 ${v.toFixed(1)}%`, summary: s };
    }
    case "log-file": {
      const r = providers.fileSize(check.path!);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const s = `${check.label}: ${fmtBytes(r.value)}`;
      return r.value > check.maxBytes!
        ? {
            ...base,
            status: "failing",
            detail: `${check.path} が ${fmtBytes(r.value)} で上限 ${fmtBytes(check.maxBytes!)} を超えています`,
            summary: s,
          }
        : { ...base, status: "ok", detail: `${check.path} は ${fmtBytes(r.value)} です`, summary: s };
    }
    case "http": {
      const r = await providers.httpGet(check.url!, (check.timeoutSec ?? 10) * 1000);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const expect = check.expectStatus ?? 200;
      if (r.value.status !== expect)
        return {
          ...base,
          status: "failing",
          detail:
            r.value.status === 0
              ? `${check.url} が無応答です: ${r.value.body.slice(0, 200)}`
              : `${check.url} が HTTP ${r.value.status} を返しました (期待: ${expect})`,
          summary: `${check.label}: HTTP ${r.value.status || "no response"}`,
        };
      if (check.expectBodyIncludes && !r.value.body.includes(check.expectBodyIncludes))
        return {
          ...base,
          status: "failing",
          detail: `${check.url} の応答に期待文字列が含まれていません`,
          summary: `${check.label}: unexpected body`,
        };
      return { ...base, status: "ok", detail: `${check.url} は正常に応答しています`, summary: `${check.label}: OK` };
    }
    case "certificate": {
      const r = await providers.certificateExpiry({
        host: check.host,
        port: check.port,
        serverName: check.serverName,
        path: check.path,
        timeoutMs: (check.timeoutSec ?? 10) * 1000,
      });
      const where = check.path ?? `${check.host}:${check.port ?? 443}`;
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const warnDays = check.warnDays ?? 14;
      const remainMs = r.value.notAfter - now;
      const daysRemaining = Math.floor(remainMs / 86_400_000);
      const data: Record<string, unknown> = {
        source: check.path ? "file" : "tls",
        ...(check.path ? { path: check.path } : { host: check.host, port: check.port ?? 443 }),
        notAfter: new Date(r.value.notAfter).toISOString(),
        ...(r.value.notBefore ? { notBefore: new Date(r.value.notBefore).toISOString() } : {}),
        daysRemaining,
        warnDays,
        ...(r.value.subject ? { subject: r.value.subject } : {}),
      };
      const s = `${check.label}: 残り ${daysRemaining}日`;
      if (r.value.notBefore !== undefined && r.value.notBefore > now)
        return {
          ...base,
          status: "failing",
          detail: `証明書 (${where}) はまだ有効期間前です (開始: ${new Date(r.value.notBefore).toISOString()})`,
          summary: s,
          data,
        };
      return remainMs < warnDays * 86_400_000
        ? {
            ...base,
            status: "failing",
            detail:
              remainMs < 0
                ? `証明書 (${where}) は期限切れです (期限: ${new Date(r.value.notAfter).toISOString()})`
                : `証明書 (${where}) の残り ${daysRemaining}日 が閾値 ${warnDays}日 未満です (期限: ${new Date(r.value.notAfter).toISOString()})`,
            summary: s,
            data,
          }
        : {
            ...base,
            status: "ok",
            detail: `証明書 (${where}) は残り ${daysRemaining}日 です (期限: ${new Date(r.value.notAfter).toISOString()})`,
            summary: s,
            data,
          };
    }
    case "inode": {
      const path = check.path ?? "/";
      const r = providers.inodeUsage(path);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const t = check.thresholdPct ?? 85;
      const v = r.value.usedPct;
      const s = `${check.label}: ${v.toFixed(1)}%`;
      const data = {
        path,
        usedPct: Math.round(v * 10) / 10,
        used: r.value.used,
        total: r.value.total,
        free: r.value.free,
        thresholdPct: t,
      };
      return v >= t
        ? {
            ...base,
            status: "failing",
            detail: `inode 使用率 ${v.toFixed(1)}% が閾値 ${t}% 以上です (${path}, ${r.value.used}/${r.value.total})`,
            summary: s,
            data,
          }
        : { ...base, status: "ok", detail: `inode 使用率 ${v.toFixed(1)}% (${path})`, summary: s, data };
    }
    case "listening-port": {
      const protocol = check.protocol ?? "tcp";
      const r = await providers.listeningPorts(protocol);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const listening = [...new Set(r.value.map((p) => p.port))].sort((a, b) => a - b);
      const expected = check.ports ?? [];
      const missing = expected.filter((p) => !listening.includes(p));
      const allowed = new Set([...expected, ...(check.allowedPorts ?? [])]);
      const unexpected = check.detectUnexpected ? listening.filter((p) => !allowed.has(p)) : [];
      const data: Record<string, unknown> = {
        protocol,
        expectedPorts: expected,
        listeningPorts: listening,
        missingPorts: missing,
        unexpectedPorts: unexpected,
        detectUnexpected: check.detectUnexpected ?? false,
        listeners: r.value.slice(0, 100).map((p) => ({
          protocol: p.protocol,
          address: p.address,
          port: p.port,
          ...(p.process ? { process: p.process } : {}),
          ...(p.pid ? { pid: p.pid } : {}),
        })),
      };
      const problems: string[] = [];
      if (missing.length) problems.push(`期待ポート ${missing.join(", ")} が LISTEN していません`);
      if (unexpected.length) problems.push(`想定外ポート ${unexpected.join(", ")} が LISTEN しています`);
      const s = `${check.label}: ${listening.length} ports`;
      return problems.length
        ? { ...base, status: "failing", detail: problems.join(" / "), summary: s, data }
        : {
            ...base,
            status: "ok",
            detail: `期待ポート (${expected.join(", ") || "なし"}) は LISTEN しています`,
            summary: s,
            data,
          };
    }
    case "systemd-timer": {
      const r = await providers.systemdTimers(check.units);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const expectActive = check.expectActive ?? (check.units?.length ? true : false);
      const checkLastResult = check.checkLastResult ?? true;
      const problems: string[] = [];
      const failedUnits: string[] = [];
      for (const t of r.value) {
        const unitProblems: string[] = [];
        if (t.loadState === "not-found" || t.loadState === "error")
          unitProblems.push(`タイマー ${t.unit} が見つかりません (LoadState=${t.loadState})`);
        else if (t.activeState === "failed")
          unitProblems.push(`タイマー ${t.unit} が failed です`);
        else if (expectActive && t.activeState !== "active")
          unitProblems.push(`タイマー ${t.unit} が active ではありません (${t.activeState}/${t.subState})`);
        if (t.result && t.result !== "success")
          unitProblems.push(`タイマー ${t.unit} の Result が ${t.result} です`);
        if (checkLastResult && t.lastResult && t.lastResult !== "success")
          unitProblems.push(
            `タイマー ${t.unit} の起動先 ${t.triggeredUnit ?? ""} の最終結果が ${t.lastResult} です` +
              (t.lastExecStatus !== undefined ? ` (exit ${t.lastExecStatus})` : ""),
          );
        if (
          check.overdueGraceSec &&
          t.activeState === "active" &&
          t.nextElapseAt !== undefined &&
          now - t.nextElapseAt > check.overdueGraceSec * 1000
        )
          unitProblems.push(
            `タイマー ${t.unit} の次回実行予定 (${new Date(t.nextElapseAt).toISOString()}) を過ぎています`,
          );
        if (unitProblems.length) {
          failedUnits.push(t.unit);
          problems.push(...unitProblems);
        }
      }
      const data: Record<string, unknown> = {
        expectActive,
        checkLastResult,
        failedUnits,
        timers: r.value.slice(0, 100).map((t) => ({
          unit: t.unit,
          loadState: t.loadState,
          activeState: t.activeState,
          subState: t.subState,
          ...(t.triggeredUnit ? { triggeredUnit: t.triggeredUnit } : {}),
          nextElapseAt: t.nextElapseAt ? new Date(t.nextElapseAt).toISOString() : null,
          ...(t.nextElapseRaw ? { nextElapseRaw: t.nextElapseRaw } : {}),
          lastTriggerAt: t.lastTriggerAt ? new Date(t.lastTriggerAt).toISOString() : null,
          ...(t.lastTriggerRaw ? { lastTriggerRaw: t.lastTriggerRaw } : {}),
          lastResult: t.lastResult ?? null,
          ...(t.lastExecStatus !== undefined ? { lastExecStatus: t.lastExecStatus } : {}),
          ...(t.lastExecExitAt ? { lastExecExitAt: new Date(t.lastExecExitAt).toISOString() } : {}),
        })),
      };
      const s = `${check.label}: ${r.value.length} timers${failedUnits.length ? ` (${failedUnits.length} failed)` : ""}`;
      return problems.length
        ? { ...base, status: "failing", detail: problems.join(" / "), summary: s, data }
        : {
            ...base,
            status: "ok",
            detail:
              r.value.length === 0
                ? "systemd タイマーはありません"
                : `systemd タイマー ${r.value.length} 件は正常です`,
            summary: s,
            data,
          };
    }
    case "command": {
      const r = await providers.runCommand(check.command!, (check.timeoutSec ?? 30) * 1000);
      if (!r.ok) return { ...base, status: "unknown", detail: r.error, summary: `${check.label}: 取得失敗` };
      const expect = check.expectExit ?? 0;
      return r.value.code === expect
        ? { ...base, status: "ok", detail: `コマンドが正常終了しました`, summary: `${check.label}: OK` }
        : {
            ...base,
            status: "failing",
            detail: `コマンドが exit ${r.value.code} で終了しました (期待: ${expect}): ${r.value.output.slice(0, 300)}`,
            summary: `${check.label}: exit ${r.value.code}`,
          };
    }
  }
}
