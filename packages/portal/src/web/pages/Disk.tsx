import { useState } from "react";
import type { DiskResponse } from "../../shared/types";
import { apiGet, apiPost, errMsg } from "../api";
import { Bar, Empty, ErrorBox, Loading, useFetch } from "../components";
import { fmtBytes, fmtDateTime, fmtPct, fmtRelative } from "../format";
import { usePortal } from "../store";

export default function Disk() {
  const { toast } = usePortal();
  const [path, setPath] = useState<string>("");
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [result, setResult] = useState<DiskResponse | null>(null);

  const overview = useFetch(
    () => apiGet<DiskResponse>(`/api/v2/disk${path ? `?path=${encodeURIComponent(path)}` : ""}`),
    [path],
  );
  const data = result && (!path || result.scan?.path === path) ? result : overview.data;
  const selectedPath = path || data?.scanPaths[0] || "";

  const runScan = async (force: boolean) => {
    setScanning(true);
    setScanError(null);
    try {
      const res = await apiPost<DiskResponse>("/api/v2/disk/scan", { path: selectedPath, force });
      setResult(res);
      toast(res.scanCached ? "キャッシュ済みの走査結果を表示しています" : "走査が完了しました", "success");
    } catch (e) {
      setScanError(errMsg(e));
    } finally {
      setScanning(false);
    }
  };

  return (
    <>
      <h1 className="page-title">ディスク内訳</h1>
      <p className="page-sub">マウント別使用率・inode と、大きなディレクトリ（走査は手動実行＋キャッシュ）</p>

      {overview.loading && !data ? (
        <Loading label="ディスク情報を取得中…" />
      ) : overview.error && !data ? (
        <ErrorBox message={overview.error} onRetry={overview.reload} />
      ) : data ? (
        <>
          <section aria-label="マウント別使用率">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>マウント</th><th>形式</th><th>使用量</th><th>使用率</th>
                    <th>inode 使用率</th>
                  </tr>
                </thead>
                <tbody>
                  {data.mounts.map((m) => (
                    <tr key={m.mountPoint}>
                      <td className="mono small">{m.mountPoint}<div className="muted">{m.device}</div></td>
                      <td>{m.fsType}</td>
                      <td className="num">{fmtBytes(m.used)} / {fmtBytes(m.total)}</td>
                      <td style={{ minWidth: 140 }}>
                        <Bar pct={m.pct} label={`${m.mountPoint} 使用率`} />
                        <span className="small">{fmtPct(m.pct, 1)}</span>
                      </td>
                      <td className="num">
                        {m.inodesTotal > 0 ? `${fmtPct(m.inodePct, 1)}（${m.inodesUsed.toLocaleString()} / ${m.inodesTotal.toLocaleString()}）` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.mounts.length === 0 && <Empty label="マウント情報を取得できませんでした" />}
          </section>

          <section className="section" aria-label="大きなディレクトリ">
            <h2>大きなディレクトリ Top</h2>
            <div className="toolbar">
              <label>
                走査対象
                <select value={selectedPath} onChange={(e) => { setPath(e.target.value); setResult(null); }}
                  aria-label="走査対象パス">
                  {data.scanPaths.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </label>
              <button type="button" className="btn btn-small" disabled={scanning || !selectedPath}
                onClick={() => void runScan(false)}>
                {scanning ? "走査中…" : "走査を実行"}
              </button>
              <button type="button" className="btn btn-small btn-ghost" disabled={scanning || !selectedPath}
                onClick={() => void runScan(true)}>
                キャッシュ無視で再走査
              </button>
              <span className="muted small">キャッシュ有効期間 {data.cacheTtlSec} 秒。設定 disk.paths の範囲内のみ走査します。</span>
            </div>
            {scanError && <ErrorBox message={scanError} />}
            {data.scan ? (
              <div className="card">
                <p className="muted small" style={{ marginTop: 0 }}>
                  {data.scan.path} — 合計 {fmtBytes(data.scan.totalBytes)} / ファイル {data.scan.fileCount.toLocaleString()} 件 /
                  ディレクトリ {data.scan.dirCount.toLocaleString()} 件 / {fmtDateTime(data.scan.scannedAt)}（{fmtRelative(data.scan.scannedAt)}）に走査
                  （{(data.scan.durationMs / 1000).toFixed(1)} 秒）
                  {data.scan.truncated && " ※タイムアウト/件数上限で打ち切ったため一部のみ"}
                </p>
                {data.scan.errors.length > 0 && (
                  <p className="muted small">読めなかった場所: {data.scan.errors.slice(0, 5).join(" / ")}</p>
                )}
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>ディレクトリ</th><th>サイズ</th><th>割合</th></tr></thead>
                    <tbody>
                      {data.scan.topDirs.map((d) => (
                        <tr key={d.path}>
                          <td className="mono small">{d.path}</td>
                          <td className="num">{fmtBytes(d.bytes)}</td>
                          <td style={{ minWidth: 140 }}>
                            <Bar pct={data.scan!.totalBytes ? (100 * d.bytes) / data.scan!.totalBytes : null}
                              label={`${d.path} の割合`} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {data.scan.topDirs.length === 0 && <Empty label="サブディレクトリがありません" />}
              </div>
            ) : (
              <Empty label="まだ走査していません。「走査を実行」で大きなディレクトリを調べます（自動走査はしません）" />
            )}
          </section>
        </>
      ) : null}
    </>
  );
}
