import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Badge } from "../components";
import { usePortal } from "../store";

type ConnState = "connecting" | "connected" | "closed" | "exited";

const THEMES = {
  dark: {
    background: "#0d1117",
    foreground: "#e6edf3",
    cursor: "#4493f8",
    selectionBackground: "#264f78",
  },
  light: {
    background: "#ffffff",
    foreground: "#1a2129",
    cursor: "#0969da",
    selectionBackground: "#b6d3f5",
  },
};

export default function TerminalPage() {
  const { resolvedTheme, toast, meta } = usePortal();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const [state, setState] = useState<ConnState>("connecting");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [session, setSession] = useState(0);
  const themeRef = useRef(resolvedTheme);
  themeRef.current = resolvedTheme;

  // 💡 テーマ切替を既存ターミナルへ反映
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = THEMES[resolvedTheme];
  }, [resolvedTheme]);

  const terminalEnabled = meta?.features.terminal ?? false;

  useEffect(() => {
    if (!terminalEnabled) return;
    const container = containerRef.current;
    if (!container) return;
    setState("connecting");
    setExitCode(null);

    const term = new XTerm({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, monospace',
      fontSize: 14,
      theme: THEMES[themeRef.current],
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    termRef.current = term;
    try {
      fit.fit();
    } catch {
      /* 🎨 レイアウト確定前は無視 */
    }
    term.focus();

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/terminal`);
    ws.binaryType = "arraybuffer";
    const encoder = new TextEncoder();
    let closedByUs = false;

    const sendResize = () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    };

    ws.onopen = () => {
      setState("connected");
      sendResize();
    };
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data === "string") {
        try {
          const msg = JSON.parse(e.data) as { type?: string; code?: number };
          if (msg.type === "exit") {
            setExitCode(msg.code ?? null);
            setState("exited");
            term.write(`\r\n[プロセス終了 code=${msg.code ?? "?"}]\r\n`);
          }
        } catch {
          term.write(e.data);
        }
      } else if (e.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(e.data));
      } else if (e.data instanceof Blob) {
        void e.data.arrayBuffer().then((buf) => term.write(new Uint8Array(buf)));
      }
    };
    ws.onclose = () => {
      if (!closedByUs) {
        setState((prev) => (prev === "exited" ? prev : "closed"));
      }
    };
    ws.onerror = () => {
      if (!closedByUs) toast("ターミナル接続でエラーが発生しました", "error");
    };

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
    });
    const resizeDisposable = term.onResize(() => sendResize());

    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* 💡 ignore */
      }
    });
    observer.observe(container);

    return () => {
      closedByUs = true;
      observer.disconnect();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      ws.close();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, terminalEnabled]);

  const stateBadge =
    state === "connected" ? (
      <Badge kind="ok">接続中</Badge>
    ) : state === "connecting" ? (
      <Badge kind="warn">接続しています…</Badge>
    ) : state === "exited" ? (
      <Badge kind="muted">終了（code={exitCode ?? "?"}）</Badge>
    ) : (
      <Badge kind="crit">切断</Badge>
    );

  if (meta && !terminalEnabled) {
    return (
      <div className="state-box" role="alert">
        <span>
          ターミナルは無効です。有効化するには設定ファイルの [features] で terminal=true
          を指定するか、環境変数 SABAKAN_PORTAL_ENABLE_TERMINAL=1 を設定して再起動してください。
        </span>
      </div>
    );
  }

  return (
    <>
      <div className="toolbar" style={{ marginBottom: 10 }}>
        <h1 className="page-title" style={{ margin: 0 }}>
          ターミナル
        </h1>
        {meta && <span className="muted">{meta.hostName}</span>}
        {stateBadge}
        <span className="spacer" />
        <button
          type="button"
          className="btn"
          onClick={() => setSession((s) => s + 1)}
          aria-label="ターミナルを再接続"
        >
          再接続
        </button>
      </div>
      <div className="terminal-shell">
        <div ref={containerRef} style={{ height: "100%" }} aria-label="ターミナル画面" />
      </div>
      <p className="muted small">
        キーボード入力がそのままシェルへ送られます。再接続すると新しいシェルが起動します。
      </p>
    </>
  );
}
