import { statSync, watch } from "node:fs"
import { dirname } from "node:path"
import { buildFrontendDocument } from "../src/frontend/document.ts"
import { previewFrontendViews } from "../src/frontend/project.ts"
import { readCard } from "./author.ts"
import { viewNode } from "./view-node.ts"

export interface CardDevOptions {
  readonly port?: number
  readonly viewId?: string
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

/** Starts a local hot-reload HTTP preview server for a card's frontend views (`tavern card dev`). */
export const startCardDevServer = async (cardPath: string, options: CardDevOptions = {}) => {
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const encoder = new TextEncoder()

  const broadcast = () => {
    const chunk = encoder.encode("event: reload\ndata: 1\n\n")
    for (const ctrl of clients) {
      try {
        ctrl.enqueue(chunk)
      } catch {
        clients.delete(ctrl)
      }
    }
  }

  const renderPage = async (): Promise<string> => {
    const card = await readCard(cardPath)
    if (!card.views?.length) {
      return `<!doctype html><html><body style="font:14px system-ui;padding:24px"><p>Card "${escapeHtml(card.id)}" declares no views.</p></body></html>`
    }
    const input = await viewNode(card)
    const reports = previewFrontendViews(input)
    const selected = options.viewId ? card.views.filter((v) => v.id === options.viewId) : card.views
    const frames = selected
      .map((v) => {
        const rep = reports.find((r) => r.id === v.id)
        const snap = rep?.snapshot
        if (!snap) {
          return `<section class="panel"><h3>${escapeHtml(v.label ?? v.id)} (${escapeHtml(v.id)})</h3><p>Not mounted: ${escapeHtml(rep?.reason ?? "unknown")}</p></section>`
        }
        const doc = buildFrontendDocument({ view: v, snapshot: snap })
        return `<section class="panel"><h3>${escapeHtml(v.label ?? v.id)} (${escapeHtml(v.id)})</h3><iframe class="tv-frame" data-view-id="${escapeHtml(v.id)}" sandbox="allow-scripts" srcdoc="${escapeHtml(doc)}" style="width:100%;height:240px;border:1px solid #d4d4d4;border-radius:10px;background:transparent"></iframe></section>`
      })
      .join("\n")

    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(card.title ?? card.id)} — tavern card dev</title>
  <style>
    body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; max-width: 820px; margin-inline: auto; background: #f9f9f7; color: #151515; }
    .panel { margin-bottom: 24px; }
    h3 { margin: 0 0 8px; font-size: 13px; color: #525252; }
  </style>
</head>
<body>
  ${frames}
  <script>
    for (const frame of document.querySelectorAll("iframe.tv-frame")) {
      const ch = new MessageChannel();
      ch.port1.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object") return;
        if ((msg.kind === "ready" || msg.kind === "resize") && typeof msg.height === "number" && msg.height > 0) {
          frame.style.height = msg.height + "px";
        } else if (msg.kind === "diagnostic" && msg.diagnostic) {
          const d = msg.diagnostic;
          console.warn("[tavern card dev]", d.viewId, d.kind, d.message || d.text || d.code || "");
        }
      };
      ch.port1.start();
      frame.addEventListener("load", () => {
        frame.contentWindow && frame.contentWindow.postMessage({ type: "__tavern_port__" }, "*", [ch.port2]);
      }, { once: true });
    }
    const es = new EventSource("/__events");
    es.addEventListener("reload", () => location.reload());
  </script>
</body>
</html>`
  }

  let debounce: ReturnType<typeof setTimeout> | undefined
  const watchTarget = statSync(cardPath).isDirectory() ? cardPath : dirname(cardPath)
  const watcher = watch(watchTarget, () => {
    clearTimeout(debounce)
    debounce = setTimeout(broadcast, 80)
  })

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/__events") {
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
            clients.add(c)
            c.enqueue(encoder.encode(": connected\n\n"))
          },
          cancel() {
            if (controller) clients.delete(controller)
          },
        })
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        })
      }
      try {
        const html = await renderPage()
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return new Response(`<pre>${escapeHtml(msg)}</pre>`, {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      }
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => {
      clearTimeout(debounce)
      watcher.close()
      for (const c of clients) {
        try {
          c.close()
        } catch {
          // ignore
        }
      }
      clients.clear()
      void server.stop(true)
    },
  }
}
