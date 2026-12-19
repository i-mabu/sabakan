import { useEffect, useState } from "react";
import type {
  BulkOperation, BulkResponse, PushStatusResponse, SelfUpdateApplyResponse,
  SelfUpdateDistributeResponse, SelfUpdateStatusResponse, SettingsSaveResponse, SettingsView,
} from "../../shared/types";
import { apiGet, apiPost, errMsg } from "../api";
import { Badge, ErrorBox, Loading, useFetch } from "../components";
import {
  canInstall, currentSubscription, onInstallAvailable, promptInstall, pushSupport,
  subscribePush, unsubscribePush,
} from "../pwa";
import { usePortal } from "../store";

const splitList = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

// ------------------------------------------
// 設定 GUI
// ------------------------------------------

function SettingsSection() {
  const { meta, toast, confirm } = usePortal();
  const view = useFetch(() => apiGet<SettingsView>("/api/v2/settings"), []);
  const [services, setServices] = useState("");
  const [alerts, setAlerts] = useState<SettingsView["alerts"] | null>(null);
  const [guard, setGuard] = useState<SettingsView["guardChecks"] | null>(null);
  const [guardServices, setGuardServices] = useState("");
  const [features, setFeatures] = useState<SettingsView["features"] | null>(null);
  const [retention, setRetention] = useState(7);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SettingsSaveResponse | null>(null);

  useEffect(() => {
    if (!view.data) return;
    setServices(view.data.services.join("\n"));
    setAlerts(view.data.alerts);
    setGuard(view.data.guardChecks);
    setGuardServices(view.data.guardChecks.services.join("\n"));
    setFeatures(view.data.features);
    setRetention(view.data.historyRetentionDays);
  }, [view.data]);

  if (view.loading && !view.data) return <Loading label="設定を取得中…" />;
  if (view.error) return <ErrorBox message={view.error} onRetry={view.reload} />;
  const v = view.data!;
  const editable = v.editable;

  const save = async () => {
    if (!alerts || !guard || !features) return;
    const enabling = (Object.keys(features) as (keyof typeof features)[])
      .filter((k) => features[k] && !v.features[k]);
    const dangerous = [
      ...enabling.map((k) => `features.${k} の有効化`),
      ...(guard.restartFailed && !v.guardChecks.restartFailed
        ? ["guard チェックの自動再起動の有効化"] : []),
    ];
    const ok = await confirm({
      title: "設定を保存しますか？",
      body: (
        <p>
          対象: <span className="mono">{v.configPath}</span>
          <br />
          保存前にバックアップを作成し、検証後に原子的に置き換えます（コメントは保持されません）。
          監視サービスとアラート閾値は即時反映、features / guard チェック / 履歴保持日数は再起動後に反映されます。
          {dangerous.length > 0 && (
            <><br /><strong>危険設定の変更: {dangerous.join(", ")}</strong></>
          )}
        </p>
      ),
      confirmLabel: "保存する",
      danger: dangerous.length > 0,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await apiPost<SettingsSaveResponse>("/api/v2/settings", {
        services: splitList(services),
        alerts,
        guardChecks: { ...guard, services: splitList(guardServices) },
        features,
        historyRetentionDays: retention,
        confirm: true,
      });
      setResult(res);
      toast("設定を保存しました", "success");
      view.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const num = (
    label: string, value: number, onChange: (n: number) => void, min: number, max: number,
    className = "",
  ) => (
    <label className={`field ${className}`}>
      <span>{label}</span>
      <input
        type="text" inputMode="numeric" value={value} disabled={!editable}
        min={min} max={max} aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );

  return (
    <section className="card" aria-label="設定">
      <div className="card-head">
        <h2>設定（{meta?.hostName ?? "この台"}）</h2>
        {editable ? <Badge kind="ok">編集可</Badge> : <Badge kind="warn">読み取り専用</Badge>}
        <Badge kind={v.webhookConfigured ? "ok" : "muted"}>
          Webhook {v.webhookConfigured ? "設定済み（環境変数）" : "未設定"}
        </Badge>
      </div>
      {!editable && (
        <p className="small muted">
          編集するには設定ファイルの [features] で configEdit=true を指定するか、
          環境変数 SABAKAN_PORTAL_ENABLE_CONFIG_EDIT=1 を設定して再起動してください。
          {v.configPath ? "" : " また、設定ファイル (portal.toml) が配置されていません。"}
        </p>
      )}
      <dl className="kv">
        <dt>設定ファイル</dt><dd className="mono">{v.configPath ?? "なし（既定値で起動中）"}</dd>
        <dt>環境変数で上書き中</dt>
        <dd>{v.envOverrides.length ? v.envOverrides.join(", ") + "（ファイル編集より環境変数が優先）" : "なし"}</dd>
        <dt>秘密情報</dt>
        <dd>Webhook URL 等は表示・保存しません（環境変数のみ）</dd>
      </dl>

      <label className="field">
        <span>監視サービス（systemd ユニット、1行1件・即時反映）</span>
        <textarea rows={Math.max(3, services.split("\n").length + 1)} value={services} disabled={!editable} aria-label="監視サービス"
          onChange={(e) => setServices(e.target.value)} />
      </label>

      {alerts && (
        <>
          <h3>アラート閾値（即時反映）</h3>
          <div className="grid grid-metrics">
            {num("CPU %", alerts.cpuPct, (n) => setAlerts({ ...alerts, cpuPct: n }), 1, 100)}
            {num("メモリ %", alerts.memPct, (n) => setAlerts({ ...alerts, memPct: n }), 1, 100)}
            {num("ディスク %", alerts.diskPct, (n) => setAlerts({ ...alerts, diskPct: n }), 1, 100)}
            {num("クールダウン（分）", alerts.cooldownMin, (n) => setAlerts({ ...alerts, cooldownMin: n }), 0, 10080)}
          </div>
          <label className="check">
            <input type="checkbox" checked={alerts.checkPeers} disabled={!editable}
              onChange={(e) => setAlerts({ ...alerts, checkPeers: e.target.checked })} />
            ピア到達不可もアラート対象にする
          </label>
        </>
      )}

      {guard && (
        <>
          <h3>guard チェック宣言（再起動後に反映）</h3>
          <p className="small muted">
            外部自己監視向けの宣言です。portal 自体は対処（自動再起動等）を実行しません。
          </p>
          <label className="check">
            <input type="checkbox" checked={guard.enabled} disabled={!editable}
              onChange={(e) => setGuard({ ...guard, enabled: e.target.checked })} />
            有効化
          </label>
          <label className="check">
            <input type="checkbox" checked={guard.restartFailed} disabled={!editable}
              onChange={(e) => setGuard({ ...guard, restartFailed: e.target.checked })} />
            失敗サービスを自動再起動する（危険設定・確認必須）
          </label>
          <div className="grid grid-metrics">
            {num("チェック間隔（分）", guard.intervalMin, (n) => setGuard({ ...guard, intervalMin: n }), 1, 1440)}
            {num("ログ切り捨て閾値 MB（0=無効）", guard.logTruncateMb, (n) => setGuard({ ...guard, logTruncateMb: n }), 0, 102400)}
          </div>
          <label className="field">
            <span>guard 監視サービス（1行1件）</span>
            <textarea rows={Math.max(2, guardServices.split("\n").length + 1)} value={guardServices} disabled={!editable} aria-label="guard 監視サービス"
              onChange={(e) => setGuardServices(e.target.value)} />
          </label>
        </>
      )}

      {features && (
        <>
          <h3>危険機能 opt-in（再起動後に反映・有効化は確認必須）</h3>
          <div className="grid grid-metrics">
            {(Object.keys(features) as (keyof typeof features)[]).map((k) => (
              <label key={k} className="check">
                <input type="checkbox" checked={features[k]} disabled={!editable}
                  onChange={(e) => setFeatures({ ...features, [k]: e.target.checked })} />
                <span className="mono">{k}</span>
              </label>
            ))}
          </div>
        </>
      )}

      {num("履歴保持日数（再起動後に反映）", retention, setRetention, 1, 3650, "field-narrow")}

      <div className="btn-group" style={{ marginTop: 12 }}>
        <button type="button" className="btn btn-primary" disabled={!editable || busy}
          onClick={() => void save()}>
          保存する
        </button>
      </div>
      {result && (
        <div className="result-box" style={{ marginTop: 12 }} role="status">
          <div>バックアップ: <span className="mono">{result.backup ?? "なし"}</span></div>
          <div>即時反映: {result.appliedLive.join(", ") || "なし"}</div>
          <div>再起動が必要: {result.restartRequired.join(", ") || "なし"}</div>
          <div>{result.note}</div>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------
// 全台一括操作
// ------------------------------------------

function BulkSection() {
  const { meta, peers, toast, confirm } = usePortal();
  const hosts = peers?.peers.map((p) => p.name) ?? (meta ? [meta.hostName] : []);
  const [selected, setSelected] = useState<string[]>([]);
  const [opType, setOpType] = useState<"updates" | "service">("updates");
  const [kind, setKind] = useState<"systemd" | "pm2">("systemd");
  const [svcName, setSvcName] = useState("");
  const [action, setAction] = useState<"start" | "stop" | "restart">("restart");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BulkResponse | null>(null);
  const enabled = meta?.features.bulkActions ?? false;

  useEffect(() => { setSelected(hosts); }, [hosts.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    const operation: BulkOperation = opType === "updates"
      ? { type: "updates" }
      : { type: "service", kind, name: svcName.trim(), action };
    const label = opType === "updates"
      ? "apt 更新確認"
      : `${kind} サービス「${svcName.trim()}」の${action === "restart" ? "再起動" : action === "start" ? "起動" : "停止"}`;
    const ok = await confirm({
      title: "全台一括操作を実行しますか？",
      body: (
        <p>
          操作: <strong>{label}</strong>
          <br />対象: <strong>{selected.join(", ") || "（未選択）"}</strong>（{selected.length} 台）
          <br />各台で個別に実行され、部分失敗は結果一覧に表示されます。
        </p>
      ),
      confirmLabel: "実行する",
      danger: opType === "service",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await apiPost<BulkResponse>("/api/v2/bulk", {
        operation, hosts: selected, confirm: true,
      });
      setResult(res);
      toast(`一括操作完了: 成功 ${res.okCount} / 失敗 ${res.failCount}`,
        res.failCount ? "warn" : "success");
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="全台一括操作">
      <div className="card-head">
        <h2>全台一括操作</h2>
        {enabled ? <Badge kind="ok">有効</Badge> : <Badge kind="warn">無効</Badge>}
      </div>
      {!enabled && (
        <p className="small muted">
          有効化するには [features] で bulkActions=true を指定するか、
          環境変数 SABAKAN_PORTAL_ENABLE_BULK_ACTIONS=1 を設定して再起動してください。
          サービス操作は各台でも serviceActions の有効化が必要です。
        </p>
      )}
      <div className="toolbar">
        <label>
          操作
          <select value={opType} disabled={!enabled} aria-label="一括操作の種類"
            onChange={(e) => setOpType(e.target.value as "updates" | "service")}>
            <option value="updates">apt 更新確認</option>
            <option value="service">サービス操作</option>
          </select>
        </label>
        {opType === "service" && (
          <>
            <label>
              種別
              <select value={kind} disabled={!enabled} aria-label="サービス種別"
                onChange={(e) => setKind(e.target.value as "systemd" | "pm2")}>
                <option value="systemd">systemd</option>
                <option value="pm2">pm2</option>
              </select>
            </label>
            <label>
              サービス名
              <input type="text" value={svcName} disabled={!enabled} aria-label="サービス名"
                placeholder="example.service" onChange={(e) => setSvcName(e.target.value)} />
            </label>
            <label>
              動作
              <select value={action} disabled={!enabled} aria-label="動作"
                onChange={(e) => setAction(e.target.value as typeof action)}>
                <option value="restart">再起動</option>
                <option value="start">起動</option>
                <option value="stop">停止</option>
              </select>
            </label>
          </>
        )}
      </div>
      <div className="btn-group" role="group" aria-label="対象ホスト">
        {hosts.map((h) => (
          <label key={h} className="check">
            <input type="checkbox" disabled={!enabled} checked={selected.includes(h)}
              onChange={(e) => setSelected(e.target.checked
                ? [...selected, h] : selected.filter((x) => x !== h))} />
            {h}
          </label>
        ))}
      </div>
      <div className="btn-group" style={{ marginTop: 12 }}>
        <button type="button" className="btn btn-primary" disabled={!enabled || busy || selected.length === 0}
          onClick={() => void run()}>
          選択した {selected.length} 台で実行
        </button>
      </div>
      {result && (
        <div className="table-wrap" style={{ marginTop: 14 }}>
          <table>
            <thead><tr><th>ホスト</th><th>結果</th><th>内容</th><th className="num">所要</th></tr></thead>
            <tbody>
              {result.results.map((r) => (
                <tr key={r.host}>
                  <td>{r.host}{r.me ? "（この台）" : ""}</td>
                  <td>{r.ok ? <Badge kind="ok">成功</Badge> : <Badge kind="crit">失敗</Badge>}</td>
                  <td className="small">{r.ok ? r.summary : r.error}</td>
                  <td className="num">{(r.durationMs / 1000).toFixed(1)}s</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------
// 自己アップデート
// ------------------------------------------

function SelfUpdateSection() {
  const { meta, peers, toast, confirm } = usePortal();
  const status = useFetch(() => apiGet<SelfUpdateStatusResponse>("/api/v2/self-update"), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [dist, setDist] = useState<SelfUpdateDistributeResponse | null>(null);
  const enabled = meta?.features.selfUpdate ?? false;
  const hosts = peers?.peers.map((p) => p.name) ?? (meta ? [meta.hostName] : []);

  const applyLocal = async (name: string, rollback: boolean) => {
    const ok = await confirm({
      title: rollback ? "旧バイナリへ戻しますか？" : "自己アップデートを実行しますか？",
      body: (
        <p>
          対象: <strong>{name}</strong>（{meta?.hostName}）
          <br />
          {rollback
            ? "保持している旧バイナリ (.prev) と入れ替えて再起動します。"
            : "宣言済み URL から取得し、SHA-256 一致を確認してから切り替えます。旧バイナリは .prev に保持され、ヘルスチェック失敗時は自動で戻します。"}
        </p>
      ),
      confirmLabel: rollback ? "戻す" : "更新する",
      danger: true,
    });
    if (!ok) return;
    setBusy(name);
    try {
      const res = await apiPost<SelfUpdateApplyResponse>(
        rollback ? "/api/v2/self-update/rollback" : "/api/v2/self-update/apply",
        { component: name, confirm: true },
      );
      toast(res.note, res.ok ? "success" : "error");
      status.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(null);
    }
  };

  const distribute = async (name: string) => {
    const ok = await confirm({
      title: "全台へ配布しますか？",
      body: (
        <p>
          コンポーネント: <strong>{name}</strong>
          <br />対象: <strong>{hosts.join(", ")}</strong>（{hosts.length} 台）
          <br />各台は自台の設定で宣言した取得元 URL + SHA-256 から取得します（各台で selfUpdate 有効化が必要）。
        </p>
      ),
      confirmLabel: "配布する",
      danger: true,
    });
    if (!ok) return;
    setBusy(name);
    try {
      const res = await apiPost<SelfUpdateDistributeResponse>("/api/v2/self-update/distribute", {
        component: name, hosts, confirm: true,
      });
      setDist(res);
      toast(`配布完了: 成功 ${res.okCount} / 失敗 ${res.failCount}`,
        res.failCount ? "warn" : "success");
      status.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card" aria-label="自己アップデート">
      <div className="card-head">
        <h2>自己アップデート</h2>
        {enabled ? <Badge kind="ok">有効</Badge> : <Badge kind="warn">無効（既定）</Badge>}
      </div>
      {!enabled && (
        <p className="small muted">
          有効化するには [features] で selfUpdate=true を指定し、
          [[updateComponents]] に取得元 URL と SHA-256 を宣言してください。
        </p>
      )}
      {status.loading && !status.data ? <Loading label="更新対象を取得中…" />
        : status.error ? <ErrorBox message={status.error} onRetry={status.reload} />
        : status.data && status.data.components.length === 0 ? (
          <p className="muted">更新対象コンポーネントが宣言されていません（[[updateComponents]]）。</p>
        ) : status.data?.components.map((c) => (
          <div key={c.name} style={{ marginTop: 12 }}>
            <div className="card-head">
              <h3>{c.name}{c.version ? ` (${c.version})` : ""}</h3>
              <Badge kind={c.installed ? "ok" : "warn"}>{c.installed ? "配置済み" : "未配置"}</Badge>
              {c.hasPrev && <Badge kind="info">旧バイナリ保持中</Badge>}
              {c.hasHealthCheck && <Badge>ヘルスチェックあり</Badge>}
            </div>
            <dl className="kv">
              <dt>取得元</dt><dd className="mono small">{c.url}</dd>
              <dt>SHA-256</dt><dd className="mono small">{c.sha256}</dd>
              <dt>配置先</dt><dd className="mono small">{c.installPath}</dd>
            </dl>
            <div className="btn-group" style={{ marginTop: 8 }}>
              <button type="button" className="btn btn-danger" disabled={!enabled || busy !== null}
                onClick={() => void applyLocal(c.name, false)}>
                この台を更新
              </button>
              <button type="button" className="btn" disabled={!enabled || busy !== null || hosts.length === 0}
                onClick={() => void distribute(c.name)}>
                全台へ配布（{hosts.length} 台）
              </button>
              {c.hasPrev && (
                <button type="button" className="btn" disabled={!enabled || busy !== null}
                  onClick={() => void applyLocal(c.name, true)}>
                  旧バイナリへ戻す
                </button>
              )}
            </div>
          </div>
        ))}
      {dist && (
        <div className="table-wrap" style={{ marginTop: 14 }}>
          <table>
            <thead><tr><th>ホスト</th><th>結果</th><th>内容</th></tr></thead>
            <tbody>
              {dist.results.map((r) => (
                <tr key={r.host}>
                  <td>{r.host}{r.me ? "（この台）" : ""}</td>
                  <td>{r.ok ? <Badge kind="ok">成功</Badge> : <Badge kind="crit">失敗</Badge>}</td>
                  <td className="small">{r.ok ? r.note : (r.error ?? r.note)}{r.rolledBack ? "（ロールバック済み）" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------
// PWA / Web Push
// ------------------------------------------

function PwaSection() {
  const { toast } = usePortal();
  const status = useFetch(() => apiGet<PushStatusResponse>("/api/v2/push"), []);
  const [installable, setInstallable] = useState(canInstall());
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const support = pushSupport();

  useEffect(() => onInstallAvailable(() => setInstallable(canInstall())), []);
  useEffect(() => {
    currentSubscription()
      .then((s) => setSubscribed(Boolean(s)))
      .catch(() => setSubscribed(false));
  }, [status.data]);

  const toggle = async () => {
    setBusy(true);
    try {
      if (subscribed) {
        await unsubscribePush();
        toast("Push 購読を解除しました", "success");
      } else {
        await subscribePush();
        toast("Push 購読を開始しました", "success");
      }
      status.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    try {
      const res = await apiPost<{ sent: number; failed: number }>("/api/v2/push/test", {});
      toast(`テスト送信: 成功 ${res.sent} / 失敗 ${res.failed}`, res.failed ? "warn" : "success");
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="PWA と Web Push">
      <div className="card-head">
        <h2>PWA / Web Push</h2>
        <Badge kind={window.isSecureContext ? "ok" : "warn"}>
          {window.isSecureContext ? "Secure Context (HTTPS/localhost)" : "HTTP（Push 不可）"}
        </Badge>
        {status.data && (
          <Badge kind={status.data.enabled ? "ok" : "warn"}>
            Push {status.data.enabled ? `有効（購読 ${status.data.subscriptions} 件）` : "無効（既定）"}
          </Badge>
        )}
      </div>
      {!support.supported && <p className="small">{support.reason}</p>}
      <p className="small muted">
        ホーム画面追加とオフライン表示（アプリシェルのみ。API はキャッシュしないため
        鮮度表示は壊れません）に対応しています。Web Push は既定無効で、
        [features] push=true の有効化と購読操作（opt-in）が必要です。
        HTTPS でない環境では Push は使えません。Tailscale Serve 手順は README を参照してください。
      </p>
      <div className="btn-group">
        <button type="button" className="btn" disabled={!installable}
          onClick={() => void promptInstall()}>
          ホーム画面に追加
        </button>
        <button type="button" className="btn btn-primary"
          disabled={busy || !support.supported || !(status.data?.enabled)}
          onClick={() => void toggle()}>
          {subscribed ? "Push 購読を解除" : "Push 購読を開始"}
        </button>
        <button type="button" className="btn" disabled={busy || !(status.data?.enabled)}
          onClick={() => void test()}>
          テスト送信
        </button>
      </div>
      {!installable && (
        <p className="small muted">
          インストールプロンプトが表示されない場合は、ブラウザメニューの
          「ホーム画面に追加 / アプリをインストール」を使ってください。
        </p>
      )}
    </section>
  );
}

export default function Admin() {
  return (
    <>
      <h1 className="page-title">管理</h1>
      <p className="page-sub">設定・全台一括操作・自己アップデート・PWA（危険機能は opt-in）</p>
      <div className="grid">
        <SettingsSection />
        <BulkSection />
        <SelfUpdateSection />
        <PwaSection />
      </div>
    </>
  );
}
