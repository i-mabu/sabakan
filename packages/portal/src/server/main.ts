// ------------------------------------------------------------
// 起動・バインド解決・systemd watchdog・シグナル処理。
// バインド方針: 既定は 127.0.0.1 (ローカルのみ)。bind="auto" は明示 opt-in で、
// tailscale ip -4 で自台 IP を検出してリトライし、最終的に 127.0.0.1 へ
// フォールバックする (WARN 明示)。0.0.0.0 も明示指定時のみ許可し WARN を出す。
// ------------------------------------------------------------
import { ConfigError, loadConfig, VERSION, type PortalConfig } from "./config";
import { createContext, type PortalContext } from "./context";
import { runCommand, sleep, which } from "./exec";
import { createFetchHandler } from "./http";
import { detectTailscaleIp } from "./tailscale";
import type { TerminalWsData } from "./terminal";

// ------------------------------------------------------------
// 埋め込みアセット (scripts/embed-assets.ts が生成) を読む。
// ファイルが無い状態でも起動できるよう動的 import + try/catch。
// リテラル指定子なので bun build --compile 時にバンドルへ取り込まれる。
// ------------------------------------------------------------
export async function loadEmbeddedAssets(): Promise<Record<string, string>> {
  try {
    // @ts-ignore: assets.generated.ts はビルド時に生成される (gitignore 済み)
    const mod = await import("./assets.generated.ts");
    const assets = (mod as { assets?: unknown }).assets;
    if (assets && typeof assets === "object") return assets as Record<string, string>;
    return {};
  } catch {
    return {};
  }
}

// ------------------------------------------------------------
// bind="auto" の解決: 最大約 30 秒、指数バックオフで tailscale IP を待つ。
// ------------------------------------------------------------
export async function resolveAutoBind(
  detect: () => Promise<string | null> = () => detectTailscaleIp(2000),
  deadlineMs = 30_000,
): Promise<string> {
  const start = Date.now();
  let delay = 500;
  for (;;) {
    const ip = await detect();
    if (ip) return ip;
    if (Date.now() - start + delay >= deadlineMs) break;
    await sleep(delay);
    delay = Math.min(delay * 2, 8000);
  }
  console.warn("[portal] WARN: tailscale IP を検出できないため 127.0.0.1 にフォールバックします");
  return "127.0.0.1";
}

// ------------------------------------------------------------
// 起動時警告: ループバック以外へ開いた状態で危険機能が有効な場合と、
// ファイル閲覧ルートが "/" 全体の場合に WARN する。
// ------------------------------------------------------------
export function startupWarnings(config: PortalConfig, bindIp: string): string[] {
  const warnings: string[] = [];
  const isLoopback = bindIp === "127.0.0.1" || bindIp === "::1" || bindIp === "localhost";
  const enabled: string[] = [];
  if (config.features.terminal) enabled.push("terminal");
  if (config.features.fileWrite) enabled.push("fileWrite");
  if (config.features.serviceActions) enabled.push("serviceActions");
  if (config.features.reboot) enabled.push("reboot");
  if (config.deployTargets.length > 0) enabled.push("deploy");
  if (!isLoopback && enabled.length > 0) {
    warnings.push(
      `${bindIp} にバインドした状態で危険機能 (${enabled.join(", ")}) が有効です。` +
      `到達可能なネットワーク範囲と認証 (allowedUsers 等) を確認してください`,
    );
  }
  if (config.root === "/") {
    warnings.push(
      `ファイル閲覧ルート root="/" です。ファイルシステム全体が閲覧対象になります。` +
      `必要最小限のディレクトリへの変更を推奨します`,
    );
  }
  return warnings;
}

export interface StartOptions {
  // -------------------------
  // 0 = 任意ポート (テスト用)
  // -------------------------
  port?: number;
  // ----------------------------
  // 指定時は bind 解決をスキップ
  // ----------------------------
  bindIp?: string;
  assets?: Record<string, string>;
  webDistDir?: string;
  enableTimers?: boolean;
  fetchFn?: typeof fetch;
  autoBindDeadlineMs?: number;
}

export interface RunningPortal {
  server: Bun.Server<TerminalWsData>;
  ctx: PortalContext;
  port: number;
  bindIp: string;
  stop(): Promise<void>;
}

