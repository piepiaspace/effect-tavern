// The same run inside a page (Chrome, WKWebView): `main.ts` writes the page with the kernels in it as base64.
import { print, run, type Input } from "./run.ts"

declare const INPUT: { search: string; prose: string; pages: Input["pages"]; code: string }
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const say = (text: string) => {
  const handler = (globalThis as { webkit?: { messageHandlers?: { report?: { postMessage: (s: string) => void } } } })
    .webkit?.messageHandlers?.report
  document.body.textContent = text
  document.title = "done"
  if (handler) handler.postMessage(text)
  else if (location.protocol === "http:") void fetch("/report", { method: "POST", body: text })
}
run({ ...INPUT, search: bytes(INPUT.search), prose: bytes(INPUT.prose) }).then(
  (r) => say(print(navigator.userAgent, r)),
  (e: unknown) => say(`FAILED ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`),
)
