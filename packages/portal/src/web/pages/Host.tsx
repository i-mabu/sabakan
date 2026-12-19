import { useState } from "react";
import {
  isSelfUnitName,
  type HistoryResponse,
  type ServiceInfo,
  type UpdatesResponse,
} from "../../shared/types";
import { apiGet, apiPost, errMsg } from "../api";
import {
  Badge,
  Bar,
  Empty,
  ErrorBox,
  LineChart,
  Loading,
  Sparkline,
  useFetch,
  type ChartSeries,
} from "../components";
import { fmtBytes, fmtDateTime, fmtNum, fmtPct, fmtRate, fmtUptime } from "../format";
import { usePortal } from "../store";

type Range = "1h" | "6h" | "24h" | "7d";
type MetricKey = "cpu" | "mem" | "disk" | "net" | "load";

const RANGES: { value: Range; label: string }[] = [
  { value: "1h", label: "1時間" },
  { value: "6h", label: "6時間" },
  { value: "24h", label: "24時間" },
  { value: "7d", label: "7日" },
];

export function serviceStateBadge(state: string) {
  if (["active", "online", "running"].includes(state)) return <Badge kind="ok">{state}</Badge>;
  if (["failed", "errored"].includes(state)) return <Badge kind="crit">{state}</Badge>;
  if (["inactive", "stopped", "dead"].includes(state)) return <Badge kind="muted">{state}</Badge>;
  return <Badge kind="warn">{state}</Badge>;
}

export async function runServiceAction(
  svc: ServiceInfo,
  action: "start" | "stop" | "restart",
  confirmFn: ReturnType<typeof usePortal>["confirm"],
  toast: ReturnType<typeof usePortal>["toast"],
  after?: () => Promise<void>,
): Promise<void> {
  const label = action === "start" ? "起動" : action === "stop" ? "停止" : "再起動";
  if (action !== "start") {
    const ok = await confirmFn({
      title: `サービスを${label}しますか？`,
      body: (
        <p>
          対象: <strong>{svc.name}</strong>（{svc.kind} / 現在 {svc.state}）
          {isSelfUnitName(svc.name) && (
            <>
              <br />
              このポータル自身を再起動します。数秒間接続が切れます。
            </>
          )}
        </p>
      ),
      confirmLabel: label,
      danger: action === "stop",
    });
    if (!ok) return;
  }
  try {
    await apiPost("/api/v2/services/action", { kind: svc.kind, name: svc.name, action });
    toast(`${svc.name} を${label}しました`, "success");
    await after?.().catch(() => undefined);
  } catch (e) {
    toast(errMsg(e), "error");
  }
}