export async function startPortalServer(
  config: PortalConfig,
  opts: StartOptions = {},
): Promise<RunningPortal> {
  const assets = opts.assets ?? (await loadEmbeddedAssets());
  const ctx = createContext(config, {
    assets,
    webDistDir: opts.webDistDir,
    enableTimers: opts.enableTimers,
    fetchFn: opts.fetchFn,
  });
  const port = opts.port ?? config.port;

  let bindIp: string;
  if (opts.bindIp) {
    bindIp = opts.bindIp;
  } else if (config.bind === "auto") {
    bindIp = await resolveAutoBind(undefined, opts.autoBindDeadlineMs);
  } else {
    bindIp = config.bind;
  }
  if (bindIp === "0.0.0.0" || bindIp === "::") {
    console.warn(`[portal] WARN: ${bindIp} にバインドします (公開 IF にも開くため注意)`);
  }
  for (const w of startupWarnings(config, bindIp)) {
    console.warn(`[portal] WARN: ${w}`);
  }

  const handler = createFetchHandler(ctx);
  const serve = (hostname: string) => Bun.serve<TerminalWsData>({
    hostname,
    port,
    fetch: (req, server) => handler(req, server),
    websocket: {
      maxPayloadLength: 1024 * 1024, // WS フレーム上限 1MiB
      open: (ws) => ctx.terminals.open(ws),
      message: (ws, message) => ctx.terminals.message(ws, message as string | Buffer),
      close: (ws) => ctx.terminals.close(ws),
    },
  });

  // ------------------------------------------------------------
  // バインド失敗時はリトライし、それでも駄目なら 127.0.0.1 へフォールバック
  // ------------------------------------------------------------
  let server: Bun.Server<TerminalWsData> | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5 && !server; attempt++) {
    try {
      server = serve(bindIp);
    } catch (e) {
      lastError = e;
      if (attempt < 4) await sleep(500 * 2 ** attempt);
    }
  }
  if (!server && bindIp !== "127.0.0.1") {
    console.warn(
      `[portal] WARN: ${bindIp}:${port} へのバインドに失敗したため 127.0.0.1 にフォールバックします: ` +
      `${lastError instanceof Error ? lastError.message : lastError}`,
    );
    bindIp = "127.0.0.1";
    server = serve(bindIp);
  }
  if (!server) {
    ctx.stop();
    throw lastError instanceof Error ? lastError : new Error("バインドに失敗しました");
  }

  ctx.bindIp = bindIp;
  const actualPort = server.port ?? port;
  // -----------------------------------
  // summary の URL 生成に実ポートを使う
  // -----------------------------------
  if (opts.port !== undefined) config.port = actualPort;
  console.log(
    `[sabakan-portal] sabakan v${VERSION} listening on ${bindIp}:${actualPort} ` +
    `name=${config.name} root=${config.root} config=${config.configPath ?? "(none)"} dataDir=${config.dataDir}`,
  );

  return {
    server, ctx, port: actualPort, bindIp,
    async stop() {
      ctx.stop();
      await server!.stop(true);
    },
  };
}

// ------------------------------------------------------------
// systemd watchdog: NOTIFY_SOCKET があれば READY / WATCHDOG を送る。
// ------------------------------------------------------------
export function startWatchdog(env: Record<string, string | undefined> = process.env): () => void {
  if (!env.NOTIFY_SOCKET || !which("systemd-notify")) return () => {};
  void runCommand(["systemd-notify", "READY=1"], { timeoutMs: 3000 });
  const usec = Number(env.WATCHDOG_USEC ?? 0);
  if (!usec || usec <= 0) return () => {};
  const intervalMs = Math.max(1000, Math.floor(usec / 1000 / 2));
  const timer = setInterval(() => {
    void runCommand(["systemd-notify", "WATCHDOG=1"], { timeoutMs: 3000 });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function main(): Promise<void> {
  let config: PortalConfig;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(`[portal] 設定エラー: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  const running = await startPortalServer(config);
  const stopWatchdog = startWatchdog();
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[portal] ${signal} を受信、終了します`);
    stopWatchdog();
    running.stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.main) {
  main().catch((e) => {
    if (e instanceof ConfigError) console.error(`[portal] 設定エラー: ${e.message}`);
    else console.error("[portal] 起動に失敗しました:", e);
    process.exit(1);
  });
}
