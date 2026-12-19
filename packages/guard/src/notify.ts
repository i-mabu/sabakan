// ------------------------------------------------------------
// Webhook 通知: HTTP ステータス確認・リトライ・永続キュー・ボード PATCH。
// 送信失敗は例外にせず結果として返し、呼び出し側がキューへ積む。
// ------------------------------------------------------------
import type { GuardConfig, QueuedDelivery } from "./types.ts";

export interface SendResult {
  ok: boolean;
  status?: number;
  messageId?: string;
  error?: string;
  retryAfterMs?: number;
}

export type FetchFn = typeof fetch;
export type SleepFn = (ms: number) => Promise<void>;
export const realSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`);
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

export interface AdminMessage {
  title: string;
  lines: string[];
  severity: "critical" | "warning" | "ok" | "unknown";
}

const COLORS = { critical: 0xe74c3c, warning: 0xe67e22, ok: 0x2ecc71, unknown: 0x95a5a6 };

export function buildAdminPayload(cfg: GuardConfig, msg: AdminMessage): string {
  if (cfg.notify.type === "generic") {
    return JSON.stringify({
      host: cfg.name,
      title: msg.title,
      severity: msg.severity,
      lines: msg.lines,
      at: new Date().toISOString(),
    });
  }
  return JSON.stringify({
    username: cfg.notify.templates.username,
    embeds: [
      {
        title: truncate(msg.title, 256),
        description: truncate(msg.lines.join("\n"), 4096),
        color: COLORS[msg.severity],
        footer: { text: `sabakan @ ${cfg.name}` },
        timestamp: new Date().toISOString(),
      },
    ],
  });
}

export function buildBoardPayload(cfg: GuardConfig, lines: string[], severity: AdminMessage["severity"]): string {
  return JSON.stringify({
    username: cfg.notify.templates.username,
    embeds: [
      {
        title: truncate(renderTemplate(cfg.notify.templates.boardTitle, { host: cfg.name }), 256),
        description: truncate(lines.join("\n"), 4096),
        color: COLORS[severity],
        footer: { text: `最終確認: ${new Date().toLocaleString("ja-JP")}` },
        timestamp: new Date().toISOString(),
      },
    ],
  });
}

export function buildPublicPayload(cfg: GuardConfig, content: string): string {
  // ---------------------------------------------------------
  // 利用者向けお知らせは Discord Webhook の平文投稿を想定する
  // ---------------------------------------------------------
  return JSON.stringify({ content: truncate(content, 2000) });
}

export class Notifier {
  constructor(
    private fetchFn: FetchFn = fetch,
    private sleep: SleepFn = realSleep,
    private timeoutMs = 10_000,
  ) {}

  // ------------------------------------------------------------
  // 1回だけ送る。HTTP エラーは ok:false (429 は retryAfterMs 付き)
  // ------------------------------------------------------------
  async sendOnce(url: string, method: "POST" | "PATCH", body: string): Promise<SendResult> {
    try {
      const res = await this.fetchFn(url, {
        method,
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text().catch(() => "");
      if (res.status === 429) {
        let retryAfterMs = 1000;
        try {
          const j = JSON.parse(text) as { retry_after?: number };
          if (typeof j.retry_after === "number") retryAfterMs = Math.ceil(j.retry_after * 1000);
        } catch {
          const h = res.headers.get("retry-after");
          if (h) retryAfterMs = Number(h) * 1000 || 1000;
        }
        return { ok: false, status: 429, error: "rate limited (429)", retryAfterMs };
      }
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      let messageId: string | undefined;
      try {
        const j = JSON.parse(text) as { id?: string };
        if (typeof j.id === "string") messageId = j.id;
      } catch {
        // ------------------
        // 204 等で本文なし
        // ------------------
      }
      return { ok: true, status: res.status, messageId };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  // ------------------------------------------------------------
  // その場で最大 attempts 回までリトライする (指数バックオフ + 429 の指示尊重)
  // ------------------------------------------------------------
  async sendWithRetry(
    url: string,
    method: "POST" | "PATCH",
    body: string,
    attempts = 3,
  ): Promise<SendResult> {
    let last: SendResult = { ok: false, error: "not attempted" };
    for (let i = 0; i < attempts; i++) {
      last = await this.sendOnce(url, method, body);
      if (last.ok) return last;
      // ----------------------------------
      // 4xx (429以外) は再送しても直らない
      // ----------------------------------
      if (last.status !== undefined && last.status >= 400 && last.status < 500 && last.status !== 429)
        return last;
      if (i < attempts - 1) await this.sleep(last.retryAfterMs ?? Math.min(8000, 500 * 2 ** i));
    }
    return last;
  }
}

const QUEUE_MAX_AGE_MS = 24 * 3600 * 1000;
const QUEUE_MAX_ATTEMPTS = 20;
const QUEUE_MAX_ITEMS = 100;

// -----------------------------------------------------------
// 失敗した配送をキューへ積む (上限超過分は古いものから捨てる)
// -----------------------------------------------------------
export function enqueue(queue: QueuedDelivery[], item: Omit<QueuedDelivery, "id" | "attempts">): void {
  queue.push({ ...item, id: `${item.createdAt}-${Math.random().toString(36).slice(2, 8)}`, attempts: 0 });
  while (queue.length > QUEUE_MAX_ITEMS) queue.shift();
}

// ------------------------------------------------------------
// キュー内の期限到来分を再送する。
// ボード配送は最新化のため、成功時に messageId を返して呼び出し側が状態へ反映する。
// ------------------------------------------------------------
export async function flushQueue(
  queue: QueuedDelivery[],
  notifier: Notifier,
  now: number,
  log: (msg: string) => void,
): Promise<{ boardMessageId?: string }> {
  let boardMessageId: string | undefined;
  const remaining: QueuedDelivery[] = [];
  for (const item of queue) {
    if (now - item.createdAt > QUEUE_MAX_AGE_MS || item.attempts >= QUEUE_MAX_ATTEMPTS) {
      log(`通知キュー: 期限切れのため破棄します (${item.kind}, attempts=${item.attempts})`);
      continue;
    }
    if (item.nextAttemptAt > now) {
      remaining.push(item);
      continue;
    }
    const r = await notifier.sendOnce(item.url, item.method, item.body);
    if (r.ok) {
      if (item.kind === "board" && r.messageId) boardMessageId = r.messageId;
      log(`通知キュー: 再送に成功しました (${item.kind})`);
      continue;
    }
    item.attempts += 1;
    item.nextAttemptAt = now + (r.retryAfterMs ?? Math.min(3600_000, 60_000 * 2 ** Math.min(item.attempts, 6)));
    log(`通知キュー: 再送失敗 (${item.kind}): ${r.error}`);
    remaining.push(item);
  }
  queue.length = 0;
  queue.push(...remaining);
  return { boardMessageId };
}
