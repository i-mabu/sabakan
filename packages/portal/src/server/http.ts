// ---------------------------------------------------------
// HTTP ルーティング・静的配信・本文上限・セキュリティ適用。
// ---------------------------------------------------------
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { extname, join } from "node:path";
import type { Meta } from "../shared/types";
import { VERSION } from "./config";
import type { PortalContext } from "./context";
import { HttpError } from "./errors";
import { which } from "./exec";
import {
  deletePath, downloadTarget, listDir, makeDir, MAX_UPLOAD_BYTES, readTextFile,
  renamePath, saveTextFile, uploadDest,
} from "./files";
import { diskOverview, runDiskScan } from "./disk";
import { fetchGuardAll, readGuardStatus } from "./guard";
import { HISTORY_RANGES } from "./history";
import {
  compileMatcher, followLogStream, parseSearchParams, proxyFollow, searchAllLogs,
  searchLocalLogs, searchResultToText,
} from "./logsearch";
import { buildTimeline, parseTimelineParams } from "./timeline";
import { logSources, logTail } from "./logs";
import {
  actorOf, applySecurityHeaders, checkAllowedUser, checkCsrf, checkHost, checkOrigin,
  getTailscaleUser, type HostContext,
} from "./security";
import { runBulk, validateBulkOperation } from "./bulk";
import { scheduleReboot } from "./services";
import { getTailscaleStatus } from "./tailscale";
import { serveUpdateArtifact } from "./updates";
import type { TerminalWsData } from "./terminal";

const JSON_LIMIT = 3 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".map": "application/json",
  ".txt": "text/plain; charset=utf-8", ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};
const mimeOf = (name: string) => MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

function jsonResponse(data: unknown, status = 200): Response {
  const headers = applySecurityHeaders(new Headers({ "Content-Type": "application/json; charset=utf-8" }));
  return new Response(JSON.stringify(data), { status, headers });
}
const errorResponse = (status: number, message: string) => jsonResponse({ error: message }, status);

function hostContext(ctx: PortalContext): HostContext {
  return { bindIp: ctx.bindIp, configName: ctx.config.name, allowedHosts: ctx.config.allowedHosts };
}

// ------------------------------------------------------------
// Content-Length 事前チェック + 実受信カウントで上限を強制しながら読む。
// ------------------------------------------------------------
async function readBodyLimited(req: Request, limit: number): Promise<Buffer> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > limit) throw new HttpError(413, `本文が大きすぎます (上限 ${Math.floor(limit / 1048576)}MiB)`);
  if (!req.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.body as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, `本文が大きすぎます (上限 ${Math.floor(limit / 1048576)}MiB)`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// ------------------------------------------------------------
// アップロードを一時ファイルへ流し込む (実受信でも上限で打ち切る)。
// ------------------------------------------------------------
async function streamBodyToFile(req: Request, destPath: string, limit: number): Promise<number> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > limit) throw new HttpError(413, `大きすぎます (上限 ${Math.floor(limit / 1048576)}MiB)`);
  const out = createWriteStream(destPath);
  let total = 0;
  try {
    if (req.body) {
      for await (const chunk of req.body as AsyncIterable<Uint8Array>) {
        total += chunk.length;
        if (total > limit) throw new HttpError(413, `大きすぎます (上限 ${Math.floor(limit / 1048576)}MiB)`);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", r));
      }
    }
  } catch (e) {
    out.destroy();
    rmSync(destPath, { force: true });
    throw e;
  }
  await new Promise<void>((resolveP, reject) => { out.end(() => resolveP()); out.on("error", reject); });
  return total;
}

async function readJsonBody(req: Request): Promise<Record<string, any>> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const raw = await readBodyLimited(req, JSON_LIMIT);
  if (raw.length === 0) return {};
  if (!ct.startsWith("application/json")) {
    throw new HttpError(415, "Content-Type は application/json が必要です");
  }
  try {
    const parsed = JSON.parse(raw.toString("utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON オブジェクトが必要です");
    }
    return parsed;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "JSON として読み込めませんでした");
  }
}

function checkRawUploadContentType(req: Request): void {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase().split(";")[0]!.trim();
  const allowed = ["", "application/octet-stream", "application/zip", "application/x-zip-compressed", "application/x-zip"];
  if (!allowed.includes(ct)) throw new HttpError(415, "raw アップロードの Content-Type が不正です");
}

