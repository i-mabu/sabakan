// ------------------------------------------------------------
// Web ターミナル: Bun.Terminal (PTY) で bash -l を起動する。
// クライアント→サーバー: binary=入力バイト、text=JSON {type:"resize",cols,rows} | {type:"input",data}
// サーバー→クライアント: binary=出力、text=JSON {type:"exit",code}
// ------------------------------------------------------------
import { accessSync, constants, statSync } from "node:fs";
import { which } from "./exec";

export interface TerminalWsData { actor: string; remoteIp: string | null }
type Ws = Bun.ServerWebSocket<TerminalWsData>;

export function clampSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const clamp = (v: unknown, fallback: number) => {
    const n = typeof v === "number" ? Math.floor(v) : NaN;
    return Number.isNaN(n) ? fallback : Math.max(1, Math.min(500, n));
  };
  return { cols: clamp(cols, 80), rows: clamp(rows, 24) };
}

export function chooseCwd(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME;
  if (home) {
    try {
      if (statSync(home).isDirectory()) {
        accessSync(home, constants.R_OK | constants.X_OK);
        return home;
      }
    // ------------------
    // フォールバック
    // ------------------
    } catch { }
  }
  return "/";
}

interface Session {
  terminal: Bun.Terminal;
  proc: ReturnType<typeof Bun.spawn>;
  closed: boolean;
}

export class TerminalManager {
  private sessions = new Map<Ws, Session>();

  open(ws: Ws): void {
    const bash = which("bash") ?? "/bin/bash";
    let session: Session;
    const terminal = new Bun.Terminal({
      cols: 80, rows: 24, name: "xterm-256color",
      data: (_term, data) => {
        // ------------------
        // 切断済み
        // ------------------
        try { ws.send(data); } catch { }
      },
    });
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([bash, "-l"], {
        terminal,
        cwd: chooseCwd(),
        env: { ...process.env, TERM: "xterm-256color" },
      });
    } catch (e) {
      console.error("[portal] terminal spawn failed:", e);
      // ------------------
      // ignore
      // ------------------
      try { terminal.close(); } catch { }
      try {
        ws.send(JSON.stringify({ type: "exit", code: 1 }));
        ws.close();
      // ------------------
      // ignore
      // ------------------
      } catch { }
      return;
    }
    session = { terminal, proc, closed: false };
    this.sessions.set(ws, session);
    proc.exited.then((code) => {
      if (session.closed) return;
      session.closed = true;
      // ------------------
      // ignore
      // ------------------
      try { ws.send(JSON.stringify({ type: "exit", code })); } catch { }
      // ------------------
      // ignore
      // ------------------
      try { ws.close(); } catch { }
      // ------------------
      // ignore
      // ------------------
      try { terminal.close(); } catch { }
      this.sessions.delete(ws);
    }).catch(() => { /* ignore */ });
  }

  message(ws: Ws, message: string | Buffer): void {
    const session = this.sessions.get(ws);
    if (!session || session.closed) return;
    try {
      if (typeof message !== "string") {
        session.terminal.write(message);
        return;
      }
      const parsed = JSON.parse(message) as { type?: string; cols?: unknown; rows?: unknown; data?: unknown };
      if (parsed.type === "resize") {
        const { cols, rows } = clampSize(parsed.cols, parsed.rows);
        session.terminal.resize(cols, rows);
      } else if (parsed.type === "input" && typeof parsed.data === "string") {
        session.terminal.write(parsed.data);
      }
    } catch {
      // ------------------------------------------------------------
      // 不正な制御メッセージは無視して接続を維持する (現行の struct.error 落ち対策)
      // ------------------------------------------------------------
    }
  }

  close(ws: Ws): void {
    const session = this.sessions.get(ws);
    if (!session) return;
    this.sessions.delete(ws);
    session.closed = true;
    // ------------------
    // ignore
    // ------------------
    try { session.proc.kill(); } catch { }
    // ------------------
    // ignore
    // ------------------
    try { session.terminal.close(); } catch { }
  }

  closeAll(): void {
    for (const ws of [...this.sessions.keys()]) {
      this.close(ws);
      // ------------------
      // ignore
      // ------------------
      try { ws.close(); } catch { }
    }
  }
}
