import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  AlertRecord,
  Meta,
  PeersResponse,
  ServicesResponse,
  SystemStatus,
} from "../shared/types";
import { apiGet, errMsg } from "./api";

export type ThemeChoice = "dark" | "light" | "system";
export type SseState = "connecting" | "connected" | "disconnected";
export type ToastKind = "info" | "success" | "error" | "warn";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** 💡 指定すると、この文字列をタイプしないと実行できない */
  typeToConfirm?: string;
}

interface PortalContextValue {
  meta: Meta | null;
  status: SystemStatus | null;
  services: ServicesResponse | null;
  peers: PeersResponse | null;
  sse: SseState;
  lastUpdated: number | null;
  loadError: string | null;
  theme: ThemeChoice;
  resolvedTheme: "dark" | "light";
  setTheme: (t: ThemeChoice) => void;
  toast: (message: string, kind?: ToastKind) => void;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  refreshServices: () => Promise<void>;
  refreshPeers: () => Promise<void>;
  refreshStatus: () => Promise<void>;
}

const Ctx = createContext<PortalContextValue | null>(null);

export function usePortal(): PortalContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("usePortal must be used within PortalProvider");
  return v;
}

const THEME_KEY = "sabakan-theme";

function initialTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "dark" || v === "light" || v === "system") return v;
  } catch {
    /* 💡 ignore */
  }
  return "system";
}

