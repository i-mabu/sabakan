// ------------------------------------------------------------
// tailscale status --json の解析。CLI が無ければ available=false で劣化動作。
// ------------------------------------------------------------
import type { TailscalePeer, TailscaleResponse } from "../shared/types";
import { runCommand, which } from "./exec";

interface RawPeer {
  HostName?: string; DNSName?: string; TailscaleIPs?: string[]; Online?: boolean;
  OS?: string; Relay?: string; CurAddr?: string; LastSeen?: string; KeyExpiry?: string;
}

function toPeer(raw: RawPeer): TailscalePeer {
  return {
    name: raw.HostName ?? "",
    dnsName: (raw.DNSName ?? "").replace(/\.$/, ""),
    ips: raw.TailscaleIPs ?? [],
    online: raw.Online ?? false,
    os: raw.OS ?? "",
    relay: raw.Relay ?? "",
    direct: Boolean(raw.CurAddr),
    lastSeen: raw.LastSeen && !raw.LastSeen.startsWith("0001-") ? raw.LastSeen : null,
    keyExpiry: raw.KeyExpiry && !raw.KeyExpiry.startsWith("0001-") ? raw.KeyExpiry : null,
  };
}

export function parseTailscaleStatus(json: unknown): TailscaleResponse {
  const root = (json ?? {}) as { Self?: RawPeer; Peer?: Record<string, RawPeer> };
  return {
    available: true,
    self: root.Self ? toPeer(root.Self) : null,
    peers: Object.values(root.Peer ?? {}).map(toPeer)
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function getTailscaleStatus(): Promise<TailscaleResponse> {
  if (!which("tailscale")) return { available: false, self: null, peers: [], error: "tailscale コマンドがありません" };
  const res = await runCommand(["tailscale", "status", "--json"], { timeoutMs: 5000 });
  if (!res.stdout.trim()) {
    return { available: false, self: null, peers: [], error: (res.stderr || "tailscale status に失敗しました").trim().slice(-300) };
  }
  try {
    return parseTailscaleStatus(JSON.parse(res.stdout));
  } catch (e) {
    return { available: false, self: null, peers: [], error: `tailscale status の解析に失敗: ${e instanceof Error ? e.message : e}` };
  }
}

// ------------------------------------------------------
// `tailscale ip -4` で自台 IP を検出する (失敗時 null)。
// ------------------------------------------------------
export async function detectTailscaleIp(timeoutMs = 2000): Promise<string | null> {
  if (!which("tailscale")) return null;
  const res = await runCommand(["tailscale", "ip", "-4"], { timeoutMs });
  const ip = res.stdout.trim().split("\n")[0]?.trim();
  return ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null;
}
