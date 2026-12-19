import { describe, expect, test } from "bun:test";
import { buildConfig, ConfigError, parseDeployTargetsEnv, parsePeersEnv } from "../src/server/config";
import { startupWarnings } from "../src/server/main";

describe("config", () => {
  test("既定値: port 8800 / bind 127.0.0.1 / peers 空 / features 全て false / root は $HOME", () => {
    const cfg = buildConfig({}, { HOME: "/home/example" });
    expect(cfg.port).toBe(8800);
    expect(cfg.bind).toBe("127.0.0.1");
    expect(cfg.peers).toEqual([]);
    expect(cfg.features).toEqual({
      terminal: false, fileWrite: false, serviceActions: false, reboot: false,
      deployRestore: false, configEdit: false, bulkActions: false, selfUpdate: false, push: false,
    });
    expect(cfg.root).toBe("/home/example");
    expect(cfg.alerts).toEqual({ cpuPct: 95, memPct: 90, diskPct: 90, cooldownMin: 30, checkPeers: true });
  });

  test("root 既定: $HOME が無ければ cwd", () => {
    const cfg = buildConfig({}, {}, { cwd: "/srv/example" });
    expect(cfg.root).toBe("/srv/example");
  });

  test("features: TOML [features] と環境変数 opt-in (環境変数が優先)", () => {
    const tomlOnly = buildConfig(
      { features: { terminal: true, fileWrite: true } }, {},
    );
    expect(tomlOnly.features).toEqual({
      terminal: true, fileWrite: true, serviceActions: false, reboot: false,
      deployRestore: false, configEdit: false, bulkActions: false, selfUpdate: false, push: false,
    });
    const envOverride = buildConfig(
      { features: { terminal: true, reboot: true } },
      {
        SABAKAN_PORTAL_ENABLE_TERMINAL: "0",
        SABAKAN_PORTAL_ENABLE_FILE_WRITE: "true",
        SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS: "1",
        SABAKAN_PORTAL_ENABLE_REBOOT: "false",
      },
    );
    expect(envOverride.features).toEqual({
      terminal: false, fileWrite: true, serviceActions: true, reboot: false,
      deployRestore: false, configEdit: false, bulkActions: false, selfUpdate: false, push: false,
    });
    expect(() => buildConfig({ features: { terminal: "yes" } }, {})).toThrow(ConfigError);
    expect(() => buildConfig({}, { SABAKAN_PORTAL_ENABLE_TERMINAL: "yes" })).toThrow(ConfigError);
  });

  test("起動時警告: 非ループバック+危険機能 / root=/", () => {
    const safe = buildConfig({}, { HOME: "/home/example" });
    expect(startupWarnings(safe, "127.0.0.1")).toEqual([]);
    // --------------------------------------------
    // 危険機能が無効なら非ループバックでも警告なし
    // --------------------------------------------
    expect(startupWarnings(safe, "100.64.0.1")).toEqual([]);
    const risky = buildConfig(
      { root: "/", features: { terminal: true } }, {},
    );
    // ------------------
    // root のみ
    // ------------------
    expect(startupWarnings(risky, "127.0.0.1")).toHaveLength(1);
    // ------------------
    // bind + root
    // ------------------
    expect(startupWarnings(risky, "100.64.0.1")).toHaveLength(2);
  });

  test("TOML 値を読む", () => {
    const cfg = buildConfig({
      name: "host-c", port: 8801, bind: "100.64.0.3", root: "/srv",
      services: ["a", "b"],
      peers: [{ name: "host-c", host: "host-c.example-tailnet.ts.net" }],
      links: [{ name: "x", url: "http://x", info: "", desc: "" }, { bad: true }],
      deployTargets: [{ name: "bot", dir: "/root/bot", protect: ["start.sh"] }],
      alerts: { cpuPct: 80, checkPeers: false },
      allowedUsers: ["user@example.com"],
    }, {});
    expect(cfg.name).toBe("host-c");
    expect(cfg.port).toBe(8801);
    expect(cfg.services).toEqual(["a", "b"]);
    expect(cfg.peers[0]!.port).toBe(8800);
    // ---------------------------
    // 不正な links は WARN + 無視
    // ---------------------------
    expect(cfg.links).toHaveLength(1);
    expect(cfg.deployTargets[0]!.protect).toContain("start.sh");
    expect(cfg.deployTargets[0]!.protect).toContain(".env");
    expect(cfg.alerts.cpuPct).toBe(80);
    expect(cfg.alerts.checkPeers).toBe(false);
  });

  test("環境変数が TOML より優先される (旧 SABAKAN_PORTAL_HOST も可)", () => {
    const cfg = buildConfig({ port: 8801, bind: "10.0.0.1" }, {
      SABAKAN_PORTAL_PORT: "9999", SABAKAN_PORTAL_HOST: "127.0.0.1",
      SABAKAN_PORTAL_SERVICES: "a, b ,c", SABAKAN_PORTAL_PEERS: "host-a=host-a.example-tailnet.ts.net,host-b=100.64.0.2:8801",
      SABAKAN_PORTAL_WEBHOOK_URL: "https://example.com/webhook",
      SABAKAN_PORTAL_ALLOWED_USERS: "a@example.com,b@example.com",
    });
    expect(cfg.port).toBe(9999);
    expect(cfg.bind).toBe("127.0.0.1");
    expect(cfg.services).toEqual(["a", "b", "c"]);
    expect(cfg.peers).toEqual([
      { name: "host-a", host: "host-a.example-tailnet.ts.net", port: 8800 },
      { name: "host-b", host: "100.64.0.2", port: 8801 },
    ]);
    expect(cfg.webhookUrl).toContain("example.com");
    expect(cfg.allowedUsers).toHaveLength(2);
  });

  test("TOML の webhook は無視される (秘密は env のみ)", () => {
    const cfg = buildConfig({ webhookUrl: "https://example.com/hook" }, {});
    expect(cfg.webhookUrl).toBeNull();
  });

  test("不正値は ConfigError", () => {
    expect(() => buildConfig({ port: 0 }, {})).toThrow(ConfigError);
    expect(() => buildConfig({ port: 70000 }, {})).toThrow(ConfigError);
    expect(() => buildConfig({}, { SABAKAN_PORTAL_PORT: "abc" })).toThrow(ConfigError);
    expect(() => buildConfig({
      peers: [{ name: "a", host: "h1" }, { name: "a", host: "h2" }],
    }, {})).toThrow(ConfigError);
    expect(() => buildConfig({ historyRetentionDays: 0 }, {})).toThrow(ConfigError);
    expect(() => buildConfig({ alerts: { cpuPct: 101 } }, {})).toThrow(ConfigError);
    expect(() => buildConfig({}, { SABAKAN_PORTAL_PEERS: "noequals" })).toThrow(ConfigError);
  });

  test("DEPLOY_TARGETS 現行書式", () => {
    const targets = parseDeployTargetsEnv("example-bot=/srv/example-bot::start.sh,other=/opt/other", "/");
    expect(targets[0]).toEqual({
      name: "example-bot", dir: "/srv/example-bot",
      protect: [".env", "venv", ".git", "__pycache__", "start.sh"],
      healthTimeoutMs: 10000, healthRetries: 3, autoRollback: true,
    });
    expect(targets[1]!.dir).toBe("/opt/other");
  });

  test("parsePeersEnv", () => {
    expect(parsePeersEnv("a=h1")).toEqual([{ name: "a", host: "h1", port: 8800 }]);
  });
});

describe("旧環境変数名の後方互換", () => {
  test("PORTAL_* が読め、新名 SABAKAN_PORTAL_* が優先される", () => {
    const legacy = buildConfig({}, { PORTAL_PORT: "8801", PORTAL_NAME: "legacy-host" });
    expect(legacy.port).toBe(8801);
    expect(legacy.name).toBe("legacy-host");
    const both = buildConfig({}, { PORTAL_PORT: "8801", SABAKAN_PORTAL_PORT: "8802" });
    expect(both.port).toBe(8802);
  });
});
