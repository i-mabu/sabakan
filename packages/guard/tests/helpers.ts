import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig } from "../src/config.ts";
import type { Providers, SystemdTimerInfo } from "../src/providers.ts";
import type { GuardConfig } from "../src/types.ts";

export function tmpStateDir(): string {
  return mkdtempSync(join(tmpdir(), "sabakan-guard-test-"));
}

export function makeConfig(stateDir: string, overrides: Record<string, unknown> = {}): GuardConfig {
  const cfg = buildConfig(
    {
      name: "host-a",
      stateDir,
      checks: [{ id: "example-bot", type: "process", manager: "pm2", target: "example-bot" }],
      ...overrides,
    },
    { SABAKAN_GUARD_WEBHOOK_URL: "https://example.com/webhook/admin", SABAKAN_GUARD_PUBLIC_WEBHOOK_URL: "https://example.com/webhook/public" },
    stateDir,
  );
  return cfg;
}

export interface FakeProviders extends Providers {
  pm2Status: string;
  pm2Fails: boolean;
  ssFails: boolean;
  connections: Map<number, number[]>;
  restartCalls: string[];
  restartFails: boolean;
  httpStatus: number;
  httpBody: string;
  diskPct: number;
  fileSizes: Map<string, number>;
  truncated: string[];
  certNotAfter: number;
  certFails: boolean;
  inodePct: number;
  inodeFails: boolean;
  listening: number[];
  listeningFails: boolean;
  timers: SystemdTimerInfo[];
  timersFails: boolean;
}

export function makeFakeProviders(): FakeProviders {
  const fake: FakeProviders = {
    pm2Status: "online",
    pm2Fails: false,
    ssFails: false,
    connections: new Map([[1234, [443]]]),
    restartCalls: [],
    restartFails: false,
    httpStatus: 200,
    httpBody: '{"status":"ok"}',
    diskPct: 50,
    fileSizes: new Map(),
    truncated: [],
    certNotAfter: 1_700_000_000_000 + 90 * 86_400_000,
    certFails: false,
    inodePct: 10,
    inodeFails: false,
    listening: [22, 443],
    listeningFails: false,
    timers: [
      {
        unit: "example.timer",
        loadState: "loaded",
        activeState: "active",
        subState: "waiting",
        result: "success",
        triggeredUnit: "example.service",
        nextElapseAt: 1_700_003_600_000,
        lastTriggerAt: 1_699_996_400_000,
        lastResult: "success",
        lastExecStatus: 0,
      },
    ],
    timersFails: false,
    async pm2List() {
      if (fake.pm2Fails) return { ok: false, error: "pm2 jlist が失敗しました (exit 1)" };
      return {
        ok: true,
        value: [
          {
            name: "example-bot",
            status: fake.pm2Status,
            pid: 1234,
            uptimeMs: 1_600_000_000_000,
          },
          { name: "example-api", status: "online", pid: 5678, uptimeMs: 1_600_000_000_000 },
        ],
      };
    },
    async systemdActive() {
      return { ok: true, value: true };
    },
    async establishedConnections() {
      if (fake.ssFails) return { ok: false, error: "ss が失敗しました (exit 1)" };
      return { ok: true, value: fake.connections };
    },
    resources() {
      return { ok: true, value: { diskUsedPct: fake.diskPct, memAvailablePct: 50, swapUsedPct: 10 } };
    },
    async httpGet() {
      return { ok: true, value: { status: fake.httpStatus, body: fake.httpBody } };
    },
    fileSize(path) {
      const size = fake.fileSizes.get(path);
      if (size === undefined) return { ok: false, error: `ファイルサイズを取得できません (${path})` };
      return { ok: true, value: size };
    },
    async restart(manager, target) {
      fake.restartCalls.push(`${manager}:${target}`);
      if (fake.restartFails) return { ok: false, error: "restart failed" };
      return { ok: true, value: `${manager} ${target} を再起動しました` };
    },
    async runCommand() {
      return { ok: true, value: { code: 0, output: "" } };
    },
    truncateFile(path) {
      fake.truncated.push(path);
      fake.fileSizes.set(path, 0);
      return { ok: true, value: `${path} を切り捨てました` };
    },
    async certificateExpiry() {
      if (fake.certFails) return { ok: false, error: "TLS 接続に失敗しました" };
      return { ok: true, value: { notAfter: fake.certNotAfter, subject: "CN=example.com" } };
    },
    inodeUsage() {
      if (fake.inodeFails) return { ok: false, error: "inode 使用率を取得できません" };
      const total = 1_000_000;
      const used = Math.round((fake.inodePct / 100) * total);
      return { ok: true, value: { usedPct: fake.inodePct, used, total, free: total - used } };
    },
    async listeningPorts(protocol) {
      if (fake.listeningFails) return { ok: false, error: "ss が失敗しました (exit 1)" };
      return {
        ok: true,
        value: fake.listening.map((port) => ({
          protocol: protocol === "udp" ? ("udp" as const) : ("tcp" as const),
          address: "0.0.0.0",
          port,
        })),
      };
    },
    async systemdTimers(units) {
      if (fake.timersFails) return { ok: false, error: "systemctl が失敗しました" };
      if (!units?.length) return { ok: true, value: fake.timers };
      return {
        ok: true,
        value: units.map(
          (u) =>
            fake.timers.find((t) => t.unit === u) ?? {
              unit: u,
              loadState: "not-found",
              activeState: "inactive",
              subState: "dead",
            },
        ),
      };
    },
  };
  return fake;
}

export interface FakeFetch {
  calls: { url: string; method: string; body: string }[];
  failNext: number;
  status: number;
  fetch: typeof fetch;
}

export function makeFakeFetch(): FakeFetch {
  const fake: FakeFetch = {
    calls: [],
    failNext: 0,
    status: 200,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      fake.calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
      });
      if (fake.failNext > 0) {
        fake.failNext -= 1;
        return new Response("error", { status: 500 });
      }
      if (fake.status !== 200) return new Response("error", { status: fake.status });
      return new Response(JSON.stringify({ id: "123456789" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  };
  return fake;
}
