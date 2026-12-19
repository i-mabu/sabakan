// ------------------------------------------------------------
// Web Push (VAPID + RFC 8291 aes128gcm)。外部依存なしで WebCrypto のみで実装する。
// - VAPID 鍵は各台ローカル生成。秘密鍵は環境変数 (SABAKAN_PORTAL_VAPID_PRIVATE_KEY /
// SABAKAN_PORTAL_VAPID_PUBLIC_KEY) か dataDir/vapid.json (0600) のみに置き、API では返さない。
// - 購読は features.push の opt-in 時のみ受け付ける。購読先は sqlite に保存する。
// - ブラウザ側は Secure Context (HTTPS / localhost) が必須。詳細は README 参照。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PushStatusResponse } from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";

export interface PushSubscriptionKeys { p256dh: string; auth: string }
export interface PushSubscription { endpoint: string; keys: PushSubscriptionKeys }

export const b64urlEncode = (buf: Uint8Array): string =>
  Buffer.from(buf).toString("base64url");
export function b64urlDecode(s: string): Buffer {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(s)) throw new HttpError(400, "base64url 形式が不正です");
  return Buffer.from(s, "base64url");
}

// ---------------------------------------------------
// 購読オブジェクトを検証して正規化する (不正は 400)。
// ---------------------------------------------------
export function validateSubscription(raw: unknown): PushSubscription {
  if (typeof raw !== "object" || raw === null) throw new HttpError(400, "購読情報が必要です");
  const sub = raw as Record<string, unknown>;
  const endpoint = sub.endpoint;
  if (typeof endpoint !== "string" || !endpoint) throw new HttpError(400, "endpoint が必要です");
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new HttpError(400, "endpoint が URL として不正です"); }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new HttpError(400, "endpoint は https が必要です");
  }
  const keys = sub.keys as Record<string, unknown> | undefined;
  if (!keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    throw new HttpError(400, "keys.p256dh / keys.auth が必要です");
  }
  const p256dh = b64urlDecode(keys.p256dh);
  if (p256dh.length !== 65 || p256dh[0] !== 0x04) {
    throw new HttpError(400, "keys.p256dh は非圧縮 P-256 公開鍵 (65 バイト) が必要です");
  }
  const auth = b64urlDecode(keys.auth);
  if (auth.length < 16) throw new HttpError(400, "keys.auth は 16 バイト以上が必要です");
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

// ------------------
// VAPID 鍵
// ------------------

// ------------------------------
// base64url (公開=65B, 秘密=32B)
// ------------------------------
export interface VapidKeys { publicKey: string; privateKey: string }

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  ) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!jwk.d) throw new Error("VAPID 鍵生成に失敗しました");
  return { publicKey: b64urlEncode(pubRaw), privateKey: jwk.d };
}

function checkVapidKeys(keys: VapidKeys): VapidKeys {
  const pub = b64urlDecode(keys.publicKey);
  const priv = b64urlDecode(keys.privateKey);
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error("VAPID 公開鍵が不正です (65 バイト非圧縮 P-256)");
  if (priv.length !== 32) throw new Error("VAPID 秘密鍵が不正です (32 バイト)");
  return keys;
}

async function importVapidPrivate(keys: VapidKeys): Promise<CryptoKey> {
  const pub = b64urlDecode(keys.publicKey);
  return crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256",
    x: b64urlEncode(pub.subarray(1, 33)),
    y: b64urlEncode(pub.subarray(33, 65)),
    d: keys.privateKey,
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

// ---------------------------------------------------------
// VAPID JWT (ES256) を作る。aud は購読 endpoint の origin。
// ---------------------------------------------------------
export async function vapidJwt(keys: VapidKeys, audience: string, subject: string): Promise<string> {
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })));
  const signingInput = `${header}.${payload}`;
  const key = await importVapidPrivate(keys);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signingInput),
  );
  return `${signingInput}.${b64urlEncode(new Uint8Array(sig))}`;
}

// -------------------------------------
// RFC 8291 ペイロード暗号化 (aes128gcm)
// -------------------------------------

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
    key, len * 8,
  );
  return new Uint8Array(bits);
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};

export async function encryptPushPayload(
  payload: Uint8Array, sub: PushSubscription,
): Promise<Uint8Array> {
  const uaPublic = b64urlDecode(sub.keys.p256dh);
  const authSecret = b64urlDecode(sub.keys.auth);
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"],
  ) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const uaKey = await crypto.subtle.importKey(
    "raw", uaPublic as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, [],
  );
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey }, ephemeral.privateKey, 256,
  ));
  const keyInfo = concat(
    Buffer.from("WebPush: info\0"), uaPublic, asPublic,
  );
  const ikm = await hkdf(shared, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  // ---------------------------------------------
  // 最終レコードの区切り 0x02 を付ける (RFC 8188)
  // ---------------------------------------------
  const plaintext = concat(payload, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource }, aesKey, plaintext as BufferSource,
  ));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

