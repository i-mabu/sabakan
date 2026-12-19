// ------------------------------------------------------------
// 操作監査ログ。状態変更操作を actor (Tailscale login or 送信元 IP) 付きで記録する。
// ------------------------------------------------------------
import type { Database } from "bun:sqlite";
import type { AuditEntry, AuditResponse } from "../shared/types";

export class AuditStore {
  constructor(private db: Database) {}

  record(actor: string, action: string, detail: string, ok: boolean): void {
    try {
      this.db.query("INSERT INTO audit (ts,actor,action,detail,ok) VALUES (?,?,?,?,?)")
        .run(Date.now(), actor, action, detail.slice(0, 1000), ok ? 1 : 0);
    } catch (e) {
      console.error("[portal] audit record failed:", e);
    }
  }

  list(limit = 100): AuditResponse {
    const n = Math.max(1, Math.min(500, Math.floor(limit) || 100));
    const rows = this.db.query(
      "SELECT id,ts,actor,action,detail,ok FROM audit ORDER BY id DESC LIMIT ?",
    ).all(n) as { id: number; ts: number; actor: string; action: string; detail: string; ok: number }[];
    const entries: AuditEntry[] = rows.map((r) => ({ ...r, ok: r.ok !== 0 }));
    return { entries };
  }
}
