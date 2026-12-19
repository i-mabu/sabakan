import type { GuardAllResponse, GuardStatus, HistoryResponse, Summary } from "../../shared/types";
import { apiGet } from "../api";
import { Badge, Bar, Empty, ErrorBox, Loading, Sparkline, useFetch } from "../components";
import { fmtDateTime, fmtNum, fmtPct, fmtRelative, fmtUptime } from "../format";
import { usePortal } from "../store";

function isAbnormal(p: Summary): "crit" | "warn" | null {
  if (!p.ok) return "crit";
  if ((p.services?.failed ?? 0) > 0 || (p.activeAlerts ?? 0) > 0) return "crit";
  if ((p.guard?.failing ?? 0) > 0) return "crit";
  if (p.guard && (p.guard.unknown > 0 || p.guard.state === "missing" || p.guard.state === "corrupt" || p.guard.state === "stale")) return "warn";
  if ((p.diskPct ?? 0) >= 90 || (p.memPct ?? 0) >= 90) return "warn";
  return null;
}

function UsageLine({ label, pct }: { label: string; pct: number | null }) {
  return (
    <div className="usage-row">
      <span className="usage-label">{label}</span>
      <Bar pct={pct} label={`${label} 使用率`} />
      <span className="usage-val">{fmtPct(pct)}</span>
    </div>
  );
}

function HostCard({ peer, spark }: { peer: Summary; spark?: HistoryResponse | null }) {
  const abnormal = isAbnormal(peer);
  const inner = (
    <>
      <div className="card-head">
        <h2>{peer.name}</h2>
        {peer.me && <Badge kind="info">この台</Badge>}
        {peer.ok ? <Badge kind="ok">稼働中</Badge> : <Badge kind="crit">到達不可</Badge>}
        {(peer.activeAlerts ?? 0) > 0 && <Badge kind="crit">アラート {peer.activeAlerts} 件</Badge>}
        {(peer.services?.failed ?? 0) > 0 && (
          <Badge kind="crit">サービス失敗 {peer.services?.failed} 件</Badge>
        )}
        {peer.guard && peer.guard.failing > 0 && (
          <Badge kind="crit">guard 異常 {peer.guard.failing} 件</Badge>
        )}
        {peer.guard?.dryRun && <Badge kind="warn">guard dry-run</Badge>}
        <span className="spacer" />
        <span className="muted small">{peer.me ? "詳細へ →" : "この台を開く ↗"}</span>
      </div>
      <div className="muted small" style={{ marginBottom: 8 }}>
        {peer.hostname ?? "—"}
        {peer.version ? ` / v${peer.version}` : ""}
      </div>
      {peer.ok ? (
        <>
          <UsageLine label="CPU" pct={peer.cpuPct} />
          <UsageLine label="MEM" pct={peer.memPct} />
          <UsageLine label="DISK" pct={peer.diskPct} />
          {peer.me && spark && (
            <div style={{ marginTop: 10 }}>
              <div className="metric-label">直近1時間 CPU / MEM</div>
              <Sparkline
                values={spark.points.map((p) => p.cpu)}
                threshold={90}
                fixedMax={100}
                label="直近1時間のCPU使用率"
                height={32}
              />
              <Sparkline
                values={spark.points.map((p) => p.mem)}
                threshold={90}
                fixedMax={100}
                label="直近1時間のメモリ使用率"
                height={32}
              />
            </div>
          )}
          <dl className="kv" style={{ marginTop: 10 }}>
            <dt>負荷 (1分)</dt>
            <dd>{fmtNum(peer.load1)}</dd>
            <dt>稼働時間</dt>
            <dd>{fmtUptime(peer.uptimeSec)}</dd>
            <dt>サービス</dt>
            <dd>
              {peer.services ? `${peer.services.total} 件（失敗 ${peer.services.failed}）` : "—"}
            </dd>
          </dl>
        </>
      ) : (
        <p className="muted" style={{ margin: 0 }}>
          {peer.error ?? "応答がありません"}
        </p>
      )}
    </>
  );
  const className = `card ${abnormal === "crit" ? "alerting" : abnormal === "warn" ? "warning" : ""}`;
  if (peer.me) {
    return (
      <a className={className} href="#/host" aria-label={`${peer.name}（この台）の詳細`}>
        {inner}
      </a>
    );
  }
  return (
    <a
      className={className}
      href={peer.url}
      target="_blank"
      rel="noreferrer"
      aria-label={`${peer.name} のポータルを新規タブで開く`}
    >
      {inner}
    </a>
  );
}


