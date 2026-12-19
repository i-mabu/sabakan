// ------------------------------------------------------------
// メトリクス履歴: 1 秒サンプルを 1 分平均に集計して sqlite へ保存する。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import type { HistoryPoint, HistoryResponse } from "../shared/types";
import type { MetricSample } from "./metrics";

export const HISTORY_RANGES: Record<string, number> = {
  "1h": 3600_000, "6h": 6 * 3600_000, "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000,
};

interface Row { ts: number; cpu: number | null; mem: number | null; disk: number | null; rx: number | null; tx: number | null; load1: number | null }
const toPoint = (r: Row): HistoryPoint => ({
  ts: r.ts, cpu: r.cpu, mem: r.mem, disk: r.disk, rxRate: r.rx, txRate: r.tx, load1: r.load1,
});

export class HistoryStore {
  constructor(private db: Database) {}

  insertMinute(p: HistoryPoint): void {
    this.db.query(
      "INSERT OR REPLACE INTO history (ts,cpu,mem,disk,rx,tx,load1) VALUES (?,?,?,?,?,?,?)",
    ).run(p.ts, p.cpu, p.mem, p.disk, p.rxRate, p.txRate, p.load1);
  }

  // ------------------------------------------------------------
  // range 内の点を返す。1h は全点、それ以外は最大約 500 点に間引く (バケット平均)。
  // ------------------------------------------------------------
  query(range: string, now = Date.now()): HistoryResponse {
    const span = HISTORY_RANGES[range];
    if (!span) throw new Error(`不明な range です: ${range}`);
    const rows = this.db.query(
      "SELECT ts,cpu,mem,disk,rx,tx,load1 FROM history WHERE ts >= ? ORDER BY ts ASC",
    ).all(now - span) as Row[];
    const points = rows.map(toPoint);
    if (range === "1h" || points.length <= 500) return { range, points };
    const bucketMs = Math.ceil(span / 500 / 60_000) * 60_000;
    const buckets = new Map<number, HistoryPoint[]>();
    for (const p of points) {
      const key = Math.floor(p.ts / bucketMs) * bucketMs;
      const arr = buckets.get(key) ?? [];
      arr.push(p); buckets.set(key, arr);
    }
    const avg = (vals: (number | null)[]) => {
      const v = vals.filter((x): x is number => x !== null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const downsampled = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([ts, arr]) => ({
      ts,
      cpu: avg(arr.map((p) => p.cpu)), mem: avg(arr.map((p) => p.mem)),
      disk: avg(arr.map((p) => p.disk)), rxRate: avg(arr.map((p) => p.rxRate)),
      txRate: avg(arr.map((p) => p.txRate)), load1: avg(arr.map((p) => p.load1)),
    }));
    return { range, points: downsampled };
  }

  rotate(retentionDays: number, now = Date.now()): number {
    const res = this.db.query("DELETE FROM history WHERE ts < ?")
      .run(now - retentionDays * 24 * 3600_000);
    return Number(res.changes);
  }
}

// ------------------------------------------------------------
// 1 秒サンプルを分単位で平均し、分の切り替わりで HistoryStore へ書き込む。
// ------------------------------------------------------------
export class MinuteAggregator {
  private bucketStart: number | null = null;
  private acc: Record<string, { sum: number; n: number }> = {};

  constructor(private store: HistoryStore) {}

  add(s: MetricSample): void {
    const minute = Math.floor(s.ts / 60_000) * 60_000;
    if (this.bucketStart === null) this.bucketStart = minute;
    if (minute !== this.bucketStart) {
      this.flush();
      this.bucketStart = minute;
    }
    const fields: [string, number | null][] = [
      ["cpu", s.cpuPct], ["mem", s.memPct], ["disk", s.diskPct],
      ["rx", s.rxRate], ["tx", s.txRate], ["load1", s.load1],
    ];
    for (const [k, v] of fields) {
      if (v === null || Number.isNaN(v)) continue;
      const a = this.acc[k] ?? { sum: 0, n: 0 };
      a.sum += v; a.n += 1; this.acc[k] = a;
    }
  }

  flush(): void {
    if (this.bucketStart === null) return;
    const get = (k: string) => {
      const a = this.acc[k];
      return a && a.n ? a.sum / a.n : null;
    };
    try {
      this.store.insertMinute({
        ts: this.bucketStart, cpu: get("cpu"), mem: get("mem"), disk: get("disk"),
        rxRate: get("rx"), txRate: get("tx"), load1: get("load1"),
      });
    } catch (e) {
      console.error("[portal] history insert failed:", e);
    }
    this.acc = {};
    this.bucketStart = null;
  }
}
