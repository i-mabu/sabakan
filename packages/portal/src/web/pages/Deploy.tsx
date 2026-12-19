import { useRef, useState } from "react";
import type {
  DeployApplyResponse,
  DeployBackupsResponse,
  DeployDiffResponse,
  DeployInspectResponse,
  DeployRestoreResponse,
  DeployTargetInfo,
  DeployTargetsResponse,
} from "../../shared/types";
import { apiGet, apiPost, apiUpload, errMsg } from "../api";
import { Badge, Empty, ErrorBox, Loading, useFetch } from "../components";
import { fmtBytes, fmtDateTime, fmtRelative } from "../format";
import { usePortal } from "../store";

interface TargetState {
  inspect?: DeployInspectResponse;
  diff?: DeployDiffResponse;
  result?: DeployApplyResponse;
  restoreResult?: DeployRestoreResponse;
  backups?: DeployBackupsResponse["backups"];
  uploadPct?: number;
  busy?: boolean;
}

function TargetCard({ target, onChanged }: { target: DeployTargetInfo; onChanged: () => void }) {
  const { meta, toast, confirm } = usePortal();
  const [state, setState] = useState<TargetState>({});
  const fileRef = useRef<HTMLInputElement>(null);

  const patch = (p: Partial<TargetState>) => setState((prev) => ({ ...prev, ...p }));

  const upload = async (file: File) => {
    patch({ busy: true, uploadPct: 0, result: undefined });
    try {
      const inspect = await apiUpload<DeployInspectResponse>(
        `/api/v2/deploy/upload?target=${encodeURIComponent(target.name)}&name=${encodeURIComponent(file.name)}`,
        file,
        (pct) => patch({ uploadPct: pct }),
      );
      patch({ inspect, diff: inspect.diff, uploadPct: undefined });
      toast(`${file.name} の検査が完了しました（${inspect.files.length} ファイル）`, "success");
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
      patch({ uploadPct: undefined });
    } finally {
      patch({ busy: false });
    }
  };

  const apply = async () => {
    const inspect = state.inspect;
    const ok = await confirm({
      title: "デプロイを反映しますか？",
      body: (
        <p>
          対象: <strong>{target.name}</strong>（<span className="mono">{target.dir}</span>）
          <br />
          {inspect
            ? `${inspect.file}: ${inspect.files.length} ファイル（合計 ${fmtBytes(inspect.total)}）を反映し、pm2 を再起動します。`
            : "ステージング済み ZIP を反映し、pm2 を再起動します。"}
          <br />
          保護対象（{target.protect.join(", ") || "なし"}）は上書きされません。反映前にバックアップを作成します。
        </p>
      ),
      confirmLabel: "反映する",
      danger: true,
    });
    if (!ok) return;
    patch({ busy: true });
    try {
      const result = await apiPost<DeployApplyResponse>("/api/v2/deploy/apply", { target: target.name });
      patch({ result, inspect: undefined });
      toast(
        result.rolledBack
          ? "ヘルスチェック失敗のため反映前へロールバックしました"
          : `${target.name} へ反映しました（コピー ${result.copied.length} / スキップ ${result.skipped.length}）`,
        result.rolledBack ? "warn" : "success",
      );
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      patch({ busy: false });
    }
  };

  const discard = async () => {
    const ok = await confirm({
      title: "ステージングを破棄しますか？",
      body: (
        <p>
          対象: <strong>{target.name}</strong>
          {target.staged && (
            <>
              {" "}/ <span className="mono">{target.staged.file}</span>
            </>
          )}
        </p>
      ),
      confirmLabel: "破棄",
      danger: true,
    });
    if (!ok) return;
    patch({ busy: true });
    try {
      await apiPost("/api/v2/deploy/discard", { target: target.name });
      patch({ inspect: undefined });
      toast("ステージングを破棄しました", "success");
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      patch({ busy: false });
    }
  };

  const loadDiff = async () => {
    try {
      const diff = await apiGet<DeployDiffResponse>(
        `/api/v2/deploy/diff?target=${encodeURIComponent(target.name)}`,
      );
      patch({ diff });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const restore = async (backupName: string) => {
    const ok = await confirm({
      title: "バックアップから復元しますか？",
      body: (
        <p>
          対象: <strong>{target.name}</strong>（<span className="mono">{target.dir}</span>）
          <br />バックアップ: <span className="mono">{backupName}</span>
          <br />
          配置先はバックアップの内容で同期され、バックアップに無いファイルは削除されます。
          保護対象（{target.protect.join(", ") || "なし"}）は現在の状態を維持します。
          復元直前の状態は安全バックアップとして保存され、ヘルスチェック失敗時は自動で戻します。
        </p>
      ),
      confirmLabel: "復元する",
      danger: true,
    });
    if (!ok) return;
    patch({ busy: true });
    try {
      const restoreResult = await apiPost<DeployRestoreResponse>("/api/v2/deploy/restore", {
        target: target.name, backup: backupName, confirm: true,
      });
      patch({ restoreResult });
      toast(
        restoreResult.rolledBack
          ? "ヘルスチェック失敗のため復元前へロールバックしました"
          : `${target.name} を復元しました（復元 ${restoreResult.restored.length} / 削除 ${restoreResult.removed.length}）`,
        restoreResult.rolledBack ? "warn" : "success",
      );
      onChanged();
      void loadBackups();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      patch({ busy: false });
    }
  };

  const loadBackups = async () => {
    try {
      const res = await apiGet<DeployBackupsResponse>(
        `/api/v2/deploy/backups?target=${encodeURIComponent(target.name)}`,
      );
      patch({ backups: res.backups });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const hasStaged = Boolean(state.inspect || target.staged);

  return (
    <section className="card" aria-label={`デプロイ対象 ${target.name}`}>
      <div className="card-head">
        <h2>{target.name}</h2>
        {target.exists ? <Badge kind="ok">ディレクトリあり</Badge> : <Badge kind="crit">ディレクトリなし</Badge>}
        <Badge kind={target.hasEnv ? "ok" : "warn"}>.env {target.hasEnv ? "あり" : "なし"}</Badge>
        <Badge kind={target.hasStart ? "ok" : "muted"}>起動スクリプト {target.hasStart ? "あり" : "なし"}</Badge>
        {target.pm2 ? (
          <Badge kind={target.pm2.status === "online" ? "ok" : "warn"}>
            pm2: {target.pm2.status}
            {target.pm2.restarts != null ? `（再起動 ${target.pm2.restarts}）` : ""}
          </Badge>
        ) : (
          <Badge>pm2: 未登録</Badge>
        )}
      </div>
      <dl className="kv">
        <dt>配置先</dt>
        <dd className="mono">{target.dir}</dd>
        <dt>保護対象</dt>
        <dd className="mono">{target.protect.join(", ") || "—"}</dd>
        <dt>最終デプロイ</dt>
        <dd>
          {target.lastDeploy
            ? `${fmtDateTime(target.lastDeploy.ts)}（${fmtRelative(target.lastDeploy.ts)}）${target.lastDeploy.file ? ` / ${target.lastDeploy.file}` : ""} / コピー ${target.lastDeploy.copied}・スキップ ${target.lastDeploy.skipped}${target.lastDeploy.backup ? ` / バックアップ ${target.lastDeploy.backup}` : ""}`
            : "なし"}
        </dd>
        <dt>ステージング</dt>
        <dd>
          {target.staged
            ? `${target.staged.file}（${fmtDateTime(target.staged.ts)}）`
            : state.inspect
              ? state.inspect.file
              : "なし"}
        </dd>
      </dl>

      <div className="btn-group" style={{ marginTop: 14 }}>
        <button type="button" className="btn btn-primary" disabled={state.busy} onClick={() => fileRef.current?.click()}>
          ZIP をアップロードして検査
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          hidden
          aria-label={`${target.name} 用 ZIP を選択`}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void upload(f);
            e.target.value = "";
          }}
        />
        {hasStaged && (
          <>
            <button type="button" className="btn btn-danger" disabled={state.busy} onClick={() => void apply()}>
              反映する
            </button>
            <button type="button" className="btn" disabled={state.busy} onClick={() => void discard()}>
              破棄
            </button>
          </>
        )}
        {hasStaged && (
          <button type="button" className="btn" disabled={state.busy} onClick={() => void loadDiff()}>
            差分プレビュー
          </button>
        )}
        <button type="button" className="btn" onClick={() => void loadBackups()}>
          バックアップ一覧
        </button>
      </div>

      {state.uploadPct != null && (
        <div className="upload-item" style={{ marginTop: 10 }}>
          <span>アップロード中…</span>
          <span className="progress" role="progressbar" aria-valuenow={state.uploadPct} aria-valuemin={0} aria-valuemax={100} aria-label="ZIP アップロード進捗">
            <div style={{ width: `${state.uploadPct}%` }} />
          </span>
          <span>{state.uploadPct}%</span>
        </div>
      )}

      {state.inspect && (
        <div style={{ marginTop: 16 }}>
          <h3>
            検査結果: <span className="mono">{state.inspect.file}</span>
          </h3>
          <p className="small muted">
            ルート: <span className="mono">{state.inspect.root || "(直下)"}</span> / {state.inspect.files.length} ファイル /
            合計 {fmtBytes(state.inspect.total)}
          </p>
          <div className="table-wrap inspect-files">
            <table>
              <thead>
                <tr>
                  <th>パス</th>
                  <th className="num">サイズ</th>
                  <th>保護</th>
                </tr>
              </thead>
              <tbody>
                {state.inspect.files.map((f) => (
                  <tr key={f.path}>
                    <td className="mono small">{f.path}</td>
                    <td className="num">{fmtBytes(f.size)}</td>
                    <td>{f.protected ? <Badge kind="warn">保護対象（上書きしない）</Badge> : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {state.diff && (
        <div style={{ marginTop: 16 }}>
          <h3>差分プレビュー</h3>
          <p className="small muted">
            追加 {state.diff.added.length} / 変更 {state.diff.modified.length} /
            同一 {state.diff.unchanged.length} / 保護対象（上書きしない）{state.diff.protectedSkipped.length} /
            削除 {state.diff.deleted.length}（反映は上書きのみ）/
            ZIP に無く残るもの {state.diff.retained.length}{state.diff.retainedTruncated ? "（一部省略）" : ""}
          </p>
          <div className="table-wrap inspect-files">
            <table>
              <thead><tr><th>種別</th><th>パス</th><th className="num">サイズ</th></tr></thead>
              <tbody>
                {state.diff.added.map((f) => (
                  <tr key={`a:${f.path}`}><td><Badge kind="ok">追加</Badge></td>
                    <td className="mono small">{f.path}</td><td className="num">{fmtBytes(f.size)}</td></tr>
                ))}
                {state.diff.modified.map((f) => (
                  <tr key={`m:${f.path}`}><td><Badge kind="warn">変更</Badge></td>
                    <td className="mono small">{f.path}</td>
                    <td className="num">{f.currentSize != null ? `${fmtBytes(f.currentSize)} → ` : ""}{fmtBytes(f.size)}</td></tr>
                ))}
                {state.diff.protectedSkipped.map((f) => (
                  <tr key={`p:${f.path}`}><td><Badge kind="warn">保護</Badge></td>
                    <td className="mono small">{f.path}</td><td className="num">{fmtBytes(f.size)}</td></tr>
                ))}
                {state.diff.retained.slice(0, 100).map((f) => (
                  <tr key={`r:${f.path}`}><td><Badge>残る{f.protected ? "（保護）" : ""}</Badge></td>
                    <td className="mono small">{f.path}</td><td className="num">{fmtBytes(f.size)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {state.restoreResult && (
        <div className="result-box" style={{ marginTop: 16 }} role="status">
          <strong>復元結果</strong>
          <div>復元元: <span className="mono">{state.restoreResult.restoredFrom}</span></div>
          <div>安全バックアップ: <span className="mono">{state.restoreResult.safetyBackup ?? "なし"}</span></div>
          <div>
            復元 {state.restoreResult.restored.length} 件 / 削除 {state.restoreResult.removed.length} 件 /
            保護維持 {state.restoreResult.protectedKept.length} 件
            {state.restoreResult.rolledBack ? " / ロールバック済み" : ""}
          </div>
          {state.restoreResult.health.configured && (
            <div>ヘルスチェック: {state.restoreResult.health.ok ? "成功" : `失敗 (${state.restoreResult.health.detail})`}</div>
          )}
          {state.restoreResult.note && <div>備考: {state.restoreResult.note}</div>}
        </div>
      )}

      {state.result && (
        <div className="result-box" style={{ marginTop: 16 }} role="status">
          <strong>反映結果</strong>
          <div>バックアップ: {state.result.backup ?? "なし"}</div>
          <div>
            pm2: {state.result.pm2 ? `${state.result.pm2.status}（再起動 ${state.result.pm2.restarts ?? "—"}）` : "—"}
          </div>
          {state.result.health?.configured && (
            <div>ヘルスチェック: {state.result.health.ok ? "成功" : `失敗 (${state.result.health.detail})`}
              {state.result.rolledBack ? "（反映前へロールバック済み）" : ""}</div>
          )}
          {state.result.note && <div>備考: {state.result.note}</div>}
          <div>コピー {state.result.copied.length} 件:</div>
          <ul className="mono small">
            {state.result.copied.slice(0, 100).map((f) => (
              <li key={f}>{f}</li>
            ))}
            {state.result.copied.length > 100 && <li>他 {state.result.copied.length - 100} 件</li>}
          </ul>
          <div>スキップ {state.result.skipped.length} 件:</div>
          <ul className="mono small">
            {state.result.skipped.slice(0, 100).map((f) => (
              <li key={f}>{f}</li>
            ))}
            {state.result.skipped.length > 100 && <li>他 {state.result.skipped.length - 100} 件</li>}
          </ul>
        </div>
      )}

      {state.backups && (
        <div style={{ marginTop: 16 }}>
          <h3>バックアップ</h3>
          {!(meta?.features.deployRestore) && (
            <p className="small muted">
              ワンクリック復元は無効です。有効化するには [features] で deployRestore=true を
              指定するか、環境変数 SABAKAN_PORTAL_ENABLE_DEPLOY_RESTORE=1 を設定して再起動してください。
            </p>
          )}
          {state.backups.length === 0 ? (
            <p className="muted">バックアップはありません。</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>名前</th>
                    <th className="num">サイズ</th>
                    <th>作成日時</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {state.backups.map((b) => (
                    <tr key={b.name}>
                      <td className="mono small">{b.name}</td>
                      <td className="num">{fmtBytes(b.size)}</td>
                      <td className="small">{fmtDateTime(b.mtime)}</td>
                      <td>
                        <button type="button" className="btn btn-small btn-danger"
                          disabled={state.busy || !(meta?.features.deployRestore)}
                          title={meta?.features.deployRestore ? "" : "features.deployRestore を有効化してください"}
                          onClick={() => void restore(b.name)}>
                          復元
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default function Deploy() {
  const { meta } = usePortal();
  const targets = useFetch(() => apiGet<DeployTargetsResponse>("/api/v2/deploy/targets"), []);

  return (
    <>
      <h1 className="page-title">デプロイ</h1>
      <p className="page-sub">ZIP をアップロードして検査し、確認後に反映します（{meta?.hostName ?? "この台"}）</p>
      {targets.loading && !targets.data ? (
        <Loading label="デプロイ対象を取得中…" />
      ) : targets.error ? (
        <ErrorBox message={targets.error} onRetry={targets.reload} />
      ) : targets.data && !targets.data.enabled ? (
        <Empty label="この台ではデプロイ機能が無効です" />
      ) : targets.data && targets.data.targets.length === 0 ? (
        <Empty label="デプロイ対象が設定されていません" />
      ) : targets.data ? (
        <div className="grid">
          {targets.data.targets.map((t) => (
            <TargetCard key={t.name} target={t} onChanged={targets.reload} />
          ))}
        </div>
      ) : null}
    </>
  );
}
