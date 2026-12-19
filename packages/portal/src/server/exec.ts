// ------------------------------------------------------------
// 外部コマンド実行ヘルパ。全コマンドにタイムアウトを付け、不在・失敗でも例外にしない。
// ------------------------------------------------------------
export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  notFound: boolean;
}

export function which(cmd: string): string | null {
  try {
    return Bun.which(cmd);
  } catch {
    return null;
  }
}

export async function runCommand(
  cmd: string[],
  opts: { timeoutMs?: number; cwd?: string; env?: Record<string, string> } = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, code: null, stdout: "", stderr: msg, timedOut: false, notFound: true };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // ------------------
    // already dead
    // ------------------
    try { proc.kill("SIGKILL"); } catch { }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text().catch(() => ""),
      new Response(proc.stderr as ReadableStream).text().catch(() => ""),
      proc.exited.catch(() => null),
    ]);
    return { ok: code === 0 && !timedOut, code, stdout, stderr, timedOut, notFound: false };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------
// 応答を返し終えてから実行したいコマンド（再起動等）を切り離して起動する。
// ------------------------------------------------------------
export function spawnDetachedShell(command: string): void {
  try {
    const proc = Bun.spawn(["sh", "-c", command], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    proc.unref();
  } catch (e) {
    console.error(`[portal] detached command failed: ${command}:`, e);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