// ------------------
// 購読ストア + 送信
// ------------------

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class PushManager {
  private keys: VapidKeys | null = null;
  private keysPromise: Promise<VapidKeys> | null = null;

  constructor(
    private config: PortalConfig,
    private db: Database,
    private fetchFn: FetchFn = fetch,
    private env: Record<string, string | undefined> = process.env,
  ) {}

  private async ensureKeys(): Promise<VapidKeys> {
    if (this.keys) return this.keys;
    this.keysPromise ??= (async () => {
      const envPub = (this.env.SABAKAN_PORTAL_VAPID_PUBLIC_KEY ?? this.env.PORTAL_VAPID_PUBLIC_KEY)?.trim();
      const envPriv = (this.env.SABAKAN_PORTAL_VAPID_PRIVATE_KEY ?? this.env.PORTAL_VAPID_PRIVATE_KEY)?.trim();
      if (envPub || envPriv) {
        if (!envPub || !envPriv) {
          throw new Error("SABAKAN_PORTAL_VAPID_PUBLIC_KEY と SABAKAN_PORTAL_VAPID_PRIVATE_KEY は両方必要です");
        }
        this.keys = checkVapidKeys({ publicKey: envPub, privateKey: envPriv });
        return this.keys;
      }
      const keyPath = join(this.config.dataDir, "vapid.json");
      if (existsSync(keyPath)) {
        const parsed = JSON.parse(readFileSync(keyPath, "utf-8")) as VapidKeys;
        this.keys = checkVapidKeys(parsed);
        return this.keys;
      }
      const generated = await generateVapidKeys();
      mkdirSync(this.config.dataDir, { recursive: true });
      writeFileSync(keyPath, JSON.stringify(generated, null, 1), { mode: 0o600 });
      // ------------------
      // ignore
      // ------------------
      try { chmodSync(keyPath, 0o600); } catch { }
      this.keys = generated;
      return generated;
    })();
    return this.keysPromise;
  }

  count(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM push_subscriptions").get() as { n: number };
    return row.n;
  }

  async status(): Promise<PushStatusResponse> {
    const enabled = this.config.features.push;
    return {
      enabled,
      publicKey: enabled ? (await this.ensureKeys()).publicKey : null,
      subscriptions: this.count(),
      subject: this.config.pushSubject,
    };
  }

  async subscribe(raw: unknown): Promise<number> {
    const sub = validateSubscription(raw);
    // ------------------------------------------
    // 鍵が用意できない状態で購読だけ受け付けない
    // ------------------------------------------
    await this.ensureKeys();
    this.db.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`,
    ).run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, Date.now());
    return this.count();
  }

  unsubscribe(endpoint: unknown): number {
    if (typeof endpoint !== "string" || !endpoint) throw new HttpError(400, "endpoint が必要です");
    this.db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    return this.count();
  }

  private list(): PushSubscription[] {
    const rows = this.db.query(
      "SELECT endpoint, p256dh, auth FROM push_subscriptions",
    ).all() as { endpoint: string; p256dh: string; auth: string }[];
    return rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  }

  // -----------------------------------------------------
  // 全購読へ送信する。失効 (404/410) した購読は削除する。
  // -----------------------------------------------------
  async send(payload: { title: string; body: string; url?: string }): Promise<{ sent: number; failed: number }> {
    if (!this.config.features.push) return { sent: 0, failed: 0 };
    const subs = this.list();
    if (subs.length === 0) return { sent: 0, failed: 0 };
    const keys = await this.ensureKeys();
    const body = Buffer.from(JSON.stringify(payload));
    let sent = 0, failed = 0;
    await Promise.all(subs.map(async (sub) => {
      try {
        const audience = new URL(sub.endpoint).origin;
        const jwt = await vapidJwt(keys, audience, this.config.pushSubject);
        const encrypted = await encryptPushPayload(body, sub);
        const res = await this.fetchFn(sub.endpoint, {
          method: "POST",
          headers: {
            Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: "86400",
            Urgency: "normal",
          },
          body: encrypted as BodyInit,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404 || res.status === 410) {
          this.db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(sub.endpoint);
          failed++;
        } else if (res.ok || res.status === 201) {
          sent++;
        } else {
          failed++;
        }
      } catch (e) {
        failed++;
        console.error("[portal] push send failed:", e instanceof Error ? e.message : e);
      }
    }));
    return { sent, failed };
  }
}