// -------------------------------------------------------
// 静的配信 (埋め込みアセット → web-dist → プレースホルダ)
// -------------------------------------------------------

const PLACEHOLDER_HTML = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<title>sabakan v${VERSION}</title></head><body>
<h1>sabakan v${VERSION}</h1>
<p>フロントエンドが未ビルドです。<code>bun run build:web</code> を実行するか、配布バイナリを使ってください。</p>
<p>API は <a href="/api/v2/meta">/api/v2/meta</a> から確認できます。</p>
</body></html>`;

const assetCache = new Map<string, { body: Buffer; etag: string }>();

function serveBytes(req: Request, name: string, body: Buffer): Response {
  const etag = `"${createHash("sha256").update(body).digest("hex")}"`;
  const headers = applySecurityHeaders(new Headers({
    "Content-Type": mimeOf(name),
    ETag: etag,
    "Cache-Control": name.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  }));
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(body), { headers });
}

function serveStatic(ctx: PortalContext, req: Request, pathname: string): Response {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return errorResponse(400, "不正なパスです"); }
  if (decoded.includes("\0") || decoded.includes("\\")) return errorResponse(403, "不正なパスです");
  const segments = decoded.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === "..")) return errorResponse(403, "不正なパスです");
  const key = segments.length ? segments.join("/") : "index.html";

  // -------------------
  // 1) 埋め込みアセット
  // -------------------
  const embedded = ctx.assets[key];
  if (embedded !== undefined) {
    let cached = assetCache.get(key);
    if (!cached) {
      const body = Buffer.from(embedded, "base64");
      cached = { body, etag: "" };
      assetCache.set(key, cached);
    }
    return serveBytes(req, key, cached.body);
  }

  // --------------------------------------------------------
  // 2) web-dist ディレクトリ (realpath で配信ルート内に限定)
  // --------------------------------------------------------
  if (existsSync(ctx.webDistDir)) {
    try {
      const distReal = realpathSync(ctx.webDistDir);
      const candidate = join(distReal, ...segments.length ? segments : ["index.html"]);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const real = realpathSync(candidate);
        if (real !== distReal && !real.startsWith(distReal + "/")) {
          return errorResponse(403, "不正なパスです");
        }
        return serveBytes(req, key, readFileSync(real));
      }
    // --------------------
    // SPA フォールバックへ
    // --------------------
    } catch { }
  }

  // ------------------------------------------------------------
  // アセットらしきパスが無ければ 404、それ以外は SPA フォールバック
  // ------------------------------------------------------------
  if (key.startsWith("assets/") || extname(key)) return errorResponse(404, "見つかりません");
  return serveIndex(ctx, req);
}

function serveIndex(ctx: PortalContext, req: Request): Response {
  const embedded = ctx.assets["index.html"];
  if (embedded !== undefined) return serveBytes(req, "index.html", Buffer.from(embedded, "base64"));
  const indexPath = join(ctx.webDistDir, "index.html");
  if (existsSync(indexPath)) {
    try {
      const distReal = realpathSync(ctx.webDistDir);
      const real = realpathSync(indexPath);
      if (real.startsWith(distReal + "/")) return serveBytes(req, "index.html", readFileSync(real));
    // ------------------
    // プレースホルダへ
    // ------------------
    } catch { }
  }
  const headers = applySecurityHeaders(new Headers({
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache",
  }));
  return new Response(PLACEHOLDER_HTML, { headers });
}

// ------------------
// ルーティング
// ------------------

export interface FetchServer {
  requestIP(req: Request): { address: string } | null;
  upgrade(req: Request, opts: { data: TerminalWsData }): boolean;
}

export function createFetchHandler(ctx: PortalContext) {
  const { config } = ctx;

  async function handle(req: Request, server: FetchServer): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const remoteIp = server.requestIP(req)?.address ?? null;
    const actor = actorOf(req.headers, remoteIp);

    // ----------------------------------------
    // ヘルスチェックは Host チェック免除・軽量
    // ----------------------------------------
    if (path === "/healthz" && method === "GET") {
      return jsonResponse({ ok: true, version: VERSION, uptimeSec: Math.floor((Date.now() - ctx.startedAt) / 1000) });
    }

    // -------------------------------------------------
    // セキュリティ (全 API / WS / SSE / 静的配信に適用)
    // -------------------------------------------------
    const hctx = hostContext(ctx);
    for (const check of [
      checkHost(req.headers, hctx),
      checkOrigin(req.headers, hctx),
      checkAllowedUser(req.headers, config.allowedUsers),
    ]) {
      if (!check.ok) return errorResponse(check.status, check.error);
    }
    const isPost = method === "POST";
    if (isPost) {
      const csrf = checkCsrf(req.headers);
      if (!csrf.ok) return errorResponse(csrf.status, csrf.error);
    }

    const audit = (action: string, detail: string, ok: boolean) => ctx.audit.record(actor, action, detail, ok);
    // ----------------------------------
    // 状態変更操作を監査付きで実行する。
    // ----------------------------------
    const audited = async <T>(action: string, detail: string, fn: () => Promise<T> | T): Promise<T> => {
      try {
        const result = await fn();
        audit(action, detail, true);
        return result;
      } catch (e) {
        audit(action, detail, false);
        throw e;
      }
    };

    // -------------------------------------------------
    // 危険機能が無効な場合の 403 (有効化方法を案内する)
    // -------------------------------------------------
    const featureDisabled = (label: string, tomlKey: string, envKey: string) =>
      errorResponse(403,
        `${label}は無効です。有効化するには設定ファイルの [features] で ${tomlKey}=true を指定するか、` +
        `環境変数 ${envKey}=1 を設定して再起動してください`);

    try {
      // --------------------
      // WebSocket ターミナル
      // --------------------
      if (path === "/ws/terminal") {
        if (!config.features.terminal) {
          return featureDisabled("ターミナル", "terminal", "SABAKAN_PORTAL_ENABLE_TERMINAL");
        }
        if (server.upgrade(req, { data: { actor, remoteIp } })) {
          audit("terminal.connect", "", true);
          return undefined;
        }
        return errorResponse(400, "WebSocket アップグレードに失敗しました");
      }
      if (path.startsWith("/ws/")) return errorResponse(404, "見つかりません");

      // ------------------
      // API
      // ------------------
      if (path.startsWith("/api/v2/") || path === "/api/v2") {
        const route = `${method} ${path}`;
        switch (route) {
          case "GET /api/v2/meta": {
            const meta: Meta = {
              version: VERSION,
              hostname: hostname(),
              hostName: config.name,
              serverTime: Date.now(),
              user: getTailscaleUser(req.headers),
              features: {
                deploy: config.deployTargets.length > 0,
                webhook: Boolean(config.webhookUrl),
                tailscale: which("tailscale") !== null,
                terminal: config.features.terminal,
                fileWrite: config.features.fileWrite,
                serviceActions: config.features.serviceActions,
                reboot: config.features.reboot,
                guard: Boolean(config.guard.stateDir || config.guard.dryRunStateDir),
                deployRestore: config.features.deployRestore,
                configEdit: config.features.configEdit,
                bulkActions: config.features.bulkActions,
                selfUpdate: config.features.selfUpdate,
                push: config.features.push,
              },
              links: config.links,
              peers: config.peers,
            };
            return jsonResponse(meta);
          }
          case "GET /api/v2/status":
            return jsonResponse(await ctx.sampler.status());
          case "GET /api/v2/summary":
            return jsonResponse(await ctx.localSummary());
          case "GET /api/v2/peers":
            return jsonResponse(await ctx.peers());
          case "GET /api/v2/services":
            return jsonResponse(await ctx.services.get());
          case "POST /api/v2/services/action": {
            if (!config.features.serviceActions) {
              return featureDisabled("サービス操作", "serviceActions", "SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS");
            }
            const body = await readJsonBody(req);
            const result = await audited("service.action",
              `${body.kind}:${body.name}:${body.action}`,
              () => ctx.services.action(String(body.kind ?? ""), String(body.name ?? ""), String(body.action ?? "")));
            return jsonResponse(result);
          }
          case "GET /api/v2/updates":
            return jsonResponse(await ctx.updates.get());
          case "POST /api/v2/reboot": {
            if (!config.features.reboot) {
              return featureDisabled("サーバー再起動", "reboot", "SABAKAN_PORTAL_ENABLE_REBOOT");
            }
            await readJsonBody(req);
            const result = await audited("reboot", config.rebootCmd, () => scheduleReboot(config));
            return jsonResponse(result);
          }
          case "GET /api/v2/history": {
            const range = url.searchParams.get("range") ?? "1h";
            if (!(range in HISTORY_RANGES)) return errorResponse(400, `不明な range です: ${range}`);
            return jsonResponse(ctx.history.query(range));
          }
          case "GET /api/v2/alerts":
            return jsonResponse(ctx.alerts.list());
          case "POST /api/v2/alerts/test": {
            await readJsonBody(req);
            if (!config.webhookUrl) return errorResponse(400, "Webhook が未設定です (SABAKAN_PORTAL_WEBHOOK_URL)");
            const ok = await audited("alert.test", "", () => ctx.alerts.sendTest());
            if (!ok) return errorResponse(502, "Webhook 送信に失敗しました");
            return jsonResponse({ ok: true });
          }
          case "GET /api/v2/tailscale":
            return jsonResponse(await getTailscaleStatus());
          case "GET /api/v2/audit":
            return jsonResponse(ctx.audit.list(Number(url.searchParams.get("limit") ?? 100)));
          case "GET /api/v2/logs/sources":
            return jsonResponse(await logSources(config));
          case "GET /api/v2/logs/tail":
            return jsonResponse(await logTail(
              config,
              url.searchParams.get("source") ?? "",
              url.searchParams.get("lines"),
              url.searchParams.get("q"),
            ));
          case "GET /api/v2/files":
            return jsonResponse(listDir(ctx.rootReal, url.searchParams.get("path") ?? "/"));
          case "GET /api/v2/files/read":
            return jsonResponse(readTextFile(ctx.rootReal, url.searchParams.get("path") ?? ""));
          case "GET /api/v2/files/download": {
            const { path: filePath, name } = downloadTarget(ctx.rootReal, url.searchParams.get("path") ?? "");
            const headers = applySecurityHeaders(new Headers({
              "Content-Type": "application/octet-stream",
              "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            }));
            return new Response(Bun.file(filePath), { headers });
          }
          case "POST /api/v2/files/save": {
            if (!config.features.fileWrite) {
              return featureDisabled("ファイル書込み", "fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE");
            }
            const body = await readJsonBody(req);
            await audited("files.save", String(body.path ?? ""), () =>
              saveTextFile(ctx.rootReal, String(body.path ?? ""), String(body.content ?? "")));
            return jsonResponse({ ok: true });
          }
          case "POST /api/v2/files/mkdir": {
            if (!config.features.fileWrite) {
              return featureDisabled("ファイル書込み", "fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE");
            }
            const body = await readJsonBody(req);
            await audited("files.mkdir", String(body.path ?? ""), () =>
              makeDir(ctx.rootReal, String(body.path ?? "")));
            return jsonResponse({ ok: true });
          }
          case "POST /api/v2/files/delete": {
            if (!config.features.fileWrite) {
              return featureDisabled("ファイル書込み", "fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE");
            }
            const body = await readJsonBody(req);
            await audited("files.delete", String(body.path ?? ""), () =>
              deletePath(ctx.rootReal, String(body.path ?? "")));
            return jsonResponse({ ok: true });
          }
          case "POST /api/v2/files/rename": {
            if (!config.features.fileWrite) {
              return featureDisabled("ファイル書込み", "fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE");
            }
            const body = await readJsonBody(req);
            await audited("files.rename", `${body.from} -> ${body.to}`, () =>
              renamePath(ctx.rootReal, String(body.from ?? ""), String(body.to ?? "")));
            return jsonResponse({ ok: true });
          }
          case "POST /api/v2/files/upload": {
            if (!config.features.fileWrite) {
              return featureDisabled("ファイル書込み", "fileWrite", "SABAKAN_PORTAL_ENABLE_FILE_WRITE");
            }
            checkRawUploadContentType(req);
            const dest = uploadDest(ctx.rootReal, url.searchParams.get("path") ?? "/", url.searchParams.get("name") ?? "");
            const tmp = `${dest}.uploading-${randomUUID()}`;
            await audited("files.upload", dest, async () => {
              await streamBodyToFile(req, tmp, MAX_UPLOAD_BYTES);
              renameSync(tmp, dest);
            });
            return jsonResponse({ ok: true });
          }
          case "GET /api/v2/deploy/targets":
            return jsonResponse(await ctx.deploy.targets());
          case "GET /api/v2/deploy/backups":
            return jsonResponse(ctx.deploy.backups(url.searchParams.get("target") ?? ""));
          case "POST /api/v2/deploy/upload": {
            checkRawUploadContentType(req);
            const target = url.searchParams.get("target") ?? "";
            const name = url.searchParams.get("name") ?? "";
            mkdirSync(ctx.deploy.stagingDir, { recursive: true });
            const tmp = join(ctx.deploy.stagingDir, `.upload-${randomUUID()}.tmp`);
            try {
              const result = await audited("deploy.upload", `${target}:${name}`, async () => {
                await streamBodyToFile(req, tmp, MAX_UPLOAD_BYTES);
                return ctx.deploy.stageUpload(target, name, tmp);
              });
              return jsonResponse(result);
            } finally {
              rmSync(tmp, { force: true });
            }
          }
          case "POST /api/v2/deploy/apply": {
            const body = await readJsonBody(req);
            const result = await audited("deploy.apply", String(body.target ?? ""), () =>
              ctx.deploy.apply(String(body.target ?? "")));
            if (result.rolledBack) audit("deploy.rollback", String(body.target ?? ""), true);
            return jsonResponse(result);
          }
          case "GET /api/v2/deploy/diff":
            return jsonResponse(ctx.deploy.diff(url.searchParams.get("target") ?? ""));
          case "POST /api/v2/deploy/restore": {
            if (!config.features.deployRestore) {
              return featureDisabled("バックアップ復元", "deployRestore", "SABAKAN_PORTAL_ENABLE_DEPLOY_RESTORE");
            }
            const body = await readJsonBody(req);
            if (body.confirm !== true) {
              return errorResponse(400, "復元には確認が必要です (confirm: true)");
            }
            const result = await audited(
              "deploy.restore", `${body.target}:${body.backup}`,
              () => ctx.deploy.restore(String(body.target ?? ""), String(body.backup ?? "")),
            );
            if (result.rolledBack) audit("deploy.rollback", String(body.target ?? ""), true);
            return jsonResponse(result);
          }
          case "POST /api/v2/deploy/discard": {
            const body = await readJsonBody(req);
            const result = await audited("deploy.discard", String(body.target ?? ""), () =>
              ctx.deploy.discard(String(body.target ?? "")));
            return jsonResponse(result);
          }
          case "GET /api/v2/guard":
            return jsonResponse(readGuardStatus(config));
          case "GET /api/v2/guard/all":
            return jsonResponse(await fetchGuardAll(config, ctx.bindIp));
          case "GET /api/v2/timeline":
            return jsonResponse(buildTimeline(ctx.db, config, parseTimelineParams(url.searchParams)));
          case "GET /api/v2/logs/search":
            return jsonResponse(await searchLocalLogs(config, parseSearchParams(url.searchParams)));
          case "GET /api/v2/logs/search/all": {
            const hostsParam = url.searchParams.get("hosts");
            const result = await searchAllLogs(
              config, ctx.bindIp, parseSearchParams(url.searchParams),
              hostsParam ? new Set(hostsParam.split(",").map((x) => x.trim()).filter(Boolean)) : null,
            );
            if (url.searchParams.get("format") === "text") {
              const headers = applySecurityHeaders(new Headers({
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Disposition": 'attachment; filename="log-search.txt"',
              }));
              return new Response(searchResultToText(result), { headers });
            }
            return jsonResponse(result);
          }
          case "GET /api/v2/logs/download": {
            const source = url.searchParams.get("source") ?? "";
            const q = url.searchParams.get("q");
            const tail = await logTail(config, source, url.searchParams.get("lines") ?? "2000", null);
            let lines = tail.lines;
            if (q) {
              const opts = parseSearchParams(url.searchParams);
              const match = compileMatcher(opts.query, opts.regex);
              lines = lines.filter(match);
            }
            const headers = applySecurityHeaders(new Headers({
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(source.replace(/[^A-Za-z0-9._-]+/g, "_") + ".log")}`,
            }));
            return new Response(lines.join("\n") + "\n", { headers });
          }
          case "GET /api/v2/logs/follow": {
            const host = url.searchParams.get("host");
            const res = host
              ? await proxyFollow(config, ctx.bindIp, host, url.searchParams, req.signal)
              : await followLogStream(
                  config, url.searchParams.get("source") ?? "",
                  url.searchParams.get("q")
                    ? { query: url.searchParams.get("q")!, regex: url.searchParams.get("regex") === "1" }
                    : null,
                  req.signal,
                );
            const headers = applySecurityHeaders(new Headers(res.headers));
            return new Response(res.body, { status: res.status, headers });
          }
          case "GET /api/v2/disk":
            return jsonResponse(diskOverview(config, url.searchParams.get("path")));
          case "POST /api/v2/disk/scan": {
            const body = await readJsonBody(req);
            const result = await audited("disk.scan", String(body.path ?? ""), () =>
              runDiskScan(config, typeof body.path === "string" && body.path ? body.path : null, body.force === true));
            return jsonResponse({ ...diskOverview(config, result.scan.path), scan: result.scan, scanCached: result.cached });
          }
          case "GET /api/v2/settings":
            return jsonResponse(ctx.settings.view());
          case "POST /api/v2/settings": {
            if (!config.features.configEdit) {
              return featureDisabled("設定 GUI", "configEdit", "SABAKAN_PORTAL_ENABLE_CONFIG_EDIT");
            }
            const body = await readJsonBody(req);
            const result = await audited("settings.save",
              Object.keys(body).filter((k) => k !== "confirm").join(","),
              () => ctx.settings.save(body));
            return jsonResponse(result);
          }
          case "POST /api/v2/bulk": {
            if (!config.features.bulkActions) {
              return featureDisabled("全台一括操作", "bulkActions", "SABAKAN_PORTAL_ENABLE_BULK_ACTIONS");
            }
            const body = await readJsonBody(req);
            if (body.confirm !== true) {
              return errorResponse(400, "一括操作には対象・操作の明示確認が必要です (confirm: true)");
            }
            const op = validateBulkOperation(body.operation);
            const hosts = Array.isArray(body.hosts) ? body.hosts.map(String) : [];
            const result = await audited("bulk",
              `${op.type}:${hosts.join(",")}`,
              () => runBulk(config, op, hosts, {
                timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
                bindIp: () => ctx.bindIp,
                local: async (o) => {
                  if (o.type === "updates") return ctx.updates.get();
                  if (!config.features.serviceActions) {
                    throw new Error("この台ではサービス操作が無効です (features.serviceActions)");
                  }
                  return ctx.services.action(o.kind, o.name, o.action);
                },
              }));
            if (result.failCount > 0) {
              audit("bulk.partial-failure",
                result.results.filter((r) => !r.ok).map((r) => r.host).join(","), false);
            }
            return jsonResponse(result);
          }
          case "GET /api/v2/self-update":
            return jsonResponse(ctx.selfUpdater.status());
          case "POST /api/v2/self-update/apply": {
            if (!config.features.selfUpdate) {
              return featureDisabled("自己アップデート", "selfUpdate", "SABAKAN_PORTAL_ENABLE_SELF_UPDATE");
            }
            const body = await readJsonBody(req);
            if (body.confirm !== true) {
              return errorResponse(400, "自己アップデートには確認が必要です (confirm: true)");
            }
            const result = await audited("self-update.apply", String(body.component ?? ""), () =>
              ctx.selfUpdater.apply(String(body.component ?? "")));
            if (result.rolledBack) audit("self-update.rollback", String(body.component ?? ""), true);
            return jsonResponse(result);
          }
          case "POST /api/v2/self-update/rollback": {
            if (!config.features.selfUpdate) {
              return featureDisabled("自己アップデート", "selfUpdate", "SABAKAN_PORTAL_ENABLE_SELF_UPDATE");
            }
            const body = await readJsonBody(req);
            if (body.confirm !== true) {
              return errorResponse(400, "ロールバックには確認が必要です (confirm: true)");
            }
            const result = await audited("self-update.rollback", String(body.component ?? ""), () =>
              ctx.selfUpdater.rollback(String(body.component ?? "")));
            return jsonResponse(result);
          }
          case "POST /api/v2/self-update/distribute": {
            if (!config.features.selfUpdate) {
              return featureDisabled("自己アップデート", "selfUpdate", "SABAKAN_PORTAL_ENABLE_SELF_UPDATE");
            }
            const body = await readJsonBody(req);
            if (body.confirm !== true) {
              return errorResponse(400, "配布には対象・コンポーネントの明示確認が必要です (confirm: true)");
            }
            const hosts = Array.isArray(body.hosts) ? body.hosts.map(String) : [];
            const result = await audited("self-update.distribute",
              `${body.component}:${hosts.join(",")}`,
              () => ctx.selfUpdater.distribute(String(body.component ?? ""), hosts, ctx.bindIp));
            return jsonResponse(result);
          }
          case "GET /api/v2/push":
            return jsonResponse(await ctx.push.status());
          case "POST /api/v2/push/subscribe": {
            if (!config.features.push) {
              return featureDisabled("Web Push", "push", "SABAKAN_PORTAL_ENABLE_PUSH");
            }
            const body = await readJsonBody(req);
            const subscriptions = await audited("push.subscribe", "", () =>
              ctx.push.subscribe(body.subscription ?? body));
            return jsonResponse({ ok: true, subscriptions });
          }
          case "POST /api/v2/push/unsubscribe": {
            if (!config.features.push) {
              return featureDisabled("Web Push", "push", "SABAKAN_PORTAL_ENABLE_PUSH");
            }
            const body = await readJsonBody(req);
            const subscriptions = await audited("push.unsubscribe", "", () =>
              ctx.push.unsubscribe(body.endpoint));
            return jsonResponse({ ok: true, subscriptions });
          }
          case "POST /api/v2/push/test": {
            if (!config.features.push) {
              return featureDisabled("Web Push", "push", "SABAKAN_PORTAL_ENABLE_PUSH");
            }
            await readJsonBody(req);
            const result = await audited("push.test", "", () => ctx.push.send({
              title: `sabakan (${config.name})`,
              body: "Web Push テスト送信です",
              url: "/#/host",
            }));
            return jsonResponse({ ok: true, ...result });
          }
          case "GET /api/v2/events": {
            const res = ctx.sse.handle(req);
            const headers = applySecurityHeaders(new Headers(res.headers));
            return new Response(res.body, { status: res.status, headers });
          }
          default:
            return errorResponse(404, "見つかりません");
        }
      }
      if (path.startsWith("/api/")) return errorResponse(404, "見つかりません");

      // ------------------------------------------------------
      // 更新アーティファクト配布 (読み取り専用、GET/HEAD のみ)
      // ------------------------------------------------------
      if (path === "/updates" || path.startsWith("/updates/")) {
        if (method !== "GET" && method !== "HEAD") {
          return errorResponse(405, "GET / HEAD のみ許可されています");
        }
        // ------------------------------------------------------------
        // URL 正規化で消える %2e%2e 等の脱出試行も検出するため生パスを渡す
        // ------------------------------------------------------------
        const rawPath = req.url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] || "/";
        return serveUpdateArtifact(config, req, rawPath);
      }

      // -----------------------------
      // 静的配信 / SPA フォールバック
      // -----------------------------
      if (method === "GET") {
        // ------------------------------------------------------------
        // URL 正規化で消える %2e%2e 等の脱出試行も検出するため生パスを渡す
        // ------------------------------------------------------------
        const rawPath = req.url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] || "/";
        return serveStatic(ctx, req, rawPath);
      }
      return errorResponse(404, "見つかりません");
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e.status, e.message);
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return errorResponse(404, "ファイルが見つかりません");
      if (code === "EACCES" || code === "EPERM") return errorResponse(403, "権限がありません");
      if (code === "EEXIST") return errorResponse(409, "同名のものが既にあります");
      if (code === "ENOTDIR" || code === "EISDIR") return errorResponse(400, "パスの種類が不正です");
      console.error("[portal] request error:", e);
      return errorResponse(500, `サーバーエラー: ${e instanceof Error ? e.message : e}`);
    }
  }

  return handle;
}
