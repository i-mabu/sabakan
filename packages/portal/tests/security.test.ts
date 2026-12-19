import { describe, expect, test } from "bun:test";
import {
  checkAllowedUser, checkCsrf, checkHost, checkOrigin, getTailscaleUser,
  isAllowedHostname, normalizeHostname, type HostContext,
} from "../src/server/security";

const ctx: HostContext = { bindIp: "100.64.0.1", configName: "host-a", allowedHosts: ["portal.example.com", "*.lan"] };
const headers = (init: Record<string, string>) => new Headers(init);

describe("security", () => {
  test("normalizeHostname", () => {
    expect(normalizeHostname("Example.COM:8800")).toBe("example.com");
    expect(normalizeHostname("[::1]:8800")).toBe("::1");
    expect(normalizeHostname("host.ts.net.")).toBe("host.ts.net");
    expect(normalizeHostname("")).toBeNull();
    expect(normalizeHostname("a/b")).toBeNull();
  });

  test("Host 許可リスト", () => {
    for (const h of ["localhost", "127.0.0.1", "::1", "100.64.0.1", "host-a",
      "host-a.example-tailnet.ts.net", "portal.example.com", "nas.lan"]) {
      expect(isAllowedHostname(h, ctx)).toBe(true);
    }
    for (const h of ["evil.com", "100.64.0.2", "ts.net", "fakets.net", "host-a.evil.com", null]) {
      expect(isAllowedHostname(h, ctx)).toBe(false);
    }
    expect(checkHost(headers({ host: "evil.com" }), ctx).ok).toBe(false);
    expect(checkHost(headers({ host: "host-a.example-tailnet.ts.net:8800" }), ctx).ok).toBe(true);
    expect(checkHost(headers({}), ctx).ok).toBe(false);
  });

  test("Origin: 無ければ許可、許可ホストならポート不問、それ以外は拒否", () => {
    expect(checkOrigin(headers({}), ctx).ok).toBe(true);
    expect(checkOrigin(headers({ origin: "http://100.64.0.1:8801" }), ctx).ok).toBe(true);
    expect(checkOrigin(headers({ origin: "https://host-a.example-tailnet.ts.net" }), ctx).ok).toBe(true);
    expect(checkOrigin(headers({ origin: "https://evil.com" }), ctx).ok).toBe(false);
    expect(checkOrigin(headers({ origin: "null" }), ctx).ok).toBe(false);
  });

  test("CSRF: X-Portal-Request: 1 必須", () => {
    expect(checkCsrf(headers({ "x-portal-request": "1" })).ok).toBe(true);
    expect(checkCsrf(headers({})).ok).toBe(false);
    expect(checkCsrf(headers({ "x-portal-request": "0" })).ok).toBe(false);
  });

  test("allowedUsers: ヘッダ無しは許可、リスト外は拒否", () => {
    const allowed = ["user@example.com"];
    expect(checkAllowedUser(headers({}), allowed).ok).toBe(true);
    expect(checkAllowedUser(headers({ "tailscale-user-login": "user@example.com" }), allowed).ok).toBe(true);
    expect(checkAllowedUser(headers({ "tailscale-user-login": "other@example.com" }), allowed).ok).toBe(false);
    expect(checkAllowedUser(headers({ "tailscale-user-login": "other@example.com" }), []).ok).toBe(true);
    expect(getTailscaleUser(headers({
      "tailscale-user-login": "user@example.com", "tailscale-user-name": "User",
    }))).toEqual({ login: "user@example.com", name: "User", source: "tailscale-serve" });
  });
});
