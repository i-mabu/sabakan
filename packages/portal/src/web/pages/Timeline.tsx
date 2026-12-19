import { useState } from "react";
import type { TimelineKind, TimelineResponse } from "../../shared/types";
import { apiGet } from "../api";
import { Badge, Empty, ErrorBox, Loading, useFetch } from "../components";
import { fmtDateTime, fmtRelative } from "../format";

const RANGES = [
  { label: "6時間", ms: 6 * 3600_000 },
  { label: "24時間", ms: 24 * 3600_000 },
  { label: "7日", ms: 7 * 24 * 3600_000 },
  { label: "30日", ms: 30 * 24 * 3600_000 },
];
const KIND_LABEL: Record<TimelineKind, string> = {
  metric: "メトリクス超過", guard: "guard", deploy: "デプロイ", audit: "監査", alert: "アラート",
};
const ALL_KINDS = Object.keys(KIND_LABEL) as TimelineKind[];

export default function Timeline() {
  const [rangeMs, setRangeMs] = useState(RANGES[1]!.ms);
  const [kinds, setKinds] = useState<Set<TimelineKind>>(new Set(ALL_KINDS));
  const [nonce, setNonce] = useState(0);

  const data = useFetch(() => {
    const to = Date.now();
    const params = new URLSearchParams({
      from: String(to - rangeMs), to: String(to),
      kinds: [...kinds].join(","), limit: "300",
    });
    return apiGet<TimelineResponse>(`/api/v2/timeline?${params.toString()}`);
  }, [rangeMs, kinds, nonce]);

  const toggle = (kind: TimelineKind) => {
    setKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind); else next.add(kind);
      return next.size ? next : prev;
    });
  };

  return (
    <>
      <h1 className="page-title">障害タイムライン</h1>
      <p className="page-sub">
        この台のメトリクスしきい値超過・guard イベント・デプロイ・監査・アラートを時系列で統合表示
      </p>
      <div className="toolbar">
        <span className="seg" role="group" aria-label="期間">
          {RANGES.map((r) => (
            <button key={r.label} type="button" aria-pressed={rangeMs === r.ms}
              onClick={() => setRangeMs(r.ms)}>
              {r.label}
            </button>
          ))}
        </span>
        {ALL_KINDS.map((kind) => (
          <label key={kind} className="check">
            <input type="checkbox" checked={kinds.has(kind)} onChange={() => toggle(kind)} />
            {KIND_LABEL[kind]}
          </label>
        ))}
        <span className="spacer" />
        <button type="button" className="btn btn-small" onClick={() => setNonce((n) => n + 1)}>
          再取得
        </button>
      </div>

      {data.loading && !data.data ? (
        <Loading label="タイムラインを取得中…" />
      ) : data.error ? (
        <ErrorBox message={data.error} onRetry={data.reload} />
      ) : data.data && data.data.items.length === 0 ? (
        <Empty label="この期間のイベントはありません" />
      ) : data.data ? (
        <>
          {data.data.errors.map((e) => (
            <div key={e} className="banner-error" role="alert">部分的に取得できませんでした: {e}</div>
          ))}
          {data.data.truncated && (
            <p className="muted small">件数上限のため古いイベントは省略されています。期間を絞ってください。</p>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>時刻</th><th>種別</th><th>内容</th></tr>
              </thead>
              <tbody>
                {data.data.items.map((item) => (
                  <tr key={item.id}>
                    <td className="small" style={{ whiteSpace: "nowrap" }}>
                      {fmtDateTime(item.ts)}
                      <div className="muted">{fmtRelative(item.ts)}</div>
                      {item.endTs && item.endTs > item.ts && (
                        <div className="muted">〜 {fmtDateTime(item.endTs)}</div>
                      )}
                    </td>
                    <td>
                      <Badge kind={item.level === "crit" ? "crit" : item.level === "warn" ? "warn" : item.level === "recovery" ? "ok" : "info"}>
                        {KIND_LABEL[item.kind]}
                      </Badge>
                    </td>
                    <td>
                      <strong>{item.title}</strong>
                      {item.detail && <div className="muted small">{item.detail}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </>
  );
}
