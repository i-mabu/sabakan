// ------------------------------------------------------------
// systemd / pm2 サービス状態・操作、apt 更新、再起動予約 (現行 portal_services.py を移植)。
// ------------------------------------------------------------
import { existsSync, readFileSync } from "node:fs";
import {
  SELF_UNIT_NAMES,
  isSelfUnitName,
  type ServiceInfo,
  type ServicesResponse,
  type UpdatesResponse,
} from "../shared/types";
import type { PortalConfig } from "./config";
import { HttpError } from "./errors";
import { runCommand, spawnDetachedShell, which } from "./exec";

export const SELF_UNITS: readonly string[] = SELF_UNIT_NAMES;

export interface Pm2App {
  name?: string;
  pm2_env?: {
    status?: string; restart_time?: number; pm_uptime?: number;
    pm_out_log_path?: string; pm_err_log_path?: string;
  };
  monit?: { memory?: number; cpu?: number };
}

export async function getPm2Apps(): Promise<Pm2App[] | null> {
  const pm2 = which("pm2");
  if (!pm2) return null;
  const res = await runCommand([pm2, "jlist"], { timeoutMs: 8000 });
  if (!res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseSystemctlShow(text: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return props;
}

export class ServicesProvider {
  private cache: { ts: number; data: ServicesResponse } | null = null;
  constructor(private config: PortalConfig) {}

  invalidate(): void { this.cache = null; }

  async get(): Promise<ServicesResponse> {
    if (this.cache && Date.now() - this.cache.ts < 1500) return this.cache.data;
    const data = await this.fetchFresh();
    this.cache = { ts: Date.now(), data };
    return data;
  }

  private async fetchFresh(): Promise<ServicesResponse> {
    const services: ServiceInfo[] = [];
    const systemdAvailable = which("systemctl") !== null;
    const pm2Apps = await getPm2Apps();

    if (systemdAvailable) {
      const entries = await Promise.all(this.config.services.map(async (unit) => {
        const res = await runCommand(
          ["systemctl", "show", unit, "-p",
            "LoadState,ActiveState,SubState,NRestarts,MemoryCurrent,ExecMainStartTimestamp",
            "--no-pager"],
          { timeoutMs: 5000 },
        );
        const props = parseSystemctlShow(res.stdout);
        // ------------------------------
        // この台に無いユニットは出さない
        // ------------------------------
        if (props.LoadState === "not-found") return null;
        const entry: ServiceInfo = {
          name: unit, kind: "systemd",
          state: props.ActiveState || "unknown", sub: props.SubState || "",
          restarts: props.NRestarts !== undefined && props.NRestarts !== ""
            ? Number(props.NRestarts) : null,
          memoryBytes: null, uptimeSec: null,
        };
        if (Number.isNaN(entry.restarts)) entry.restarts = null;
        const mem = Number(props.MemoryCurrent);
        if (props.MemoryCurrent && Number.isFinite(mem) && mem < 2 ** 63) entry.memoryBytes = mem;
        if (props.ExecMainStartTimestamp) {
          const started = Date.parse(props.ExecMainStartTimestamp);
          if (!Number.isNaN(started) && entry.state === "active") {
            entry.uptimeSec = Math.max(0, Math.floor((Date.now() - started) / 1000));
          }
        }
        return entry;
      }));
      for (const e of entries) if (e) services.push(e);
    }

    if (pm2Apps) {
      for (const app of pm2Apps) {
        const env = app.pm2_env ?? {};
        services.push({
          name: app.name ?? "?", kind: "pm2",
          state: env.status ?? "unknown", sub: "",
          restarts: env.restart_time ?? null,
          memoryBytes: app.monit?.memory ?? null,
          uptimeSec: env.pm_uptime && env.status === "online"
            ? Math.max(0, Math.floor((Date.now() - env.pm_uptime) / 1000)) : null,
        });
      }
    }
    return { services, available: { systemd: systemdAvailable, pm2: pm2Apps !== null } };
  }

  async action(kind: string, name: string, action: string): Promise<{ ok: true; note?: string }> {
    if (!["restart", "stop", "start"].includes(action)) throw new HttpError(400, "不明な操作です");
    if (kind === "pm2") {
      const apps = await getPm2Apps();
      if (!apps || !apps.some((a) => a.name === name)) throw new HttpError(400, "対象外のプロセスです");
      const res = await runCommand([which("pm2")!, action, name], { timeoutMs: 60_000 });
      this.invalidate();
      if (!res.ok) throw new HttpError(500, (res.stderr || res.stdout || "pm2 が失敗しました").trim().slice(-300));
      return { ok: true };
    }
    if (kind === "systemd") {
      if (![...this.config.services, ...SELF_UNITS].includes(name)) throw new HttpError(400, "対象外のユニットです");
      if (isSelfUnitName(name)) {
        // ----------------------------------------------------
        // 自分自身は再起動のみ。止めるとポータルに戻れなくなる
        // ----------------------------------------------------
        if (action !== "restart") {
          throw new HttpError(400, "sabakan 自身は再起動のみ可能です（止めるとポータルに入れなくなります）");
        }
        spawnDetachedShell(`sleep 1; systemctl restart ${name}`);
        return { ok: true, note: "1秒後に再起動します" };
      }
      const res = await runCommand(["systemctl", action, name], { timeoutMs: 60_000 });
      this.invalidate();
      if (!res.ok) throw new HttpError(500, (res.stderr || "systemctl が失敗しました").trim().slice(-300));
      return { ok: true };
    }
    throw new HttpError(400, "不明な種別です");
  }
}

// -------------------------------
// apt 更新情報 (600 秒キャッシュ)
// -------------------------------

const UPGRADABLE_RE = /^([^/\s]+)\/\S+\s+(\S+)\s+\S+\s+\[upgradable from:\s*([^\]]+)\]/;
export function parseAptUpgradable(text: string): { name: string; new: string; old: string }[] {
  const pkgs = [];
  for (const line of text.split("\n")) {
    const m = line.match(UPGRADABLE_RE);
    if (m) pkgs.push({ name: m[1]!, new: m[2]!, old: m[3]!.trim() });
  }
  return pkgs;
}

export class UpdatesProvider {
  private cache: { ts: number; data: UpdatesResponse } | null = null;

  async get(): Promise<UpdatesResponse> {
    const now = Date.now();
    if (this.cache && now - this.cache.ts < 600_000) return this.cache.data;
    let data: UpdatesResponse;
    if (!which("apt")) {
      data = { updates: [], count: 0, rebootRequired: false, rebootPkgs: [], checkedAt: now, available: false };
    } else {
      const res = await runCommand(["apt", "list", "--upgradable"], { timeoutMs: 30_000 });
      const updates = parseAptUpgradable(res.stdout);
      let rebootPkgs: string[] = [];
      try {
        rebootPkgs = readFileSync("/var/run/reboot-required.pkgs", "utf-8")
          .split("\n").map((s) => s.trim()).filter(Boolean);
      // ------------------
      // 無ければ空
      // ------------------
      } catch { }
      data = {
        updates, count: updates.length,
        rebootRequired: existsSync("/var/run/reboot-required"),
        rebootPkgs, checkedAt: now, available: true,
      };
    }
    this.cache = { ts: now, data };
    return data;
  }
}

export function scheduleReboot(config: PortalConfig): { ok: true; note: string } {
  spawnDetachedShell(`sleep 3; ${config.rebootCmd}`);
  return { ok: true, note: "3秒後に再起動します" };
}
