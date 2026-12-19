// ------------------------------------------------------------
// 自己アップデート: 設定で宣言された取得元 URL + SHA-256 のみを受け付ける。
// 手順: 取得 → ハッシュ検証 (不一致は拒否) → 別名配置 (.new-*) → 検証コマンド (任意)
// → 旧バイナリを .prev に保持して切替 → 再起動 (任意) → ヘルスチェック
// → 失敗時は .prev へ戻して再起動。
// リクエストからは URL / ハッシュ / パスを受け付けない (コンポーネント名のみ)。
// 他台への配布も、各台が自台の設定で宣言した取得元から取得する (任意バイナリの押し込み不可)。
// ------------------------------------------------------------
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  SelfUpdateApplyResponse, SelfUpdateDistributeResponse, SelfUpdateStatusResponse,
} from "../shared/types";
import type { PortalConfig, UpdateComponentConfig } from "./config";
import { HttpError } from "./errors";
import { runCommand, spawnDetachedShell, type RunResult } from "./exec";
import { runHealthCheck, type HealthDeps } from "./health";
import { isSelfPeer, peerUrl } from "./peers";

export const UPDATE_MAX_BYTES = 200 * 1024 * 1024;

export interface SelfUpdateDeps extends HealthDeps {
  fetchFn?: typeof fetch;
  runFn?: (cmd: string[], opts: { timeoutMs?: number; cwd?: string }) => Promise<RunResult>;
  // -----------------------------------------------------------
  // 再起動を切り離して実行する (自プロセスが再起動対象の場合)。
  // -----------------------------------------------------------
  spawnDetached?: (command: string) => void;
  // ------------------------------------------------------------
  // 自分自身の実行ファイルパス (再起動で自プロセスが死ぬかの判定)。
  // ------------------------------------------------------------
  selfPath?: string;
}

export function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function componentInfo(c: UpdateComponentConfig) {
  return {
    name: c.name,
    version: c.version ?? null,
    url: c.url,
    sha256: c.sha256,
    installPath: c.installPath,
    installed: existsSync(c.installPath),
    hasPrev: existsSync(c.installPath + ".prev"),
    hasRestartCmd: Boolean(c.restartCmd),
    hasHealthCheck: Boolean(c.healthUrl || c.healthCmd),
  };
}

export class SelfUpdater {
  constructor(private config: PortalConfig, private deps: SelfUpdateDeps = {}) {}

  status(): SelfUpdateStatusResponse {
    return {
      enabled: this.config.features.selfUpdate,
      components: this.config.updateComponents.map(componentInfo),
    };
  }

  private component(name: string): UpdateComponentConfig {
    const c = this.config.updateComponents.find((x) => x.name === name);
    if (!c) throw new HttpError(400, `対象外のコンポーネントです: ${name}`);
    return c;
  }

  private async download(c: UpdateComponentConfig): Promise<Buffer> {
    const fetchFn = this.deps.fetchFn ?? fetch;
    const res = await fetchFn(c.url, { signal: AbortSignal.timeout(120_000), redirect: "follow" });
    if (!res.ok) throw new HttpError(502, `取得に失敗しました: HTTP ${res.status} (${c.url})`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > UPDATE_MAX_BYTES) throw new HttpError(502, "取得物が大きすぎます");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new HttpError(502, "取得物が空です");
    if (buf.length > UPDATE_MAX_BYTES) throw new HttpError(502, "取得物が大きすぎます");
    const actual = sha256Hex(buf);
    if (actual !== c.sha256) {
      // ---------------------------------------------------------
      // ハッシュ不一致は切替前に必ず拒否する (配置先には触れない)
      // ---------------------------------------------------------
      throw new HttpError(400,
        `SHA-256 が一致しません (期待 ${c.sha256.slice(0, 16)}… / 実際 ${actual.slice(0, 16)}…)`);
    }
    return buf;
  }

  private async restart(c: UpdateComponentConfig): Promise<void> {
    if (!c.restartCmd) return;
    const runFn = this.deps.runFn ?? runCommand;
    const res = await runFn(["sh", "-c", c.restartCmd], { timeoutMs: 60_000 });
    if (!res.ok) {
      throw new HttpError(500,
        `再起動コマンドが失敗しました: ${(res.stderr || res.stdout).trim().slice(-300)}`);
    }
  }

  private health(c: UpdateComponentConfig) {
    return runHealthCheck({
      url: c.healthUrl, cmd: c.healthCmd, timeoutMs: c.healthTimeoutMs, retries: 5,
    }, this.deps);
  }

