import { useEffect, useRef, useState } from "react";
import type { FileEntry, FilesResponse, ReadResponse } from "../../shared/types";
import { apiGet, apiPost, apiUpload, errMsg } from "../api";
import { Badge, Empty, ErrorBox, Loading, Modal, useFetch } from "../components";
import { fmtBytes, fmtDateTime, joinPath, parentPath } from "../format";
import { usePortal } from "../store";

interface UploadState {
  id: number;
  name: string;
  pct: number;
  done: boolean;
  error?: string;
}

export function navigate(hash: string) {
  window.location.hash = hash;
}

export default function Files({ path }: { path: string }) {
  const { toast, confirm, meta } = usePortal();
  // 💡 書込み系は opt-in (features.fileWrite)。無効時は閲覧・ダウンロードのみ。
  const canWrite = meta?.features.fileWrite ?? false;
  const listing = useFetch(
    () => apiGet<FilesResponse>(`/api/v2/files?path=${encodeURIComponent(path)}`),
    [path],
  );
  const [editor, setEditor] = useState<{ path: string; content: string; original: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [nameModal, setNameModal] = useState<
    | { mode: "mkdir" }
    | { mode: "rename"; entry: FileEntry }
    | null
  >(null);
  const [nameInput, setNameInput] = useState("");
  const [uploads, setUploads] = useState<UploadState[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadIdRef = useRef(0);

  const dirty = editor !== null && editor.content !== editor.original;

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const goTo = (p: string) => navigate(`#/files?path=${encodeURIComponent(p)}`);

  const openFile = async (entry: FileEntry) => {
    const full = joinPath(path, entry.name);
    try {
      const res = await apiGet<ReadResponse>(`/api/v2/files/read?path=${encodeURIComponent(full)}`);
      setEditor({ path: res.path, content: res.content, original: res.content });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const closeEditor = async () => {
    if (dirty) {
      const ok = await confirm({
        title: "未保存の変更を破棄しますか？",
        body: <p>{editor?.path} に未保存の変更があります。</p>,
        confirmLabel: "破棄して閉じる",
        danger: true,
      });
      if (!ok) return;
    }
    setEditor(null);
  };

  const saveEditor = async () => {
    if (!editor) return;
    setSaving(true);
    try {
      await apiPost("/api/v2/files/save", { path: editor.path, content: editor.content });
      setEditor({ ...editor, original: editor.content });
      toast(`${editor.path} を保存しました`, "success");
      listing.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async (entry: FileEntry) => {
    const full = joinPath(path, entry.name);
    const ok = await confirm({
      title: entry.dir ? "フォルダを削除しますか？" : "ファイルを削除しますか？",
      body: (
        <p>
          対象: <strong className="mono">{full}</strong>
          {entry.dir && (
            <>
              <br />
              フォルダ内の全ファイルも削除されます。元に戻せません。
            </>
          )}
        </p>
      ),
      confirmLabel: "削除",
      danger: true,
    });
    if (!ok) return;
    try {
      await apiPost("/api/v2/files/delete", { path: full });
      toast(`${full} を削除しました`, "success");
      listing.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const submitNameModal = async () => {
    const name = nameInput.trim();
    if (!name || !nameModal) return;
    try {
      if (nameModal.mode === "mkdir") {
        await apiPost("/api/v2/files/mkdir", { path: joinPath(path, name) });
        toast(`フォルダ ${name} を作成しました`, "success");
      } else {
        const from = joinPath(path, nameModal.entry.name);
        const to = name.startsWith("/") ? name : joinPath(path, name);
        await apiPost("/api/v2/files/rename", { from, to });
        toast(`${from} → ${to} に改名しました`, "success");
      }
      setNameModal(null);
      listing.reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    for (const file of list) {
      const state: UploadState = { id: ++uploadIdRef.current, name: file.name, pct: 0, done: false };
      setUploads((prev) => [...prev, state]);
      try {
        await apiUpload(
          `/api/v2/files/upload?path=${encodeURIComponent(path)}&name=${encodeURIComponent(file.name)}`,
          file,
          (pct) =>
            setUploads((prev) => prev.map((u) => (u.id === state.id ? { ...u, pct } : u))),
        );
        setUploads((prev) =>
          prev.map((u) => (u.id === state.id ? { ...u, done: true, pct: 100 } : u)),
        );
        toast(`${file.name} をアップロードしました`, "success");
      } catch (e) {
        setUploads((prev) =>
          prev.map((u) => (u.id === state.id ? { ...u, done: true, error: errMsg(e) } : u)),
        );
        toast(`${file.name}: ${errMsg(e)}`, "error");
      }
    }
    listing.reload();
  };

  const segments = path.split("/").filter(Boolean);
  const crumbs: { label: string; path: string }[] = [{ label: "/", path: "/" }];
  segments.forEach((seg, i) => {
    crumbs.push({ label: seg, path: `/${segments.slice(0, i + 1).join("/")}` });
  });

  return (
    <>
      <h1 className="page-title">ファイル</h1>
      <div className="toolbar">
        <nav className="breadcrumb" aria-label="現在のパス">
          {crumbs.map((c, i) => (
            <span key={c.path}>
              {i > 0 && <span className="sep">/</span>}
              <button type="button" onClick={() => goTo(c.path)} aria-current={i === crumbs.length - 1 ? "page" : undefined}>
                {c.label}
              </button>
            </span>
          ))}
        </nav>
        <span className="spacer" />
        <div className="btn-group">
          <button type="button" className="btn btn-small" disabled={path === "/"} onClick={() => goTo(parentPath(path))}>
            上へ
          </button>
          <button type="button" className="btn btn-small" onClick={listing.reload}>
            再読込
          </button>
          {canWrite && (
            <>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setNameInput("");
                  setNameModal({ mode: "mkdir" });
                }}
              >
                新規フォルダ
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => fileInputRef.current?.click()}>
                アップロード
              </button>
            </>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            aria-label="アップロードするファイルを選択"
            onChange={(e) => {
              if (e.target.files) void uploadFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {uploads.length > 0 && (
        <div className="upload-list" aria-label="アップロード状況">
          {uploads.map((u) => (
            <div key={u.id} className="upload-item">
              <span className="mono">{u.name}</span>
              <span className="progress" role="progressbar" aria-valuenow={u.pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${u.name} の進捗`}>
                <div style={{ width: `${u.pct}%` }} />
              </span>
              <span>{u.error ? `失敗: ${u.error}` : u.done ? "完了" : `${u.pct}%`}</span>
            </div>
          ))}
          <div>
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setUploads([])}>
              履歴を消す
            </button>
          </div>
        </div>
      )}

      <div
        className={`dropzone ${dragging ? "dragging" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (canWrite) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (canWrite) void uploadFiles(e.dataTransfer.files);
        }}
      >
        {listing.loading && !listing.data ? (
          <Loading label="一覧を取得中…" />
        ) : listing.error ? (
          <ErrorBox message={listing.error} onRetry={listing.reload} />
        ) : listing.data && listing.data.entries.length === 0 ? (
          <Empty label={canWrite ? "このフォルダは空です（ファイルをドラッグ&ドロップでアップロードできます）" : "このフォルダは空です"} />
        ) : listing.data ? (
          <div className="table-wrap" style={{ border: "none" }}>
            <table>
              <thead>
                <tr>
                  <th>名前</th>
                  <th className="num">サイズ</th>
                  <th>更新日時</th>
                  <th>モード</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {listing.data.entries.map((entry) => (
                  <tr key={entry.name}>
                    <td>
                      <button
                        type="button"
                        className="file-name-btn"
                        onClick={() =>
                          entry.dir ? goTo(joinPath(path, entry.name)) : void openFile(entry)
                        }
                        aria-label={entry.dir ? `フォルダ ${entry.name} を開く` : `ファイル ${entry.name} を編集`}
                      >
                        {entry.dir ? `${entry.name}/` : entry.name}
                      </button>{" "}
                      {entry.symlink && <Badge kind="info">symlink</Badge>}
                    </td>
                    <td className="num">{entry.dir ? "—" : fmtBytes(entry.size)}</td>
                    <td className="small">{fmtDateTime(entry.mtime)}</td>
                    <td className="mono small">{entry.mode}</td>
                    <td>
                      <div className="btn-group">
                        {!entry.dir && (
                          <a
                            className="btn btn-small"
                            href={`/api/v2/files/download?path=${encodeURIComponent(joinPath(path, entry.name))}`}
                            download={entry.name}
                          >
                            DL
                          </a>
                        )}
                        {canWrite && (
                          <>
                            <button
                              type="button"
                              className="btn btn-small"
                              onClick={() => {
                                setNameInput(entry.name);
                                setNameModal({ mode: "rename", entry });
                              }}
                            >
                              改名
                            </button>
                            <button type="button" className="btn btn-small" onClick={() => void doDelete(entry)}>
                              削除
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
      {canWrite ? (
        <p className="muted small">ファイルをこの領域へドラッグ&ドロップすると現在のフォルダへアップロードします。</p>
      ) : (
        <p className="muted small">
          ファイル書込みは無効です（閲覧・ダウンロードのみ）。有効化するには [features] fileWrite=true
          または環境変数 SABAKAN_PORTAL_ENABLE_FILE_WRITE=1 を設定して再起動してください。
        </p>
      )}

      {nameModal && (
        <Modal
          title={nameModal.mode === "mkdir" ? "新規フォルダ" : `改名: ${nameModal.entry.name}`}
          onClose={() => setNameModal(null)}
        >
          <label className="field">
            <span>{nameModal.mode === "mkdir" ? "フォルダ名" : "新しい名前（絶対パスも可）"}</span>
            <input
              type="text"
              autoFocus
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitNameModal();
              }}
            />
          </label>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setNameModal(null)}>
              キャンセル
            </button>
            <button type="button" className="btn btn-primary" disabled={!nameInput.trim()} onClick={() => void submitNameModal()}>
              {nameModal.mode === "mkdir" ? "作成" : "改名"}
            </button>
          </div>
        </Modal>
      )}

      {editor && (
        <Modal title={editor.path} onClose={() => void closeEditor()} wide>
          <div className="toolbar" style={{ marginBottom: 8 }}>
            <span className="muted small">
              {editor.content.split("\n").length} 行 / {fmtBytes(new Blob([editor.content]).size)}
              {dirty && <> ・ <Badge kind="warn">未保存</Badge></>}
            </span>
            <span className="spacer" />
            <a
              className="btn btn-small"
              href={`/api/v2/files/download?path=${encodeURIComponent(editor.path)}`}
              download
            >
              ダウンロード
            </a>
            <button type="button" className="btn btn-small" onClick={() => void closeEditor()}>
              閉じる
            </button>
            {canWrite && (
              <button type="button" className="btn btn-small btn-primary" disabled={!dirty || saving} onClick={() => void saveEditor()}>
                {saving ? "保存中…" : "保存"}
              </button>
            )}
          </div>
          <textarea
            className="editor-textarea"
            readOnly={!canWrite}
            value={editor.content}
            onChange={(e) => setEditor({ ...editor, content: e.target.value })}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (canWrite) void saveEditor();
              }
            }}
            aria-label={`${editor.path} の内容`}
            spellCheck={false}
          />
          {canWrite && <p className="muted small">Ctrl+S（Cmd+S）で保存できます。</p>}
        </Modal>
      )}
    </>
  );
}
