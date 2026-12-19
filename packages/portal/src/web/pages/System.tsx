import { useState } from "react";
import type {
  AlertsResponse,
  AuditResponse,
  TailscalePeer,
  TailscaleResponse,
  UpdatesResponse,
} from "../../shared/types";
import { apiGet, apiPost, errMsg } from "../api";
import { Badge, Empty, ErrorBox, Loading, useFetch } from "../components";
import { fmtDateTime, fmtRelative } from "../format";
import { usePortal } from "../store";

function keyExpiryLabel(peer: TailscalePeer): string {
  if (!peer.keyExpiry) return "—";
  const ts = Date.parse(peer.keyExpiry);
  if (Number.isNaN(ts)) return peer.keyExpiry;
  return `${fmtDateTime(ts)}（${fmtRelative(ts)}）`;
}

function PeerRow({ peer, self }: { peer: TailscalePeer; self?: boolean }) {
  return (
    <tr>
      <td>
        <strong>{peer.name}</strong>
        {self && (
          <>
            {" "}
            <Badge kind="info">この台</Badge>
          </>
        )}
        <div className="muted small mono">{peer.dnsName}</div>
      </td>
      <td>{peer.online ? <Badge kind="ok">online</Badge> : <Badge kind="crit">offline</Badge>}</td>
      <td>
        {peer.direct ? (
          <Badge kind="ok">direct</Badge>
        ) : peer.relay ? (
          <Badge kind="warn">relay: {peer.relay}</Badge>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td className="mono small">{peer.ips.join(", ") || "—"}</td>
      <td>{peer.os || "—"}</td>
      <td className="small">{keyExpiryLabel(peer)}</td>
      <td className="small">
        {peer.lastSeen ? fmtDateTime(Date.parse(peer.lastSeen)) : "—"}
      </td>
    </tr>
  );
}

export default function SystemPage() {
  const { meta, toast } = usePortal();
  const [auditLimit, setAuditLimit] = useState(100);
  const [testing, setTesting] = useState(false);

  const tailscale = useFetch(() => apiGet<TailscaleResponse>("/api/v2/tailscale"), []);
  const alerts = useFetch(() => apiGet<AlertsResponse>("/api/v2/alerts"), []);
  const audit = useFetch(
    () => apiGet<AuditResponse>(`/api/v2/audit?limit=${auditLimit}`),
    [auditLimit],
  );
  const updates = useFetch(() => apiGet<UpdatesResponse>("/api/v2/updates"), []);

  const testWebhook = async () => {
    setTesting(true);
    try {
      await apiPost("/api/v2/alerts/test");
      toast("Webhook テスト通知を送信しました", "success");
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <h1 className="page-title">システム</h1>
      <p className="page-sub">
        {meta
          ? `${meta.hostName}（${meta.hostname}）/ v${meta.version}${meta.user ? ` / ${meta.user.name} (${meta.user.login})` : ""}`
          : "Tailscale・アラート・監査ログ・更新情報"}
      </p>

      <section className="section" style={{ marginTop: 0 }} aria-label="Tailscale 状態">
        <div className="card-head">
          <h2>Tailscale</h2>
          <span className="spacer" />
          <button type="button" className="btn btn-small" onClick={tailscale.reload}>
            再取得
          </button>
        </div>
        {tailscale.loading && !tailscale.data ? (
          <Loading />
        ) : tailscale.error ? (
          <ErrorBox message={tailscale.error} onRetry={tailscale.reload} />
        ) : tailscale.data && !tailscale.data.available ? (
          <Empty
            label={`Tailscale の状態を取得できません${tailscale.data.error ? `: ${tailscale.data.error}` : ""}。tailscaled が起動しているか、tailscale CLI が利用可能か確認してください。`}
          />
        ) : tailscale.data ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名前</th>
                  <th>状態</th>
                  <th>接続</th>
                  <th>IP</th>
                  <th>OS</th>
                  <th>鍵期限</th>
                  <th>最終確認</th>
                </tr>
              </thead>
              <tbody>
                {tailscale.data.self && <PeerRow peer={tailscale.data.self} self />}
                {tailscale.data.peers.map((p) => (
                  <PeerRow key={p.dnsName || p.name} peer={p} />
                ))}
                {!tailscale.data.self && tailscale.data.peers.length === 0 && (
                  <tr>
                    <td colSpan={7} className="muted">
                      ピア情報がありません
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className="section" aria-label="アラート">
        <div className="card-head">
          <h2>アラート</h2>
          {alerts.data && alerts.data.active.length > 0 && (
            <Badge kind="crit">発生中 {alerts.data.active.length} 件</Badge>
          )}
          <span className="spacer" />
          <button type="button" className="btn btn-small" onClick={alerts.reload}>
            再取得
          </button>
          <button type="button" className="btn btn-small" disabled={testing} onClick={() => void testWebhook()}>
            {testing ? "送信中…" : "Webhook テスト"}
          </button>
        </div>
        {meta && !meta.features.webhook && (
          <p className="muted small">Webhook 通知はこの台で無効です（テスト送信はエラーになる場合があります）。</p>
        )}
        {alerts.loading && !alerts.data ? (
          <Loading />
        ) : alerts.error ? (
          <ErrorBox message={alerts.error} onRetry={alerts.reload} />
        ) : alerts.data ? (
          <>
            {alerts.data.active.length === 0 ? (
              <p className="muted">発生中のアラートはありません。</p>
            ) : (
              <div className="table-wrap" style={{ marginBottom: 14 }}>
                <table>
                  <thead>
                    <tr>
                      <th>ルール</th>
                      <th>内容</th>
                      <th>発生時刻</th>
                    </tr>
                  </thead>
                  <tbody>
                    {alerts.data.active.map((a) => (
                      <tr key={a.rule}>
                        <td className="mono">{a.rule}</td>
                        <td>{a.message}</td>
                        <td className="small">
                          {fmtDateTime(a.since)}（{fmtRelative(a.since)}）
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <h3>履歴</h3>
            {alerts.data.recent.length === 0 ? (
              <Empty label="アラート履歴はありません" />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>時刻</th>
                      <th>レベル</th>
                      <th>ルール</th>
                      <th>内容</th>
                      <th className="num">値</th>
                      <th>通知</th>
                    </tr>
                  </thead>
                  <tbody>
                    {alerts.data.recent.map((a) => (
                      <tr key={a.id}>
                        <td className="small">{fmtDateTime(a.ts)}</td>
                        <td>
                          <Badge kind={a.level === "crit" ? "crit" : a.level === "warn" ? "warn" : "ok"}>
                            {a.level === "recovery" ? "復旧" : a.level}
                          </Badge>
                        </td>
                        <td className="mono small">{a.rule}</td>
                        <td>{a.message}</td>
                        <td className="num">{a.value ?? "—"}</td>
                        <td>{a.notified ? "済" : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </section>

      <section className="section" aria-label="監査ログ">
        <div className="card-head">
          <h2>監査ログ</h2>
          <span className="spacer" />
          <label className="check">
            件数
            <select
              value={auditLimit}
              onChange={(e) => setAuditLimit(Number(e.target.value))}
              aria-label="監査ログ表示件数"
            >
              {[50, 100, 200, 500].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn btn-small" onClick={audit.reload}>
            再取得
          </button>
        </div>
        {audit.loading && !audit.data ? (
          <Loading />
        ) : audit.error ? (
          <ErrorBox message={audit.error} onRetry={audit.reload} />
        ) : audit.data && audit.data.entries.length === 0 ? (
          <Empty label="監査ログはありません" />
        ) : audit.data ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>時刻</th>
                  <th>実行者</th>
                  <th>操作</th>
                  <th>詳細</th>
                  <th>結果</th>
                </tr>
              </thead>
              <tbody>
                {audit.data.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="small">{fmtDateTime(e.ts)}</td>
                    <td className="mono small">{e.actor}</td>
                    <td className="mono small">{e.action}</td>
                    <td className="small">{e.detail}</td>
                    <td>{e.ok ? <Badge kind="ok">成功</Badge> : <Badge kind="crit">失敗</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className="section" aria-label="更新情報">
        <div className="card-head">
          <h2>パッケージ更新</h2>
          <span className="spacer" />
          <button type="button" className="btn btn-small" onClick={updates.reload}>
            再確認
          </button>
        </div>
        {updates.loading && !updates.data ? (
          <Loading />
        ) : updates.error ? (
          <ErrorBox message={updates.error} onRetry={updates.reload} />
        ) : updates.data && !updates.data.available ? (
          <Empty label="この環境では apt が利用できません" />
        ) : updates.data ? (
          <>
            <p>
              更新可能: <strong>{updates.data.count} 件</strong>
              {updates.data.rebootRequired && (
                <>
                  {" "}
                  <Badge kind="warn">再起動が必要</Badge>
                  {updates.data.rebootPkgs.length > 0 && (
                    <span className="muted small">（{updates.data.rebootPkgs.join(", ")}）</span>
                  )}
                </>
              )}
              <span className="muted small"> ・ 確認 {fmtDateTime(updates.data.checkedAt)}</span>
            </p>
            {updates.data.updates.length === 0 ? (
              <Empty label="更新可能なパッケージはありません" />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>パッケージ</th>
                      <th>現在</th>
                      <th>更新後</th>
                    </tr>
                  </thead>
                  <tbody>
                    {updates.data.updates.map((u) => (
                      <tr key={u.name}>
                        <td className="mono">{u.name}</td>
                        <td className="mono small">{u.old}</td>
                        <td className="mono small">{u.new}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </section>
    </>
  );
}
