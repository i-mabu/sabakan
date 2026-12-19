// ------------------------------------------------------------
// 横断表示 (peers)。自台はローカル生成、他台は /api/v2/summary を並行取得する。
// 旧版 (v1) 互換: summary が 404 なら /api/status にフォールバックして mem/disk を拾う。
// ------------------------------------------------------------
import type { GuardSummary, PeerConfig, PeersResponse, Summary, SystemStatus } from "../shared/types";
import type { PortalConfig } from "./config";

export function peerUrl(peer: PeerConfig): string {
  const host = peer.host.includes(":") && !peer.host.startsWith("[") ? `[${peer.host}]` : peer.host;
  return `http://${host}:${peer.port ?? 8800}`;
}

export function isSelfPeer(peer: PeerConfig, config: PortalConfig, bindIp: string | null): boolean {
  if (peer.name === config.name) return true;
  if (bindIp && peer.host === bindIp) return true;
  return false;
}

export function buildLocalSummary(
  config: PortalConfig,
  status: SystemStatus,
  services: { total: number; failed: number } | null,
  activeAlerts: number | null,
  url: string,
  guard: GuardSummary | null = null,
): Summary {
  return {
    name: config.name,
    hostname: status.hostname,
    version: status.version,
    ok: true,
    me: true,
    url,
    cpuPct: status.cpuPct,
    memPct: status.mem.pct,
    diskPct: status.disk.pct,
    load1: status.load[0] ?? null,
    uptimeSec: status.uptimeSec,
    services,
    activeAlerts,
    guard,
  };
}

function emptySummary(peer: PeerConfig, error: string): Summary {
  return {
    name: peer.name, hostname: null, version: null, ok: false, me: false,
    url: peerUrl(peer), cpuPct: null, memPct: null, diskPct: null,
    load1: null, uptimeSec: null, services: null, activeAlerts: null, guard: null, error,
  };
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

async function fetchPeer(peer: PeerConfig, fetchFn: FetchFn): Promise<Summary> {
  const base = peerUrl(peer);
  try {
    const res = await fetchFn(`${base}/api/v2/summary`, { signal: AbortSignal.timeout(3000) });
    if (res.status === 404) {
      // ------------------
      // 旧版フォールバック
      // ------------------
      const old = await fetchFn(`${base}/api/status`, { signal: AbortSignal.timeout(3000) });
      if (!old.ok) return emptySummary(peer, `HTTP ${old.status}`);
      const s = (await old.json()) as Record<string, any>;
      return {
        name: peer.name,
        hostname: typeof s.hostname === "string" ? s.hostname : null,
        version: typeof s.version === "string" ? s.version : null,
        ok: true, me: false, url: base,
        cpuPct: typeof s.cpu_pct === "number" ? s.cpu_pct : null,
        memPct: typeof s.mem?.pct === "number" ? s.mem.pct : null,
        diskPct: typeof s.disk?.pct === "number" ? s.disk.pct : null,
        load1: Array.isArray(s.load) && typeof s.load[0] === "number" ? s.load[0] : null,
        uptimeSec: typeof s.uptime_sec === "number" ? s.uptime_sec : null,
        services: null, activeAlerts: null, guard: null,
      };
    }
    if (!res.ok) return emptySummary(peer, `HTTP ${res.status}`);
    const s = (await res.json()) as Partial<Summary>;
    return {
      name: peer.name,
      hostname: s.hostname ?? null,
      version: s.version ?? null,
      ok: true, me: false, url: base,
      cpuPct: s.cpuPct ?? null, memPct: s.memPct ?? null, diskPct: s.diskPct ?? null,
      load1: s.load1 ?? null, uptimeSec: s.uptimeSec ?? null,
      services: s.services ?? null, activeAlerts: s.activeAlerts ?? null, guard: s.guard ?? null,
    };
  } catch (e) {
    return emptySummary(peer, e instanceof Error ? e.name === "TimeoutError" ? "タイムアウト" : e.message : String(e));
  }
}

export async function fetchPeers(
  config: PortalConfig,
  bindIp: string | null,
  localSummary: () => Promise<Summary>,
  fetchFn: FetchFn = fetch,
): Promise<PeersResponse> {
  // --------------------------------------------
  // peers 未設定 (単一台運用) では自台のみを返す
  // --------------------------------------------
  if (config.peers.length === 0) {
    return { peers: [await localSummary()], checkedAt: Date.now() };
  }
  const peers = await Promise.all(config.peers.map(async (peer) => {
    if (isSelfPeer(peer, config, bindIp)) {
      const local = await localSummary();
      return { ...local, name: peer.name, me: true, url: peerUrl(peer) };
    }
    return fetchPeer(peer, fetchFn);
  }));
  return { peers, checkedAt: Date.now() };
}
