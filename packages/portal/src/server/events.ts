// ------------------------------------------------------------
// SSE (/api/v2/events): hello / status 2秒 / services 10秒 / peers 15秒 / alert 発生時。
// heartbeat コメント 15 秒。接続が無くなったら周期処理を止める。
// ------------------------------------------------------------
import type { SseEventName } from "../shared/types";
import { VERSION } from "./config";

export interface SseProviders {
  status: () => Promise<unknown>;
  services: () => Promise<unknown>;
  peers: () => Promise<unknown>;
}

export class SseHub {
  private clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private encoder = new TextEncoder();

  constructor(private hostName: string, private providers: SseProviders) {}

  get clientCount(): number { return this.clients.size; }

  private frame(event: SseEventName, data: unknown): Uint8Array {
    return this.encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  broadcast(event: SseEventName, data: unknown): void {
    const payload = this.frame(event, data);
    for (const client of [...this.clients]) {
      try { client.enqueue(payload); } catch { this.remove(client); }
    }
  }

  private remove(client: ReadableStreamDefaultController<Uint8Array>): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopTimers();
  }

  private startTimers(): void {
    if (this.timers.length) return;
    const tick = (event: SseEventName, fn: () => Promise<unknown>) => async () => {
      try { this.broadcast(event, await fn()); }
      catch (e) { console.error(`[portal] SSE ${event} failed:`, e); }
    };
    const add = (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      this.timers.push(t);
    };
    add(2000, tick("status", this.providers.status));
    add(10_000, tick("services", this.providers.services));
    add(15_000, tick("peers", this.providers.peers));
    add(15_000, () => {
      const payload = this.encoder.encode(": heartbeat\n\n");
      for (const client of [...this.clients]) {
        try { client.enqueue(payload); } catch { this.remove(client); }
      }
    });
  }

  private stopTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  handle(req: Request): Response {
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controllerRef = controller;
        this.clients.add(controller);
        this.startTimers();
        controller.enqueue(this.frame("hello", {
          version: VERSION, hostName: this.hostName, serverTime: Date.now(),
        }));
        // ---------------------------------------
        // 初回 status は即時送る (2 秒待たせない)
        // ---------------------------------------
        this.providers.status()
          .then((s) => { try { controller.enqueue(this.frame("status", s)); } catch { /* closed */ } })
          .catch(() => { /* ignore */ });
      },
      cancel: () => {
        if (controllerRef) this.remove(controllerRef);
      },
    });
    req.signal?.addEventListener("abort", () => {
      if (controllerRef) {
        this.remove(controllerRef);
        // ------------------
        // ignore
        // ------------------
        try { controllerRef.close(); } catch { }
      }
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  closeAll(): void {
    this.stopTimers();
    for (const client of [...this.clients]) {
      // ------------------
      // ignore
      // ------------------
      try { client.close(); } catch { }
    }
    this.clients.clear();
  }
}
