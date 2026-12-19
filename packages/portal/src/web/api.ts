// ------------------------------------------------------------
// fetch ラッパー: POST に X-Portal-Request: 1 を自動付与し、{error} を例外化する
// ------------------------------------------------------------

export class ApiClientError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function parseError(res: Response): Promise<never> {
  let msg = `HTTP ${res.status}`;
  try {
    const data = (await res.json()) as { error?: string };
    if (data && typeof data.error === "string" && data.error) msg = data.error;
  } catch {
    // -----------------------------
    // JSON でなければステータスのみ
    // -----------------------------
  }
  throw new ApiClientError(msg, res.status);
}

export async function apiGet<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { Accept: "application/json" } });
  } catch {
    throw new ApiClientError("サーバーに接続できません", 0);
  }
  if (!res.ok) return parseError(res);
  return (await res.json()) as T;
}

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Portal-Request": "1",
        Accept: "application/json",
      },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiClientError("サーバーに接続できません", 0);
  }
  if (!res.ok) return parseError(res);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

// --------------------------------------------------
// raw body アップロード（進捗表示のため XHR を使う）
// --------------------------------------------------
export function apiUpload<T>(
  path: string,
  file: File,
  onProgress?: (pct: number) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.setRequestHeader("X-Portal-Request", "1");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        // ------------------
        // ignore
        // ------------------
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T);
      } else {
        const msg =
          data && typeof data === "object" && "error" in data
            ? String((data as { error: unknown }).error)
            : `HTTP ${xhr.status}`;
        reject(new ApiClientError(msg, xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiClientError("アップロードに失敗しました（接続エラー）", 0));
    xhr.send(file);
  });
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ------------------------------------------------------------
// ダウンロード用 URL (同一オリジン GET。ブラウザのダウンロードに任せる)
// ------------------------------------------------------------
export function downloadUrl(path: string): string {
  return path;
}