export default function Host() {
  const { meta, status, services, toast, confirm, refreshServices } = usePortal();
  const [range, setRange] = useState<Range>("1h");
  const [metric, setMetric] = useState<MetricKey>("cpu");
  const [busySvc, setBusySvc] = useState<string | null>(null);

  const history1h = useFetch(() => apiGet<HistoryResponse>("/api/v2/history?range=1h"), []);
  const history = useFetch(
    () => apiGet<HistoryResponse>(`/api/v2/history?range=${range}`),
    [range],
  );
  const updates = useFetch(() => apiGet<UpdatesResponse>("/api/v2/updates"), []);

  if (!status) return <Loading label="ステータスを取得中…" />;

  const pts1h = history1h.data?.points ?? [];
  const pts = history.data?.points ?? [];

  const chartConfig: Record<
    MetricKey,
    { title: string; series: ChartSeries[]; threshold?: number; fixedMax?: number; formatY: (v: number) => string }
  > = {
    cpu: {
      title: "CPU 使用率",
      series: [{ label: "CPU %", colorClass: "series-1", values: pts.map((p) => p.cpu) }],
      threshold: 90,
      fixedMax: 100,
      formatY: (v) => `${Math.round(v)}%`,
    },
    mem: {
      title: "メモリ使用率",
      series: [{ label: "MEM %", colorClass: "series-1", values: pts.map((p) => p.mem) }],
      threshold: 90,
      fixedMax: 100,
      formatY: (v) => `${Math.round(v)}%`,
    },
    disk: {
      title: "ディスク使用率",
      series: [{ label: "DISK %", colorClass: "series-1", values: pts.map((p) => p.disk) }],
      threshold: 90,
      fixedMax: 100,
      formatY: (v) => `${Math.round(v)}%`,
    },
    net: {
      title: "ネットワーク速度",
      series: [
        { label: "受信", colorClass: "series-1", values: pts.map((p) => p.rxRate) },
        { label: "送信", colorClass: "series-2", values: pts.map((p) => p.txRate) },
      ],
      formatY: (v) => fmtRate(v),
    },
    load: {
      title: "負荷 (load average 1分)",
      series: [{ label: "load1", colorClass: "series-1", values: pts.map((p) => p.load1) }],
      threshold: status.cpuCores,
      formatY: (v) => v.toFixed(1),
    },
  };
  const chart = chartConfig[metric];

  const metricCards: {
    key: MetricKey;
    label: string;
    big: string;
    sub: string;
    pct?: number | null;
    spark: (number | null)[];
    sparkThreshold?: number;
    sparkFixedMax?: number;
  }[] = [
    {
      key: "cpu",
      label: "CPU",
      big: fmtPct(status.cpuPct, 1),
      sub: `${status.cpuCores} コア / load ${status.load.map((l) => l.toFixed(2)).join(" · ")}`,
      pct: status.cpuPct,
      spark: pts1h.map((p) => p.cpu),
      sparkThreshold: 90,
      sparkFixedMax: 100,
    },
    {
      key: "mem",
      label: "メモリ",
      big: fmtPct(status.mem.pct, 1),
      sub: `${fmtBytes(status.mem.used)} / ${fmtBytes(status.mem.total)}（空き ${fmtBytes(status.mem.available)}）`,
      pct: status.mem.pct,
      spark: pts1h.map((p) => p.mem),
      sparkThreshold: 90,
      sparkFixedMax: 100,
    },
    {
      key: "disk",
      label: `ディスク (${status.disk.path})`,
      big: fmtPct(status.disk.pct, 1),
      sub: `${fmtBytes(status.disk.used)} / ${fmtBytes(status.disk.total)}（空き ${fmtBytes(status.disk.free)}）`,
      pct: status.disk.pct,
      spark: pts1h.map((p) => p.disk),
      sparkThreshold: 90,
      sparkFixedMax: 100,
    },
    {
      key: "net",
      label: "ネットワーク",
      big: `↓ ${fmtRate(status.net.rxRate)}`,
      sub: `↑ ${fmtRate(status.net.txRate)} / 累計 ↓${fmtBytes(status.net.rxTotal)} ↑${fmtBytes(status.net.txTotal)}`,
      spark: pts1h.map((p) => p.rxRate),
    },
    {
      key: "load",
      label: "負荷 / 稼働時間",
      big: fmtNum(status.load[0]),
      sub: `1分 / 5分 ${fmtNum(status.load[1])} / 15分 ${fmtNum(status.load[2])} ・ 稼働 ${fmtUptime(status.uptimeSec)}`,
      spark: pts1h.map((p) => p.load1),
      sparkThreshold: status.cpuCores,
    },
  ];

  const doReboot = async () => {
    const hostName = meta?.hostName ?? status.hostName;
    const ok = await confirm({
      title: "サーバーを再起動しますか？",
      body: (
        <p>
          対象: <strong>{hostName}</strong>（{status.hostname}）
          <br />
          再起動中はこのポータルを含む全サービスが停止します。
        </p>
      ),
      confirmLabel: "再起動する",
      danger: true,
      typeToConfirm: hostName,
    });
    if (!ok) return;
    try {
      await apiPost("/api/v2/reboot");
      toast("再起動を要求しました", "success");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const svcAction = async (svc: ServiceInfo, action: "start" | "stop" | "restart") => {
    setBusySvc(`${svc.kind}:${svc.name}`);
    try {
      await runServiceAction(svc, action, confirm, toast, refreshServices);
    } finally {
      setBusySvc(null);
    }
  };

  return (
    <>
      <h1 className="page-title">
        {status.hostName} <span className="muted small">({status.hostname} / v{status.version})</span>
      </h1>
      <p className="page-sub">
        稼働時間 {fmtUptime(status.uptimeSec)} ・ {fmtDateTime(status.time)} 時点
      </p>

      <div className="grid grid-metrics">
        {metricCards.map((c) => (
          <button
            key={c.key}
            type="button"
            className={`card metric-card ${metric === c.key ? "selected" : ""}`}
            aria-pressed={metric === c.key}
            aria-label={`${c.label} の履歴グラフを表示`}
            onClick={() => setMetric(c.key)}
          >
            <div className="metric-label">{c.label}</div>
            <div className="metric-big">{c.big}</div>
            {c.pct !== undefined && <Bar pct={c.pct} label={`${c.label} 使用率`} />}
            <div className="muted small" style={{ margin: "6px 0" }}>{c.sub}</div>
            <Sparkline
              values={c.spark}
              threshold={c.sparkThreshold}
              fixedMax={c.sparkFixedMax}
              label={`${c.label} 直近1時間`}
            />
          </button>
        ))}
        <div className="card">
          <div className="metric-label">スワップ</div>
          <div className="metric-big">{fmtPct(status.swap.pct, 1)}</div>
          <Bar pct={status.swap.pct} label="スワップ使用率" />
          <div className="muted small" style={{ marginTop: 6 }}>
            {status.swap.total > 0
              ? `${fmtBytes(status.swap.used)} / ${fmtBytes(status.swap.total)}`
              : "スワップなし"}
          </div>
        </div>
      </div>

      <section className="section card" aria-label="履歴グラフ">
        <div className="card-head">
          <h2>{chart.title}</h2>
          <span className="spacer" />
          <div className="seg" role="group" aria-label="表示範囲">
            {RANGES.map((r) => (
              <button
                key={r.value}
                type="button"
                aria-pressed={range === r.value}
                onClick={() => setRange(r.value)}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        {history.loading && !history.data ? (
          <Loading label="履歴を取得中…" />
        ) : history.error ? (
          <ErrorBox message={history.error} onRetry={history.reload} />
        ) : (
          <LineChart
            series={chart.series}
            timestamps={pts.map((p) => p.ts)}
            threshold={chart.threshold}
            fixedMax={chart.fixedMax}
            formatY={chart.formatY}
            label={`${chart.title}（${range}）`}
          />
        )}
      </section>

      <section className="section" aria-label="サービス">
        <h2>サービス</h2>
        {!services ? (
          <Loading label="サービスを取得中…" />
        ) : services.services.length === 0 ? (
          <Empty
            label={`監視対象サービスがありません（systemd: ${services.available.systemd ? "利用可" : "利用不可"} / pm2: ${services.available.pm2 ? "利用可" : "利用不可"}）`}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名前</th>
                  <th>種別</th>
                  <th>状態</th>
                  <th className="num">再起動</th>
                  <th className="num">メモリ</th>
                  <th className="num">稼働</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {services.services.map((svc) => {
                  const isSelf = isSelfUnitName(svc.name);
                  const busy = busySvc === `${svc.kind}:${svc.name}`;
                  return (
                    <tr key={`${svc.kind}:${svc.name}`}>
                      <td>
                        <strong>{svc.name}</strong>
                        {svc.sub && <div className="muted small">{svc.sub}</div>}
                      </td>
                      <td><Badge>{svc.kind}</Badge></td>
                      <td>{serviceStateBadge(svc.state)}</td>
                      <td className="num">{svc.restarts ?? "—"}</td>
                      <td className="num">{svc.memoryBytes != null ? fmtBytes(svc.memoryBytes) : "—"}</td>
                      <td className="num">{svc.uptimeSec != null ? fmtUptime(svc.uptimeSec) : "—"}</td>
                      <td>
                        {meta?.features.serviceActions ? (
                        <div className="btn-group">
                          {!isSelf && (
                            <>
                              <button type="button" className="btn btn-small" disabled={busy} onClick={() => void svcAction(svc, "start")}>
                                起動
                              </button>
                              <button type="button" className="btn btn-small" disabled={busy} onClick={() => void svcAction(svc, "stop")}>
                                停止
                              </button>
                            </>
                          )}
                          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void svcAction(svc, "restart")}>
                            再起動
                          </button>
                        </div>
                        ) : (
                          <span className="muted small">操作無効</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-label="プロセス上位">
        <h2>プロセス上位</h2>
        {status.processes.length === 0 ? (
          <Empty label="プロセス情報がありません" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="num">PID</th>
                  <th>名前</th>
                  <th className="num">CPU %</th>
                  <th className="num">MEM %</th>
                  <th className="num">RSS</th>
                </tr>
              </thead>
              <tbody>
                {status.processes.map((p) => (
                  <tr key={p.pid}>
                    <td className="num">{p.pid}</td>
                    <td className="mono">{p.name}</td>
                    <td className="num">{p.cpu.toFixed(1)}</td>
                    <td className="num">{p.mem.toFixed(1)}</td>
                    <td className="num">{fmtBytes(p.rss)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid grid-hosts section">
        <section className="card" aria-label="パッケージ更新">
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
            <p className="muted">この環境では apt が利用できません。</p>
          ) : updates.data ? (
            <>
              <p style={{ marginTop: 0 }}>
                更新可能: <strong>{updates.data.count} 件</strong>
                {updates.data.rebootRequired && (
                  <>
                    {" "}
                    <Badge kind="warn">再起動が必要</Badge>
                  </>
                )}
              </p>
              {updates.data.rebootPkgs.length > 0 && (
                <p className="small muted">再起動要因: {updates.data.rebootPkgs.join(", ")}</p>
              )}
              <p className="small muted">確認: {fmtDateTime(updates.data.checkedAt)}</p>
              {updates.data.updates.length > 0 && (
                <div className="inspect-files">
                  <table>
                    <thead>
                      <tr><th>パッケージ</th><th>現在</th><th>更新後</th></tr>
                    </thead>
                    <tbody>
                      {updates.data.updates.slice(0, 50).map((u) => (
                        <tr key={u.name}>
                          <td className="mono">{u.name}</td>
                          <td className="mono small">{u.old}</td>
                          <td className="mono small">{u.new}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {updates.data.updates.length > 50 && (
                    <p className="small muted">他 {updates.data.updates.length - 50} 件（システム画面で全件表示）</p>
                  )}
                </div>
              )}
            </>
          ) : null}
        </section>

        <section className="card" aria-label="リンク集と操作">
          <h2>リンク集</h2>
          {meta && meta.links.length > 0 ? (
            <div className="link-chips">
              {meta.links.map((l) => (
                <a key={`${l.name}-${l.url}`} className="link-chip" href={l.url} target="_blank" rel="noreferrer">
                  <span className="link-name">{l.name}</span>
                  {(l.desc || l.info) && <span className="link-desc">{l.desc || l.info}</span>}
                </a>
              ))}
            </div>
          ) : (
            <p className="muted">リンクが設定されていません。</p>
          )}
          {meta?.features.reboot && (
            <>
              <h2 style={{ marginTop: 24 }}>危険な操作</h2>
              <button type="button" className="btn btn-danger" onClick={() => void doReboot()}>
                サーバーを再起動
              </button>
            </>
          )}
        </section>
      </div>
    </>
  );
}
