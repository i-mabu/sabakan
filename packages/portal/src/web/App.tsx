import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isSelfUnitName, type LogSource } from "../shared/types";
import { apiGet } from "./api";
import { Loading } from "./components";
import { fmtPct, fmtTime } from "./format";
import Admin from "./pages/Admin";
import Deploy from "./pages/Deploy";
import Disk from "./pages/Disk";
import Files, { navigate } from "./pages/Files";
import Home from "./pages/Home";
import Host, { runServiceAction } from "./pages/Host";
import Logs from "./pages/Logs";
import SystemPage from "./pages/System";
import Timeline from "./pages/Timeline";
import { usePortal, type ThemeChoice } from "./store";

const TerminalPage = lazy(() => import("./pages/Terminal"));

interface Route {
  page: string;
  params: URLSearchParams;
}

function parseRoute(): Route {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const [pathPart, queryPart] = raw.split("?", 2);
  return {
    page: pathPart === "" ? "/" : pathPart,
    params: new URLSearchParams(queryPart ?? ""),
  };
}

const NAV = [
  { path: "/", label: "ホーム" },
  { path: "/host", label: "この台" },
  { path: "/terminal", label: "ターミナル" },
  { path: "/files", label: "ファイル" },
  { path: "/logs", label: "ログ" },
  { path: "/timeline", label: "タイムライン" },
  { path: "/disk", label: "ディスク" },
  { path: "/deploy", label: "デプロイ" },
  { path: "/system", label: "システム" },
  { path: "/admin", label: "管理" },
];

interface PaletteItem {
  id: string;
  category: string;
  label: string;
  hint?: string;
  run: () => void;
}