  // --------------------------------
  // 自台のコンポーネントを更新する。
  // --------------------------------
  async apply(name: string): Promise<SelfUpdateApplyResponse> {
    const c = this.component(name);
    const host = this.config.name;
    const buf = await this.download(c);
    mkdirSync(dirname(c.installPath), { recursive: true });
    const staging = `${c.installPath}.new-${randomUUID()}`;
    const prev = c.installPath + ".prev";
    let switched = false;
    try {
      writeFileSync(staging, buf, { mode: 0o755 });
      chmodSync(staging, 0o755);
      if (c.verifyCmd) {
        const runFn = this.deps.runFn ?? runCommand;
        const cmd = c.verifyCmd.replaceAll("{path}", staging);
        const res = await runFn(["sh", "-c", cmd], { timeoutMs: 30_000 });
        if (!res.ok) {
          throw new HttpError(400,
            `切替前検証に失敗しました: ${(res.stderr || res.stdout).trim().slice(-300)}`);
        }
      }
      const hadPrevBinary = existsSync(c.installPath);
      // -------------------------------
      // 旧バイナリ保持 (ロールバック用)
      // -------------------------------
      if (hadPrevBinary) copyFileSync(c.installPath, prev);
      // ----------------------------------
      // 同一ファイルシステム内の原子的切替
      // ----------------------------------
      renameSync(staging, c.installPath);
      switched = true;

      const isSelf = (this.deps.selfPath ?? process.execPath) === c.installPath;
      if (isSelf && c.restartCmd) {
        // ------------------------------------------------------------
        // 自プロセスの再起動では応答もヘルスチェックも継続できないため、
        // 切り離した補助スクリプトに 再起動→ヘルス→失敗時戻し を委ねる。
        // ------------------------------------------------------------
        const spawn = this.deps.spawnDetached ?? spawnDetachedShell;
        spawn(buildDeferredScript(c));
        return {
          ok: true, component: c.name, host, sha256: c.sha256,
          prevKept: hadPrevBinary,
          health: { configured: Boolean(c.healthUrl || c.healthCmd), ok: true, detail: "再起動後に補助スクリプトが確認します", attempts: 0, durationMs: 0 },
          rolledBack: false, deferred: true,
          note: "切替済み。再起動とヘルスチェック (失敗時は .prev へ自動復元) を実行中です",
        };
      }

      await this.restart(c);
      const health = await this.health(c);
      if (health.configured && !health.ok) {
        if (hadPrevBinary && existsSync(prev)) {
          renameSync(prev, c.installPath);
          await this.restart(c).catch(() => undefined);
          return {
            ok: false, component: c.name, host, sha256: c.sha256,
            prevKept: false, health, rolledBack: true, deferred: false,
            note: `ヘルスチェック失敗のため旧バイナリへ戻しました (${health.detail})`,
            error: health.detail,
          };
        }
        return {
          ok: false, component: c.name, host, sha256: c.sha256,
          prevKept: false, health, rolledBack: false, deferred: false,
          note: "ヘルスチェック失敗 (旧バイナリが無いため戻せません)",
          error: health.detail,
        };
      }
      return {
        ok: true, component: c.name, host, sha256: c.sha256,
        prevKept: hadPrevBinary, health, rolledBack: false, deferred: false,
        note: hadPrevBinary ? "更新しました (旧バイナリは .prev に保持)" : "新規配置しました",
      };
    } finally {
      if (!switched) rmSync(staging, { force: true });
    }
  }

  // -------------------------------------------------
  // .prev と現行を入れ替えてロールバックする (手動)。
  // -------------------------------------------------
  async rollback(name: string): Promise<SelfUpdateApplyResponse> {
    const c = this.component(name);
    const prev = c.installPath + ".prev";
    if (!existsSync(prev)) throw new HttpError(404, "ロールバック用旧バイナリ (.prev) がありません");
    const tmp = `${c.installPath}.rollback-${randomUUID()}`;
    const hadCurrent = existsSync(c.installPath);
    if (hadCurrent) renameSync(c.installPath, tmp);
    renameSync(prev, c.installPath);
    // ------------------------------
    // 入れ替えなので再度の切替も可能
    // ------------------------------
    if (hadCurrent) renameSync(tmp, prev);
    // ------------------
    // ignore
    // ------------------
    try { chmodSync(c.installPath, 0o755); } catch { }
    const isSelf = (this.deps.selfPath ?? process.execPath) === c.installPath;
    if (isSelf && c.restartCmd) {
      (this.deps.spawnDetached ?? spawnDetachedShell)(buildDeferredScript(c, { rollbackOnly: true }));
      return {
        ok: true, component: c.name, host: this.config.name, sha256: c.sha256,
        prevKept: hadCurrent,
        health: { configured: Boolean(c.healthUrl || c.healthCmd), ok: true, detail: "再起動後に補助スクリプトが確認します", attempts: 0, durationMs: 0 },
        rolledBack: true, deferred: true, note: "旧バイナリへ切替済み。再起動を実行中です",
      };
    }
    await this.restart(c);
    const health = await this.health(c);
    return {
      ok: health.ok, component: c.name, host: this.config.name, sha256: c.sha256,
      prevKept: hadCurrent, health, rolledBack: true, deferred: false,
      note: health.ok ? "旧バイナリへ戻しました" : `旧バイナリへ戻しましたがヘルスチェック失敗: ${health.detail}`,
      ...(health.ok ? {} : { error: health.detail }),
    };
  }

