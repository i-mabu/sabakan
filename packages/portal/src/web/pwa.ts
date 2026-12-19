// ------------------------------------------------------------
// PWA: Service Worker 登録 / ホーム画面追加 / Web Push 購読ヘルパー。
// Push と SW は Secure Context (HTTPS または localhost) が必須。
// tailnet 内 HTTP (http://host:8800) では使えないため、UI で制約を明示する。
// ------------------------------------------------------------
import { apiGet, apiPost } from "./api";
import type { PushStatusResponse } from "../shared/types";

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  // -------------------------------------
  // HTTP では登録できない (UI に制約表示)
  // -------------------------------------
  if (!window.isSecureContext) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((e) => {
      console.warn("[portal] Service Worker 登録に失敗しました:", e);
    });
  });
}

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredInstall: BeforeInstallPromptEvent | null = null;
const installListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstall = e as BeforeInstallPromptEvent;
    installListeners.forEach((fn) => fn());
  });
}

export function canInstall(): boolean { return deferredInstall !== null; }
export function onInstallAvailable(fn: () => void): () => void {
  installListeners.add(fn);
  return () => installListeners.delete(fn);
}
export async function promptInstall(): Promise<boolean> {
  if (!deferredInstall) return false;
  await deferredInstall.prompt();
  const choice = await deferredInstall.userChoice;
  deferredInstall = null;
  installListeners.forEach((fn) => fn());
  return choice.outcome === "accepted";
}

export function pushSupport(): { supported: boolean; reason: string } {
  if (!window.isSecureContext) {
    return {
      supported: false,
      reason: "HTTPS (または localhost) でないため Web Push / Service Worker は使えません。" +
        "Tailscale Serve で HTTPS 化してください (README 参照)。",
    };
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return { supported: false, reason: "このブラウザは Web Push に対応していません。" };
  }
  return { supported: true, reason: "" };
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupport().supported) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

// -----------------------------------------------
// opt-in 購読: 通知許可 → 購読 → サーバーへ保存。
// -----------------------------------------------
export async function subscribePush(): Promise<void> {
  const support = pushSupport();
  if (!support.supported) throw new Error(support.reason);
  const status = await apiGet<PushStatusResponse>("/api/v2/push");
  if (!status.enabled || !status.publicKey) {
    throw new Error("この台では Web Push が無効です (features.push を有効化してください)");
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("通知が許可されませんでした");
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(status.publicKey) as BufferSource,
  });
  await apiPost("/api/v2/push/subscribe", { subscription: sub.toJSON() });
}

export async function unsubscribePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await apiPost("/api/v2/push/unsubscribe", { endpoint: sub.endpoint });
  await sub.unsubscribe();
}
