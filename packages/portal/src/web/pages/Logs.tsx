import { useCallback, useEffect, useRef, useState } from "react";
import type { LogSearchResponse, LogSource, LogTailResponse } from "../../shared/types";
import { apiGet, downloadUrl, errMsg } from "../api";
import { Empty, ErrorBox, Loading, useFetch } from "../components";
import { fmtTime } from "../format";
import { navigate } from "./Files";

const LINE_OPTIONS = [100, 200, 500, 1000, 2000];

function lineClass(line: string): string {
  if (/\b(error|err|fatal|critical|exception|traceback|failed|failure|panic)\b/i.test(line)) {
    return "log-line-error";
  }
  if (/\b(warn|warning|deprecated)\b/i.test(line)) return "log-line-warn";
  return "";
}


const SEARCH_KINDS = ["pm2", "journal", "guard", "file"] as const;

function CrossSearch() {
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [kinds, setKinds] = useState<Set<string>>(new Set(SEARCH_KINDS));
  const [limit, setLimit] = useState(200);
  const [result, setResult] = useState<LogSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  const params = () => new URLSearchParams({
    q: query.trim(), regex: regex ? "1" : "0", limit: String(limit),
    kinds: [...kinds].join(","),
  });
  const run = async () => {
    if (!query.trim()) return;
    setSearching(true);
    setError(null);
    try {
      setResult(await apiGet<LogSearchResponse>(`/api/v2/logs/search/all?${params().toString()}`));
    } catch (e) {
      setError(errMsg(e));
      setResult(null);
    } finally {
      setSearching(false);
    }
  };

  return (
    <section className="section" aria-label="全台横断ログ検索">
      <h2>全台横断検索</h2>
      <div className="toolbar">
        <label>
          検索文字列
          <input type="search" value={query} placeholder="全台の pm2 / journal / guard / file を検索"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void run(); }}
            aria-label="横断検索文字列" style={{ minWidth: 260 }} />
        </label>
        <label className="check">
          <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />
          正規表現
        </label>
        {SEARCH_KINDS.map((kind) => (
          <label key={kind} className="check">
            <input type="checkbox" checked={kinds.has(kind)}
              onChange={() => setKinds((prev) => {
                const next = new Set(prev);
                if (next.has(kind)) next.delete(kind); else next.add(kind);
                return next;
              })} />
            {kind}
          </label>
        ))}
        <label>
          台あたり上限
          <select value={limit} onChange={(e) => setLimit(Number(e.target.value))} aria-label="台あたりの件数上限">
            {[50, 200, 500, 1000].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button type="button" className="btn btn-small" disabled={searching || !query.trim()} onClick={() => void run()}>
          {searching ? "検索中…" : "全台検索"}
        </button>
        {result && (
          <a className="btn btn-small btn-ghost"
            href={downloadUrl(`/api/v2/logs/search/all?${params().toString()}&format=text`)}>
            結果をダウンロード
          </a>
        )}
      </div>
      {error && <ErrorBox message={error} />}
      {result && (
        <>
          <p className="muted small">
            「{result.query}」{result.regex ? "（正規表現）" : ""} — 合計 {result.totalHits} 件
            {result.truncated && "（上限で打ち切り）"} / {fmtTime(result.checkedAt)} 取得
          </p>
          {result.hosts.map((host) => (
            <div key={host.name} className="card" style={{ marginBottom: 12 }}>
              <div className="card-head">
                <h3>{host.name}</h3>
                <span className="muted small">
                  {host.ok ? `${host.hits.length} 件 / ${host.scannedSources} ソース走査${host.truncated ? " / 打ち切り" : ""}` : "失敗"}
                </span>
              </div>
              {host.error && <p className="muted" style={{ margin: 0 }}>{host.error}</p>}
              {host.errors.map((e) => <p key={e} className="muted small" style={{ margin: "2px 0" }}>部分失敗: {e}</p>)}
              {host.ok && host.hits.length === 0 && <p className="muted" style={{ margin: 0 }}>一致なし</p>}
              {host.hits.length > 0 && (
                <div className="log-view" role="log" aria-label={`${host.name} の検索結果`} style={{ height: "auto", maxHeight: 320 }}>
                  {host.hits.map((hit, i) => (
                    <div key={i} className={lineClass(hit.line)}>
                      [{hit.sourceName}] {hit.line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </section>
  );
}

export default function Logs({ initialSource }: { initialSource?: string }) {
  const sources = useFetch(() => apiGet<{ sources: LogSource[] }>("/api/v2/logs/sources"), []);
  const [source, setSource] = useState<string>(initialSource ?? "");
  const [lines, setLines] = useState(200);
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [follow, setFollow] = useState(true);
  const [result, setResult] = useState<LogTailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamed, setStreamed] = useState<string[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const scrollPosRef = useRef(0);

  // 💡 ソース一覧が来たら未選択なら先頭を選ぶ。URL指定は変化したときだけ反映
  const prevInitialRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (initialSource && initialSource !== prevInitialRef.current) {
      prevInitialRef.current = initialSource;
      setSource(initialSource);
    } else if (!source && sources.data && sources.data.sources.length > 0) {
      setSource(sources.data.sources[0].id);
    }
  }, [initialSource, sources.data, source]);

  const fetchTail = useCallback(async () => {
    if (!source) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ source, lines: String(lines) });
      if (appliedQuery) params.set("q", appliedQuery);
      const res = await apiGet<LogTailResponse>(`/api/v2/logs/tail?${params.toString()}`);
      setResult(res);
      setError(null);
      setFetchedAt(Date.now());
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [source, lines, appliedQuery]);

  useEffect(() => {
    void fetchTail();
  }, [fetchTail]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => void fetchTail(), 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh, fetchTail]);

  // 💡 SSE follow: 追記行をストリーミング受信する
  useEffect(() => {
    if (!streaming || !source) return;
    setStreamed([]);
    setStreamError(null);
    const params = new URLSearchParams({ source });
    if (appliedQuery) params.set("q", appliedQuery);
    const es = new EventSource(`/api/v2/logs/follow?${params.toString()}`);
    es.addEventListener("line", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { line: string };
        setStreamed((prev) => [...prev.slice(-1999), data.line]);
      } catch { /* ignore */ }
    });
    es.addEventListener("error", (ev) => {
      const data = (ev as MessageEvent).data as string | undefined;
      if (data) {
        try { setStreamError((JSON.parse(data) as { error: string }).error); } catch { /* ignore */ }
      }
    });
    return () => es.close();
  }, [streaming, source, appliedQuery]);

  // 🚃 スクロール: 追随ONなら最下部、OFFなら位置保持
  useEffect(() => {
    const el = viewRef.current;
    if (!el || !result) return;
    if (follow) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = scrollPosRef.current;
    }
  }, [result, follow, streamed]);

  const sourceList = sources.data?.sources ?? [];

  return (
    <>
      <h1 className="page-title">ログ</h1>
      <p className="page-sub">
        {fetchedAt ? `${fmtTime(fetchedAt)} 取得` : "未取得"}
        {result && ` ・ ${result.lines.length} 行`}
        {loading && " ・ 更新中…"}
      </p>

      <div className="toolbar">
        <label>
          ソース
          <select
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              navigate(`#/logs?source=${encodeURIComponent(e.target.value)}`);
            }}
            aria-label="ログソース"
          >
            {sourceList.length === 0 && <option value="">（なし）</option>}
            {sourceList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}（{s.kind}）
              </option>
            ))}
          </select>
        </label>
        <label>
          行数
          <select value={lines} onChange={(e) => setLines(Number(e.target.value))} aria-label="表示行数">
            {LINE_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label>
          フィルタ
          <input
            type="search"
            value={query}
            placeholder="部分文字列"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") setAppliedQuery(query.trim());
            }}
            aria-label="ログフィルタ（部分文字列）"
          />
        </label>
        <button type="button" className="btn btn-small" onClick={() => setAppliedQuery(query.trim())}>
          適用
        </button>
        {appliedQuery && (
          <button
            type="button"
            className="btn btn-small btn-ghost"
            onClick={() => {
              setQuery("");
              setAppliedQuery("");
            }}
          >
            クリア（「{appliedQuery}」）
          </button>
        )}
        <span className="spacer" />
        <label className="check">
          <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
          自動更新（5秒）
        </label>
        <label className="check">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          最下部に追随
        </label>
        <button type="button" className="btn btn-small" onClick={() => void fetchTail()} disabled={!source || loading}>
          再取得
        </button>
        <label className="check">
          <input type="checkbox" checked={streaming} onChange={(e) => setStreaming(e.target.checked)} disabled={!source} />
          ストリーミング（SSE follow）
        </label>
        {source && (
          <a className="btn btn-small btn-ghost"
            href={downloadUrl(`/api/v2/logs/download?${new URLSearchParams({ source, lines: String(lines), ...(appliedQuery ? { q: appliedQuery } : {}) }).toString()}`)}>
            ダウンロード
          </a>
        )}
      </div>

      {sources.loading && !sources.data ? (
        <Loading label="ログソースを取得中…" />
      ) : sources.error ? (
        <ErrorBox message={sources.error} onRetry={sources.reload} />
      ) : sourceList.length === 0 ? (
        <Empty label="利用可能なログソースがありません" />
      ) : error ? (
        <ErrorBox message={error} onRetry={() => void fetchTail()} />
      ) : !result ? (
        <Loading label="ログを取得中…" />
      ) : result.lines.length === 0 ? (
        <Empty label={appliedQuery ? `「${appliedQuery}」に一致する行がありません` : "ログが空です"} />
      ) : (
        <div
          ref={viewRef}
          className="log-view"
          role="log"
          aria-label={`${source} のログ`}
          onScroll={(e) => {
            scrollPosRef.current = e.currentTarget.scrollTop;
          }}
        >
          {result.lines.map((line, i) => (
            <div key={i} className={lineClass(line)}>
              {line || " "}
            </div>
          ))}
          {streamed.map((line, i) => (
            <div key={`s${i}`} className={lineClass(line)}>
              {line || " "}
            </div>
          ))}
        </div>
      )}
      {streaming && (
        <p className="muted small">
          ストリーミング中…（追記 {streamed.length} 行）{streamError && ` エラー: ${streamError}`}
        </p>
      )}
      <CrossSearch />
    </>
  );
}