  // ------------------------------------------------------------
  // 指定ホスト群へ配布する (各台が自台設定の取得元から取得する)。
  // ------------------------------------------------------------
  async distribute(
    name: string, hosts: string[], bindIp: string | null, timeoutMs = 180_000,
  ): Promise<SelfUpdateDistributeResponse> {
    // --------------------------------------
    // 自台に宣言が無ければ配布自体を拒否する
    // --------------------------------------
    this.component(name);
    if (!Array.isArray(hosts) || hosts.length === 0) {
      throw new HttpError(400, "対象ホストを1台以上指定してください");
    }
    const fetchFn = this.deps.fetchFn ?? fetch;
    const results = await Promise.all([...new Set(hosts)].map(async (host) => {
      const started = Date.now();
      void started;
      const peer = this.config.peers.find((p) => p.name === host);
      const me = host === this.config.name || (peer ? isSelfPeer(peer, this.config, bindIp) : false);
      if (!me && !peer) {
        return {
          ok: false, component: name, host, sha256: "", prevKept: false,
          health: { configured: false, ok: false, detail: "", attempts: 0, durationMs: 0 },
          rolledBack: false, deferred: false, note: "", me: false,
          error: `対象外のホストです: ${host}`,
        };
      }
      try {
        if (me) return { ...(await this.apply(name)), me: true };
        const res = await fetchFn(`${peerUrl(peer!)}/api/v2/self-update/apply`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Portal-Request": "1" },
          body: JSON.stringify({ component: name, confirm: true }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = (await res.json().catch(() => null)) as
          | (SelfUpdateApplyResponse & { error?: string }) | null;
        if (!res.ok || !data) {
          throw new Error(data?.error ? `HTTP ${res.status}: ${data.error}` : `HTTP ${res.status}`);
        }
        return { ...data, host, me: false };
      } catch (e) {
        return {
          ok: false, component: name, host, sha256: "", prevKept: false,
          health: { configured: false, ok: false, detail: "", attempts: 0, durationMs: 0 },
          rolledBack: false, deferred: false, note: "", me,
          error: e instanceof Error
            ? (e.name === "TimeoutError" ? "タイムアウト" : e.message)
            : String(e),
        };
      }
    }));
    return {
      component: name, results,
      okCount: results.filter((r) => r.ok).length,
      failCount: results.filter((r) => !r.ok).length,
    };
  }
}

const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

// ------------------------------------------------------------
// 自プロセス再起動用の補助スクリプト:
// 再起動 → ヘルスチェック (URL は curl、コマンドはそのまま) を数回試行 →
// 失敗したら .prev へ戻して再起動する。設定宣言値のみを埋め込む。
// ------------------------------------------------------------
export function buildDeferredScript(
  c: UpdateComponentConfig, opts: { rollbackOnly?: boolean } = {},
): string {
  const healthChecks: string[] = [];
  if (c.healthUrl) {
    healthChecks.push(
      `curl -fsS -o /dev/null --max-time ${Math.ceil(c.healthTimeoutMs / 1000)} ${shQuote(c.healthUrl)}`,
    );
  }
  if (c.healthCmd) healthChecks.push(`( ${c.healthCmd} )`);
  const health = healthChecks.length ? healthChecks.join(" && ") : "true";
  const restart = c.restartCmd ?? "true";
  if (opts.rollbackOnly) {
    return `sleep 1; ${restart}`;
  }
  return [
    "sleep 1",
    restart,
    `ok=0; for i in 1 2 3 4 5; do sleep 2; if ${health}; then ok=1; break; fi; done`,
    `if [ "$ok" != 1 ] && [ -f ${shQuote(c.installPath + ".prev")} ]; then ` +
      `mv -f ${shQuote(c.installPath + ".prev")} ${shQuote(c.installPath)}; ${restart}; fi`,
  ].join("; ");
}

export function installedSize(c: UpdateComponentConfig): number | null {
  try { return statSync(c.installPath).size; } catch { return null; }
}