function guardBadge(g: GuardStatus) {
  if (g.state === "ok") return <Badge kind="ok">正常</Badge>;
  if (g.state === "failing") return <Badge kind="crit">異常 {g.counts.failing} 件</Badge>;
  if (g.state === "unknown") return <Badge kind="warn">不明 {g.counts.unknown} 件</Badge>;
  if (g.state === "missing") return <Badge kind="warn">未取得</Badge>;
  if (g.state === "corrupt") return <Badge kind="crit">状態ファイル破損</Badge>;
  if (g.state === "stale") return <Badge kind="warn">最終実行が古い</Badge>;
  return <Badge>無効</Badge>;
}

function GuardPanel() {
  const all = useFetch(() => apiGet<GuardAllResponse>("/api/v2/guard/all"), []);
  const hosts = (all.data?.hosts ?? []).filter(
    (h) => h.error || (h.guard && h.guard.configured),
  );
  if (!all.data || hosts.length === 0) return null; // 未設定なら非表示
  return (
    <section className="section" aria-label="自己監視 (guard) 状態">
      <h2>自己監視（guard）</h2>
      <div className="grid grid-hosts">
        {hosts.map((h) => (
          <div key={h.name} className="card">
            <div className="card-head">
              <h3>{h.name}</h3>
              {h.me && <Badge kind="info">この台</Badge>}
              {h.guard && guardBadge(h.guard)}
              {h.guard?.dryRun && <Badge kind="warn">dry-run 中</Badge>}
            </div>
            {h.error && <p className="muted" style={{ margin: 0 }}>{h.error}</p>}
            {h.guard && (
              <>
                {h.guard.error && <p className="muted small">{h.guard.error}</p>}
                <dl className="kv">
                  <dt>チェック</dt>
                  <dd>
                    {h.guard.counts.total} 件（正常 {h.guard.counts.ok} / 異常 {h.guard.counts.failing} / 不明 {h.guard.counts.unknown}）
                  </dd>
                  <dt>最終実行</dt>
                  <dd>{h.guard.lastRunAt ? `${fmtDateTime(h.guard.lastRunAt)}（${fmtRelative(h.guard.lastRunAt)}）` : "—"}</dd>
                  <dt>最終対処</dt>
                  <dd>
                    {h.guard.lastAction
                      ? `${fmtDateTime(h.guard.lastAction.at)}${h.guard.lastAction.checkId ? ` ${h.guard.lastAction.checkId}` : ""}${h.guard.lastAction.message ? `: ${h.guard.lastAction.message}` : ""}`
                      : "—"}
                  </dd>
                </dl>
                {h.guard.checks.filter((c) => c.status !== "ok").length > 0 && (
                  <ul className="small" style={{ margin: "8px 0", paddingLeft: 18 }}>
                    {h.guard.checks.filter((c) => c.status !== "ok").map((c) => (
                      <li key={c.id}>
                        {c.id}: {c.status === "failing" ? "異常" : "不明"}
                        {c.consecutiveFailures > 0 && `（連続失敗 ${c.consecutiveFailures} 回）`}
                        {c.lastDetail && <span className="muted"> {c.lastDetail}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {h.guard.recentEvents.length > 0 && (
                  <div className="small muted" style={{ marginTop: 8 }}>
                    {h.guard.recentEvents.slice(0, 5).map((e, i) => (
                      <div key={i}>
                        {fmtDateTime(e.at)} [{e.kind}]{e.checkId ? ` ${e.checkId}` : ""} {e.message}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

export default function Home() {
  const { peers, refreshPeers } = usePortal();
  const history = useFetch(() => apiGet<HistoryResponse>("/api/v2/history?range=1h"), []);

  return (
    <>
      <h1 className="page-title">ホーム</h1>
      <p className="page-sub">
        全台のサマリー
        {peers && <>（{fmtRelative(peers.checkedAt)}に確認）</>}
      </p>
      {!peers && <Loading label="各台の状態を取得中…" />}
      {peers && peers.peers.length === 0 && <Empty label="ピアが設定されていません" />}
      {peers && peers.peers.length > 0 && (
        <div className="grid grid-hosts">
          {peers.peers.map((p) => (
            <HostCard key={p.name} peer={p} spark={p.me ? history.data : undefined} />
          ))}
        </div>
      )}
      {peers && (
        <div style={{ marginTop: 16 }}>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => void refreshPeers().catch(() => undefined)}
          >
            今すぐ再確認
          </button>
        </div>
      )}
      <GuardPanel />
      {history.error && (
        <div style={{ marginTop: 16 }}>
          <ErrorBox message={`履歴の取得に失敗しました: ${history.error}`} onRetry={history.reload} />
        </div>
      )}
    </>
  );
}