export function PortalProvider({ children }: { children: ReactNode }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [services, setServices] = useState<ServicesResponse | null>(null);
  const [peers, setPeers] = useState<PeersResponse | null>(null);
  const [sse, setSse] = useState<SseState>("connecting");
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [theme, setThemeState] = useState<ThemeChoice>(initialTheme);
  const [systemDark, setSystemDark] = useState<boolean>(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmOptions | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const confirmResolver = useRef<((v: boolean) => void) | null>(null);
  const toastId = useRef(0);

  const resolvedTheme: "dark" | "light" =
    theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);

  const setTheme = useCallback((t: ThemeChoice) => {
    setThemeState(t);
    try {
      localStorage.setItem(THEME_KEY, t);
    } catch {
      /* 💡 ignore */
    }
  }, []);

  const toast = useCallback((message: string, kind: ToastKind = "info") => {
    const id = ++toastId.current;
    setToasts((prev) => [...prev.slice(-5), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 6000);
  }, []);

  const confirm = useCallback((opts: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      confirmResolver.current = resolve;
      setConfirmText("");
      setConfirmState(opts);
    });
  }, []);

  const closeConfirm = useCallback((result: boolean) => {
    setConfirmState(null);
    confirmResolver.current?.(result);
    confirmResolver.current = null;
  }, []);

  const refreshStatus = useCallback(async () => {
    const s = await apiGet<SystemStatus>("/api/v2/status");
    setStatus(s);
    setLastUpdated(Date.now());
  }, []);

  const refreshServices = useCallback(async () => {
    const s = await apiGet<ServicesResponse>("/api/v2/services");
    setServices(s);
    setLastUpdated(Date.now());
  }, []);

  const refreshPeers = useCallback(async () => {
    const p = await apiGet<PeersResponse>("/api/v2/peers");
    setPeers(p);
    setLastUpdated(Date.now());
  }, []);

  // 💡 初回 REST 取得
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const results = await Promise.allSettled([
        apiGet<Meta>("/api/v2/meta"),
        apiGet<SystemStatus>("/api/v2/status"),
        apiGet<ServicesResponse>("/api/v2/services"),
        apiGet<PeersResponse>("/api/v2/peers"),
      ]);
      if (cancelled) return;
      const [m, s, svc, p] = results;
      if (m.status === "fulfilled") setMeta(m.value);
      if (s.status === "fulfilled") setStatus(s.value);
      if (svc.status === "fulfilled") setServices(svc.value);
      if (p.status === "fulfilled") setPeers(p.value);
      if (results.some((r) => r.status === "fulfilled")) setLastUpdated(Date.now());
      const failed = results.filter((r) => r.status === "rejected");
      if (failed.length === results.length) {
        setLoadError(errMsg((failed[0] as PromiseRejectedResult).reason));
      } else if (m.status === "rejected") {
        setLoadError(`メタ情報の取得に失敗しました: ${errMsg(m.reason)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 🌐 SSE（タブ非表示時は閉じ、表示で再開。切断時は自動再接続）
  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: number | undefined;
    let disposed = false;
    let backoff = 1000;

    const parse = <T,>(e: MessageEvent): T | null => {
      try {
        return JSON.parse(e.data as string) as T;
      } catch {
        return null;
      }
    };

    const connect = () => {
      if (disposed || document.visibilityState !== "visible") return;
      setSse((prev) => (prev === "connected" ? prev : "connecting"));
      es = new EventSource("/api/v2/events");
      es.onopen = () => {
        backoff = 1000;
        setSse("connected");
      };
      es.addEventListener("hello", () => {
        backoff = 1000;
        setSse("connected");
        setLastUpdated(Date.now());
      });
      es.addEventListener("status", (e) => {
        const data = parse<SystemStatus>(e as MessageEvent);
        if (data) {
          setStatus(data);
          setLastUpdated(Date.now());
          setSse("connected");
        }
      });
      es.addEventListener("services", (e) => {
        const data = parse<ServicesResponse>(e as MessageEvent);
        if (data) {
          setServices(data);
          setLastUpdated(Date.now());
        }
      });
      es.addEventListener("peers", (e) => {
        const data = parse<PeersResponse>(e as MessageEvent);
        if (data) {
          setPeers(data);
          setLastUpdated(Date.now());
        }
      });
      es.addEventListener("alert", (e) => {
        const data = parse<AlertRecord>(e as MessageEvent);
        if (data) {
          toast(
            `アラート: ${data.message}`,
            data.level === "crit" ? "error" : data.level === "warn" ? "warn" : "success",
          );
        }
      });
      es.onerror = () => {
        setSse("disconnected");
        // 🌐 EventSource は通常自動再接続する。CLOSED になった場合のみ自前で張り直す
        if (es && es.readyState === EventSource.CLOSED && !disposed) {
          es.close();
          es = null;
          retryTimer = window.setTimeout(connect, backoff);
          backoff = Math.min(backoff * 2, 30000);
        }
      };
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (!es) {
          connect();
          // 🎨 非表示中の取りこぼしを REST で補う
          void refreshStatus().catch(() => undefined);
          void refreshPeers().catch(() => undefined);
        }
      } else {
        es?.close();
        es = null;
        if (retryTimer) window.clearTimeout(retryTimer);
        setSse("disconnected");
      }
    };

    connect();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (retryTimer) window.clearTimeout(retryTimer);
      es?.close();
    };
  }, [toast, refreshStatus, refreshPeers]);

  const confirmReady =
    !confirmState?.typeToConfirm || confirmText === confirmState.typeToConfirm;

  return (
    <Ctx.Provider
      value={{
        meta,
        status,
        services,
        peers,
        sse,
        lastUpdated,
        loadError,
        theme,
        resolvedTheme,
        setTheme,
        toast,
        confirm,
        refreshServices,
        refreshPeers,
        refreshStatus,
      }}
    >
      {children}

      <div className="toasts" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === "error" ? "alert" : "status"}>
            <span>{t.message}</span>
            <button
              type="button"
              className="toast-close"
              aria-label="通知を閉じる"
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {confirmState && (
        <div
          className="modal-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeConfirm(false);
          }}
        >
          <div
            className="modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={confirmState.title}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeConfirm(false);
            }}
          >
            <h2 className="modal-title">{confirmState.title}</h2>
            {confirmState.body && <div className="modal-body">{confirmState.body}</div>}
            {confirmState.typeToConfirm && (
              <label className="field">
                <span>
                  確認のため「<strong>{confirmState.typeToConfirm}</strong>」と入力してください
                </span>
                <input
                  autoFocus
                  value={confirmText}
                  onChange={(e) => setConfirmText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && confirmReady) closeConfirm(true);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
            )}
            <div className="modal-actions">
              <button type="button" className="btn" autoFocus={!confirmState.typeToConfirm} onClick={() => closeConfirm(false)}>
                キャンセル
              </button>
              <button
                type="button"
                className={`btn ${confirmState.danger ? "btn-danger" : "btn-primary"}`}
                disabled={!confirmReady}
                onClick={() => closeConfirm(true)}
              >
                {confirmState.confirmLabel ?? "実行"}
              </button>
            </div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
