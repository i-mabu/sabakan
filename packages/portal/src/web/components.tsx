import { useEffect, useRef, useState, type ReactNode } from "react";
import { errMsg } from "./api";
import { fmtTime } from "./format";

/** 🎯 非同期取得の共通フック */
export function useFetch<T>(fn: () => Promise<T>, deps: unknown[]): {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fnRef
      .current()
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errMsg(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  return { data, error, loading, reload: () => setNonce((n) => n + 1) };
}

export function Loading({ label = "読み込み中…" }: { label?: string }) {
  return (
    <div className="state-box" role="status">
      <span className="spinner" aria-hidden="true" />
      {label}
    </div>
  );
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="state-box state-error" role="alert">
      <span>エラー: {message}</span>
      {onRetry && (
        <button type="button" className="btn btn-small" onClick={onRetry}>
          再試行
        </button>
      )}
    </div>
  );
}

export function Empty({ label }: { label: string }) {
  return <div className="state-box">{label}</div>;
}

export type BadgeKind = "ok" | "warn" | "crit" | "muted" | "info";

export function Badge({ kind = "muted", children }: { kind?: BadgeKind; children: ReactNode }) {
  return <span className={`badge badge-${kind}`}>{children}</span>;
}

export function levelClass(pct: number | null | undefined): "ok" | "warn" | "crit" | "muted" {
  if (pct == null) return "muted";
  if (pct >= 90) return "crit";
  if (pct >= 75) return "warn";
  return "ok";
}

export function Bar({ pct, label }: { pct: number | null | undefined; label?: string }) {
  const v = pct == null ? 0 : Math.min(100, Math.max(0, pct));
  return (
    <div
      className="bar"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct == null ? undefined : Math.round(v)}
    >
      <div className={`bar-fill bar-${levelClass(pct)}`} style={{ width: `${v}%` }} />
    </div>
  );
}

function segments(values: (number | null)[]): { start: number; vals: number[] }[] {
  const out: { start: number; vals: number[] }[] = [];
  let cur: { start: number; vals: number[] } | null = null;
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) {
      cur = null;
    } else if (cur) {
      cur.vals.push(v);
    } else {
      cur = { start: i, vals: [v] };
      out.push(cur);
    }
  });
  return out;
}

export function Sparkline({
  values,
  threshold,
  fixedMax,
  label,
  height = 36,
}: {
  values: (number | null)[];
  threshold?: number;
  fixedMax?: number;
  label: string;
  height?: number;
}) {
  const W = 240;
  const H = height;
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length === 0) {
    return (
      <div className="spark-empty" style={{ height }} aria-label={`${label}: データなし`}>
        データなし
      </div>
    );
  }
  const max = fixedMax ?? Math.max(...nums, threshold ?? 0, 1) * 1.1;
  const min = 0;
  const x = (i: number) => (values.length <= 1 ? W / 2 : (i / (values.length - 1)) * (W - 4) + 2);
  const y = (v: number) => H - 3 - ((Math.min(v, max) - min) / (max - min)) * (H - 6);
  const segs = segments(values);
  return (
    <svg
      className="sparkline"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      style={{ height }}
      role="img"
      aria-label={label}
    >
      {threshold != null && threshold <= max && (
        <line x1={0} x2={W} y1={y(threshold)} y2={y(threshold)} className="chart-threshold" />
      )}
      {segs.map((seg, si) =>
        seg.vals.length === 1 ? (
          <circle key={si} cx={x(seg.start)} cy={y(seg.vals[0])} r={2} className="spark-dot" />
        ) : (
          <polyline
            key={si}
            points={seg.vals.map((v, i) => `${x(seg.start + i)},${y(v)}`).join(" ")}
            className="spark-line"
          />
        ),
      )}
    </svg>
  );
}

export interface ChartSeries {
  label: string;
  colorClass: string;
  values: (number | null)[];
}

export function LineChart({
  series,
  timestamps,
  threshold,
  fixedMax,
  formatY,
  label,
}: {
  series: ChartSeries[];
  timestamps: number[];
  threshold?: number;
  fixedMax?: number;
  formatY: (v: number) => string;
  label: string;
}) {
  const W = 720;
  const H = 220;
  const padL = 64;
  const padR = 12;
  const padT = 12;
  const padB = 28;
  const all = series.flatMap((s) => s.values.filter((v): v is number => v != null && Number.isFinite(v)));
  if (all.length === 0) return <Empty label="この範囲の履歴データがありません" />;
  const max = fixedMax ?? Math.max(...all, threshold ?? 0, 1) * 1.1;
  const n = Math.max(...series.map((s) => s.values.length), 1);
  const x = (i: number) => padL + (n <= 1 ? (W - padL - padR) / 2 : (i / (n - 1)) * (W - padL - padR));
  const y = (v: number) => padT + (1 - Math.min(v, max) / max) * (H - padT - padB);
  const gridVals = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const firstTs = timestamps[0];
  const lastTs = timestamps[timestamps.length - 1];

  return (
    <div className="chart-wrap">
      <svg className="line-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        {gridVals.map((gv, i) => (
          <g key={i}>
            <line x1={padL} x2={W - padR} y1={y(gv)} y2={y(gv)} className="chart-grid" />
            <text x={padL - 6} y={y(gv) + 4} textAnchor="end" className="chart-axis">
              {formatY(gv)}
            </text>
          </g>
        ))}
        {threshold != null && threshold <= max && (
          <g>
            <line x1={padL} x2={W - padR} y1={y(threshold)} y2={y(threshold)} className="chart-threshold" />
            <text x={W - padR} y={y(threshold) - 4} textAnchor="end" className="chart-threshold-label">
              しきい値 {formatY(threshold)}
            </text>
          </g>
        )}
        {series.map((s) =>
          segments(s.values).map((seg, si) =>
            seg.vals.length === 1 ? (
              <circle key={`${s.label}-${si}`} cx={x(seg.start)} cy={y(seg.vals[0])} r={2.5} className={`chart-dot ${s.colorClass}`} />
            ) : (
              <polyline
                key={`${s.label}-${si}`}
                points={seg.vals.map((v, i) => `${x(seg.start + i)},${y(v)}`).join(" ")}
                className={`chart-line ${s.colorClass}`}
              />
            ),
          ),
        )}
        {firstTs != null && (
          <text x={padL} y={H - 8} className="chart-axis">
            {fmtTime(firstTs)}
          </text>
        )}
        {lastTs != null && (
          <text x={W - padR} y={H - 8} textAnchor="end" className="chart-axis">
            {fmtTime(lastTs)}
          </text>
        )}
      </svg>
      <div className="chart-legend">
        {series.map((s) => (
          <span key={s.label} className="legend-item">
            <span className={`legend-swatch ${s.colorClass}`} aria-hidden="true" />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

export function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("input, textarea, button")?.focus();
    return () => prev?.focus?.();
  }, []);
  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className={`modal ${wide ? "modal-wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <div className="modal-head">
          <h2 className="modal-title">{title}</h2>
          <button type="button" className="btn btn-ghost btn-small" aria-label="閉じる" onClick={onClose}>
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
