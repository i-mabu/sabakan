// ------------------------------------------------------------
// 全台一括操作: 自台はローカル実行、他台はピア API 経由で実行し結果を一覧化する。
// - 対象ホストは設定済み peers + 自台の範囲内でのみ受け付ける (任意 URL は不可)。
// - ピア側でも通常の CSRF/Origin ガードと features ゲートが効く
// (サーバー間リクエストには X-Portal-Request を付け、Origin は付けない)。
// - 部分失敗は台ごとに error として返し、全体は失敗にしない。
// ------------------------------------------------------------
import type { BulkHostResult, BulkOperation, BulkResponse, UpdatesResponse } from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { isSelfPeer, peerUrl } from "./peers";

export interface BulkDeps {
  fetchFn?: typeof fetch;
  // --------------------------------------------------------
  // 自台での実行 (http 層が updates / services へ配線する)。
  // --------------------------------------------------------
  local: (op: BulkOperation) => Promise<unknown>;
  bindIp?: () => string | null;
}

export function validateBulkOperation(raw: unknown): BulkOperation {
  if (typeof raw !== "object" || raw === null) throw new HttpError(400, "operation が必要です");
  const op = raw as Record<string, unknown>;
  if (op.type === "updates") return { type: "updates" };
  if (op.type === "service") {
    const kind = op.kind, name = op.name, action = op.action;
    if (kind !== "systemd" && kind !== "pm2") throw new HttpError(400, "kind は systemd / pm2 が必要です");
    if (typeof name !== "string" || !name.trim() || /[\s/\\]/.test(name)) {
      throw new HttpError(400, "サービス名が不正です");
    }
    if (action !== "start" && action !== "stop" && action !== "restart") {
      throw new HttpError(400, "action は start / stop / restart が必要です");
    }
    return { type: "service", kind, name: name.trim(), action };
  }
  throw new HttpError(400, "不明な operation です (updates / service)");
}

function summarize(op: BulkOperation, data: unknown): string {
  if (op.type === "updates") {
    const u = data as Partial<UpdatesResponse>;
    if (u.available === false) return "apt なし (更新確認不可)";
    return `更新 ${u.count ?? 0} 件${u.rebootRequired ? " / 再起動必要" : ""}`;
  }
  const note = (data as { note?: string } | null)?.note;
  return note ? `完了 (${note})` : "完了";
}

export async function runBulk(
  config: PortalConfig,
  op: BulkOperation,
  hosts: string[],
  opts: { timeoutMs?: number } & BulkDeps,
): Promise<BulkResponse> {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    throw new HttpError(400, "対象ホストを1台以上指定してください");
  }
  const timeoutMs = Math.max(1000, Math.min(180_000, opts.timeoutMs ?? 60_000));
  const fetchFn = opts.fetchFn ?? fetch;
  const bindIp = opts.bindIp?.() ?? null;

  // ----------------------------------------------------
  // 対象解決: 自台名 or peers の名前のみ。重複は除去する
  // ----------------------------------------------------
  const targets: { name: string; me: boolean; base: string | null }[] = [];
  for (const host of [...new Set(hosts)]) {
    if (host === config.name) {
      targets.push({ name: host, me: true, base: null });
      continue;
    }
    const peer = config.peers.find((p) => p.name === host);
    if (!peer) throw new HttpError(400, `対象外のホストです: ${host}`);
    if (isSelfPeer(peer, config, bindIp)) targets.push({ name: host, me: true, base: null });
    else targets.push({ name: host, me: false, base: peerUrl(peer) });
  }

  const runOne = async (t: (typeof targets)[number]): Promise<BulkHostResult> => {
    const started = Date.now();
    try {
      let data: unknown;
      if (t.me) {
        data = await Promise.race([
          opts.local(op),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("タイムアウト")), timeoutMs)),
        ]);
      } else if (op.type === "updates") {
        const res = await fetchFn(`${t.base}/api/v2/updates`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        data = await readPeerJson(res);
      } else {
        const res = await fetchFn(`${t.base}/api/v2/services/action`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Portal-Request": "1" },
          body: JSON.stringify({ kind: op.kind, name: op.name, action: op.action }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        data = await readPeerJson(res);
      }
      return {
        host: t.name, me: t.me, ok: true,
        durationMs: Date.now() - started, summary: summarize(op, data), data,
      };
    } catch (e) {
      return {
        host: t.name, me: t.me, ok: false,
        durationMs: Date.now() - started, summary: "失敗",
        error: e instanceof Error
          ? (e.name === "TimeoutError" ? "タイムアウト" : e.message)
          : String(e),
      };
    }
  };

  const results = await Promise.all(targets.map(runOne));
  return {
    operation: op, results,
    okCount: results.filter((r) => r.ok).length,
    failCount: results.filter((r) => !r.ok).length,
    checkedAt: Date.now(),
  };
}

async function readPeerJson(res: Response): Promise<unknown> {
  let data: unknown = null;
  // -------------------------
  // JSON でなければ下でエラー
  // -------------------------
  try { data = await res.json(); } catch { }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error;
    throw new Error(msg ? `HTTP ${res.status}: ${msg}` : `HTTP ${res.status}`);
  }
  return data;
}
