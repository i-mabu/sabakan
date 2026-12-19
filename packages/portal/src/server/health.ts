// ------------------------------------------------------------
// 反映後ヘルスチェック (URL / コマンド)。デプロイと自己アップデートで共用する。
// 設定宣言者のみが指定できる (リクエストからは受け付けない) ため、
// コマンドは sh -c で実行する。タイムアウトとリトライを必須とする。
// ------------------------------------------------------------
import type { HealthCheckResult } from "../shared/types";
import { runCommand, sleep, type RunResult } from "./exec";

export interface HealthSpec {
  url?: string;
  cmd?: string;
  timeoutMs?: number;
  retries?: number;
  intervalMs?: number;
  cwd?: string;
}

export interface HealthDeps {
  fetchFn?: typeof fetch;
  runFn?: (cmd: string[], opts: { timeoutMs?: number; cwd?: string }) => Promise<RunResult>;
  sleepFn?: (ms: number) => Promise<void>;
}

export async function runHealthCheck(spec: HealthSpec, deps: HealthDeps = {}): Promise<HealthCheckResult> {
  const started = Date.now();
  if (!spec.url && !spec.cmd) {
    return { configured: false, ok: true, detail: "ヘルスチェック未設定", attempts: 0, durationMs: 0 };
  }
  const timeoutMs = Math.max(100, Math.min(300_000, spec.timeoutMs ?? 10_000));
  const retries = Math.max(1, Math.min(20, spec.retries ?? 3));
  const intervalMs = spec.intervalMs ?? 1000;
  const fetchFn = deps.fetchFn ?? fetch;
  const runFn = deps.runFn ?? runCommand;
  const sleepFn = deps.sleepFn ?? sleep;
  let detail = "";
  for (let attempt = 1; attempt <= retries; attempt++) {
    const problems: string[] = [];
    if (spec.url) {
      try {
        const res = await fetchFn(spec.url, {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        });
        // -------------------------------------------------------
        // 3xx は「応答している」とみなす (ログインリダイレクト等)
        // -------------------------------------------------------
        if (res.status < 200 || res.status >= 400) problems.push(`URL ${spec.url} が HTTP ${res.status}`);
        // ------------------
        // ignore
        // ------------------
        try { await res.body?.cancel(); } catch { }
      } catch (e) {
        problems.push(`URL ${spec.url} に接続できません: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (spec.cmd) {
      const res = await runFn(["sh", "-c", spec.cmd], { timeoutMs, cwd: spec.cwd });
      if (!res.ok) {
        problems.push(
          `コマンドが失敗しました (code=${res.code ?? "-"}${res.timedOut ? ", timeout" : ""}): ` +
          (res.stderr || res.stdout).trim().slice(-200),
        );
      }
    }
    if (problems.length === 0) {
      return {
        configured: true, ok: true, detail: "ヘルスチェック成功",
        attempts: attempt, durationMs: Date.now() - started,
      };
    }
    detail = problems.join(" / ");
    if (attempt < retries) await sleepFn(intervalMs);
  }
  return {
    configured: true, ok: false, detail,
    attempts: retries, durationMs: Date.now() - started,
  };
}