export default function App() {
  const {
    meta,
    peers,
    services,
    sse,
    lastUpdated,
    loadError,
    theme,
    setTheme,
    toast,
    confirm,
    refreshServices,
  } = usePortal();
  const [route, setRoute] = useState<Route>(parseRoute);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [logSources, setLogSources] = useState<LogSource[]>([]);
  const paletteInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseRoute());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const nav = NAV.find((n) => n.path === route.page);
    document.title = `${nav?.label ?? "ホーム"} - ${meta?.hostName ?? "sabakan"}`;
    // 🚃 モバイルの下部ナビは横スクロール式のため、現在ページが見える位置へ寄せる
    document
      .querySelector('.main-nav a[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [route.page, meta?.hostName]);

  // 💡 Ctrl+K / Cmd+K
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!paletteOpen) return;
    setPaletteQuery("");
    setPaletteIndex(0);
    paletteInputRef.current?.focus();
    apiGet<{ sources: LogSource[] }>("/api/v2/logs/sources")
      .then((res) => setLogSources(res.sources))
      .catch(() => setLogSources([]));
  }, [paletteOpen]);

  const closePalette = useCallback(() => setPaletteOpen(false), []);

  // ⚠️ 危険機能は opt-in: meta で有効と分かるまでナビ/操作を出さない
  const terminalEnabled = meta?.features.terminal ?? false;
  const serviceActionsEnabled = meta?.features.serviceActions ?? false;
  const visibleNav = useMemo(
    () => NAV.filter((n) => n.path !== "/terminal" || terminalEnabled),
    [terminalEnabled],
  );

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];
    for (const nav of visibleNav) {
      items.push({
        id: `page:${nav.path}`,
        category: "ページ",
        label: nav.label,
        hint: `#${nav.path}`,
        run: () => navigate(`#${nav.path}`),
      });
    }
    for (const peer of peers?.peers ?? []) {
      items.push({
        id: `peer:${peer.name}`,
        category: "台切替",
        label: peer.me ? `${peer.name}（この台）の詳細` : `${peer.name} を開く`,
        hint: peer.ok ? "稼働中" : "到達不可",
        run: () => {
          if (peer.me) navigate("#/host");
          else window.open(peer.url, "_blank", "noreferrer");
        },
      });
    }
    for (const svc of serviceActionsEnabled ? services?.services ?? [] : []) {
      const actions: ("start" | "stop" | "restart")[] = isSelfUnitName(svc.name)
        ? ["restart"]
        : ["restart", "start", "stop"];
      for (const action of actions) {
        const label = action === "start" ? "起動" : action === "stop" ? "停止" : "再起動";
        items.push({
          id: `svc:${svc.kind}:${svc.name}:${action}`,
          category: "サービス",
          label: `${svc.name} を${label}`,
          hint: `${svc.kind} / ${svc.state}`,
          run: () => void runServiceAction(svc, action, confirm, toast, refreshServices),
        });
      }
    }
    for (const src of logSources) {
      items.push({
        id: `log:${src.id}`,
        category: "ログ",
        label: src.name,
        hint: src.kind,
        run: () => navigate(`#/logs?source=${encodeURIComponent(src.id)}`),
      });
    }
    return items;
  }, [peers, services, logSources, confirm, toast, refreshServices, visibleNav, serviceActionsEnabled]);

  const filteredItems = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase();
    if (!q) return paletteItems.slice(0, 50);
    return paletteItems
      .filter((item) =>
        `${item.category} ${item.label} ${item.hint ?? ""}`.toLowerCase().includes(q),
      )
      .slice(0, 50);
  }, [paletteItems, paletteQuery]);

  const runPaletteItem = (item: PaletteItem) => {
    closePalette();
    item.run();
  };

  const sseLabel =
    sse === "connected" ? "接続中" : sse === "connecting" ? "接続しています" : "切断・再試行中";

  const renderPage = () => {
    switch (route.page) {
      case "/":
        return <Home />;
      case "/host":
        return <Host />;
      case "/terminal":
        if (!meta) return <Loading label="設定を確認中…" />;
        if (!terminalEnabled) {
          return (
            <div className="state-box" role="alert">
              <span>
                ターミナルは無効です。有効化するには設定ファイルの [features] で
                terminal=true を指定するか、環境変数 SABAKAN_PORTAL_ENABLE_TERMINAL=1 を
                設定して再起動してください。
              </span>
              <a className="btn btn-small" href="#/">
                ホームへ
              </a>
            </div>
          );
        }
        return (
          <Suspense fallback={<Loading label="ターミナルを読み込み中…" />}>
            <TerminalPage />
          </Suspense>
        );
      case "/files":
        return <Files path={route.params.get("path") || "/"} />;
      case "/logs":
        return <Logs initialSource={route.params.get("source") ?? undefined} />;
      case "/timeline":
        return <Timeline />;
      case "/disk":
        return <Disk />;
      case "/deploy":
        return <Deploy />;
      case "/admin":
        return <Admin />;
      case "/system":
        return <SystemPage />;
      default:
        return (
          <div className="state-box state-error" role="alert">
            <span>ページが見つかりません: #{route.page}</span>
            <a className="btn btn-small" href="#/">
              ホームへ
            </a>
          </div>
        );
    }
  };

  return (
    <>
      <a className="skip-link" href="#main">
        本文へスキップ
      </a>
      <header className="app-header">
        <div className="header-row">
          <a className="brand" href="#/" aria-label="sabakan ホーム">
            <span className="brand-name">sabakan</span>
            <span className="brand-host">{meta?.hostName ?? "…"}</span>
          </a>
          <div className="header-spacer" />
          <div className="freshness" aria-label="接続状態と最終更新">
            <span className={`sse-dot sse-${sse}`} aria-hidden="true" />
            <span className={`sse-label-${sse}`}>{sseLabel}</span>
            <span className="fresh-time">
              最終更新 {lastUpdated ? fmtTime(lastUpdated) : "—"}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setPaletteOpen(true)}
            aria-label="コマンドパレットを開く"
          >
            検索 <kbd>Ctrl+K</kbd>
          </button>
          <label className="check">
            <span className="muted small theme-label">テーマ</span>
            <select
              value={theme}
              onChange={(e) => setTheme(e.target.value as ThemeChoice)}
              aria-label="テーマ切替"
            >
              <option value="dark">ダーク</option>
              <option value="light">ライト</option>
              <option value="system">システム</option>
            </select>
          </label>
        </div>

        <div className="peers-bar" aria-label="各台の状態">
          {peers ? (
            peers.peers.map((peer) => {
              const content = (
                <>
                  <span className={`dot ${peer.ok ? "ok" : "down"}`} aria-hidden="true" />
                  <span className="peer-name">{peer.name}</span>
                  <span className="peer-metrics">
                    {peer.ok
                      ? `MEM ${fmtPct(peer.memPct)} / DISK ${fmtPct(peer.diskPct)}${(peer.activeAlerts ?? 0) > 0 ? ` / アラート ${peer.activeAlerts}` : ""}${(peer.services?.failed ?? 0) > 0 ? ` / 失敗 ${peer.services?.failed}` : ""}${(peer.guard?.failing ?? 0) > 0 ? ` / guard異常 ${peer.guard?.failing}` : ""}${peer.guard?.dryRun ? " / guard dry-run" : ""}`
                      : "到達不可"}
                  </span>
                  {peer.me && <span className="muted small peer-current">現在表示中</span>}
                </>
              );
              const className = `peer-chip ${peer.me ? "me" : ""} ${peer.ok ? "" : "down"}`;
              return peer.me ? (
                <span key={peer.name} className={className} aria-current="true">
                  {content}
                </span>
              ) : (
                <a
                  key={peer.name}
                  className={className}
                  href={peer.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${peer.name} のポータルを新規タブで開く`}
                >
                  {content}
                </a>
              );
            })
          ) : (
            <span className="muted small">各台の状態を取得中…</span>
          )}
        </div>

        <nav className="main-nav" aria-label="メインナビゲーション">
          {visibleNav.map((nav) => (
            <a
              key={nav.path}
              href={`#${nav.path}`}
              aria-current={route.page === nav.path ? "page" : undefined}
            >
              {nav.label}
            </a>
          ))}
        </nav>
      </header>

      <main className="page" id="main">
        {loadError && (
          <div className="banner-error" role="alert">
            初期データの取得に失敗しました: {loadError}（SSE 接続が回復すれば自動で更新されます）
          </div>
        )}
        {renderPage()}
      </main>

      {paletteOpen && (
        <div
          className="modal-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closePalette();
          }}
        >
          <div className="modal palette" role="dialog" aria-modal="true" aria-label="コマンドパレット">
            <input
              ref={paletteInputRef}
              type="text"
              value={paletteQuery}
              placeholder="ページ・台・サービス・ログを検索…"
              aria-label="コマンド検索"
              aria-expanded="true"
              aria-controls="palette-listbox"
              aria-activedescendant={
                filteredItems[paletteIndex] ? `palette-item-${paletteIndex}` : undefined
              }
              role="combobox"
              autoComplete="off"
              onChange={(e) => {
                setPaletteQuery(e.target.value);
                setPaletteIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  closePalette();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setPaletteIndex((i) => Math.min(i + 1, filteredItems.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setPaletteIndex((i) => Math.max(i - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const item = filteredItems[paletteIndex];
                  if (item) runPaletteItem(item);
                }
              }}
            />
            {filteredItems.length === 0 ? (
              <div className="palette-empty">一致する項目がありません（Esc で閉じる）</div>
            ) : (
              <ul className="palette-list" id="palette-listbox" role="listbox" aria-label="コマンド一覧">
                {filteredItems.map((item, i) => (
                  <li key={item.id} role="presentation">
                    <button
                      type="button"
                      id={`palette-item-${i}`}
                      role="option"
                      aria-selected={i === paletteIndex}
                      className="palette-item"
                      onMouseEnter={() => setPaletteIndex(i)}
                      onClick={() => runPaletteItem(item)}
                    >
                      <span className="palette-cat">{item.category}</span>
                      <span>{item.label}</span>
                      {item.hint && <span className="palette-hint">{item.hint}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </>
  );
}
