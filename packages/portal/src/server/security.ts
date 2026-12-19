// ------------------------------------------------------------
// セキュリティ判定の集約モジュール (P0 解消)。
// 将来、外部の自己監視（任意連携）と連携できるよう、判定はすべて純粋関数として分離してある。
// 外部側の仕様はここでは推測実装しない (連携点はこの関数群の差し替え)。
// ------------------------------------------------------------

export interface HostContext {
  // ---------------------
  // 実際にバインドした IP
  // ---------------------
  bindIp: string | null;
  // ------------------
  // 設定上の台名
  // ------------------
  configName: string;
  // --------------------------------------------
  // 追加許可ホスト (完全一致 or "*.example.com")
  // --------------------------------------------
  allowedHosts: string[];
}

export interface TailscaleUser { login: string; name: string; source: "tailscale-serve" }

export interface SecurityResult { ok: boolean; status: number; error: string }
const OK: SecurityResult = { ok: true, status: 200, error: "" };
const deny = (error: string): SecurityResult => ({ ok: false, status: 403, error });

// ------------------------------------------------------------
// Host ヘッダ / Origin のホスト部分を正規化する (ポート・括弧・末尾ドット除去、小文字化)。
// ------------------------------------------------------------
export function normalizeHostname(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let h = raw.trim().toLowerCase();
  if (!h) return null;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end < 0) return null;
    h = h.slice(1, end);
  } else {
    const colon = h.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(h.slice(colon + 1))) h = h.slice(0, colon);
  }
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (!h || /[\s/@\\]/.test(h)) return null;
  return h;
}

export function isAllowedHostname(hostname: string | null, ctx: HostContext): boolean {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
  if (ctx.bindIp && hostname === ctx.bindIp.toLowerCase()) return true;
  if (hostname === ctx.configName.toLowerCase()) return true;
  // ------------------------------------------
  // Tailscale MagicDNS / Serve 経由 (*.ts.net)
  // ------------------------------------------
  if (hostname.endsWith(".ts.net") && hostname.length > ".ts.net".length) return true;
  for (const entry of ctx.allowedHosts) {
    const e = entry.trim().toLowerCase();
    if (!e) continue;
    if (e.startsWith("*.")) {
      if (hostname.endsWith(e.slice(1)) && hostname.length > e.length - 1) return true;
    } else if (hostname === e) return true;
  }
  return false;
}

// -------------------------------------------
// DNS リバインディング対策: Host 許可リスト。
// -------------------------------------------
export function checkHost(headers: Headers, ctx: HostContext): SecurityResult {
  const host = normalizeHostname(headers.get("host"));
  if (!isAllowedHostname(host, ctx)) return deny("許可されていない Host です");
  return OK;
}

// ------------------------------------------------------------
// Origin チェック: ヘッダがあれば、そのホストが許可リストに含まれる場合のみ許可。
// ポートは問わない (8801 並行起動・Tailscale Serve https に対応)。
// これにより悪意ある Web ページからの WS 接続 / POST (CSRF) を塞ぐ。
// ------------------------------------------------------------
export function checkOrigin(headers: Headers, ctx: HostContext): SecurityResult {
  const origin = headers.get("origin");
  if (!origin) return OK;
  let hostname: string | null = null;
  try {
    hostname = normalizeHostname(new URL(origin).hostname);
  } catch {
    return deny("不正な Origin です");
  }
  if (!isAllowedHostname(hostname, ctx)) return deny("許可されていない Origin です");
  return OK;
}

// ------------------------------------------------------------
// 状態変更 POST はカスタムヘッダ必須 (単純リクエストによる CSRF 防止)。
// ------------------------------------------------------------
export function checkCsrf(headers: Headers): SecurityResult {
  if (headers.get("x-portal-request") !== "1") return deny("X-Portal-Request ヘッダが必要です");
  return OK;
}

// --------------------------------------------------
// Tailscale Serve が付与する identity ヘッダを読む。
// --------------------------------------------------
export function getTailscaleUser(headers: Headers): TailscaleUser | null {
  const login = headers.get("tailscale-user-login");
  if (!login) return null;
  return { login, name: headers.get("tailscale-user-name") ?? login, source: "tailscale-serve" };
}

// ------------------------------------------------------------
// allowedUsers が非空で identity ヘッダがあり、リスト外なら拒否。
// ヘッダ無し (tailnet 内からの直接アクセス) は許可して現行運用を壊さない。
// ------------------------------------------------------------
export function checkAllowedUser(headers: Headers, allowedUsers: string[]): SecurityResult {
  if (allowedUsers.length === 0) return OK;
  const user = getTailscaleUser(headers);
  if (!user) return OK;
  if (!allowedUsers.includes(user.login)) return deny("許可されていないユーザーです");
  return OK;
}

// ------------------------------------------------------------
// 監査ログ用 actor: Tailscale login があればそれ、無ければ送信元 IP。
// ------------------------------------------------------------
export function actorOf(headers: Headers, remoteIp: string | null): string {
  return getTailscaleUser(headers)?.login ?? remoteIp ?? "unknown";
}

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  // ------------------------------------------------------------
  // xterm がインライン style を使うため style-src のみ 'unsafe-inline' を許可する
  // ------------------------------------------------------------
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; " +
    "worker-src 'self'; manifest-src 'self'",
};

export function applySecurityHeaders(headers: Headers): Headers {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  return headers;
}
