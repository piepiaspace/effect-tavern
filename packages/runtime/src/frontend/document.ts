import { transform } from "sucrase"
import type { FrontendSnapshot } from "./protocol.ts"
import type { ViewSpec } from "./schema.ts"

const normalizeOrigin = (origin?: string): string | undefined => {
  if (!origin) return undefined
  try {
    const parsed = new URL(origin)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin
    // The app's WebView serves from mygo://localhost, an opaque origin to the srcdoc sandbox: a CSP source list names a
    // custom scheme by its scheme-source alone.
    if (parsed.protocol === "mygo:") return "mygo:"
  } catch {
    // ignore invalid origins
  }
  return undefined
}

/**
 * Builds the sandbox CSP. Blocks all script/fetch network connections and restricts media/fonts to
 * `data:`/`blob:` plus the allowlisted origins (host origin and origins declared in card `catalogs`),
 * keeping arbitrary undeclared remote hosts blocked.
 */
export const buildFrontendCsp = (mediaOrigins?: string | readonly string[]): string => {
  const list = typeof mediaOrigins === "string" ? [mediaOrigins] : (mediaOrigins ?? [])
  const origins = [...new Set(list.map(normalizeOrigin).filter((o): o is string => o !== undefined))].sort()
  const extra = origins.length ? ` ${origins.join(" ")}` : ""
  return `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:${extra}; media-src data: blob:${extra}; font-src data:${extra}; connect-src 'none';`
}

export const FRONTEND_CSP = buildFrontendCsp()

const collectMediaOrigins = (snapshot: FrontendSnapshot, mediaOrigin?: string): readonly string[] => {
  const origins: string[] = []
  if (mediaOrigin) origins.push(mediaOrigin)
  if (snapshot.media.bgm?.src) origins.push(snapshot.media.bgm.src)
  for (const p of Object.values(snapshot.media.portraits)) {
    if (p.src) origins.push(p.src)
  }
  for (const cat of Object.values(snapshot.media.catalogs)) {
    for (const item of Object.values(cat)) {
      if (item.src) origins.push(item.src)
    }
  }
  return origins
}

const escapeScriptText = (text: string): string => text.replace(/<\/script/gi, "<\\/script")
const escapeStyleText = (text: string): string => text.replace(/<\/style/gi, "<\\/style")

/** Strips TypeScript types from a view's `script` via sucrase (<1ms, zero bundler). */
export const transpileViewScript = (source: string): string =>
  transform(source, { transforms: ["typescript"], disableESTransforms: true }).code

const buildPreludeScript = (initialSnapshot: FrontendSnapshot, singleConsumed: string | undefined): string => {
  const serialized = escapeScriptText(JSON.stringify(initialSnapshot))
  const consumedLiteral = singleConsumed !== undefined ? JSON.stringify(singleConsumed) : "null"
  return `(function(){
  var snap = ${serialized};
  var viewId = snap.view.id;
  var singleConsumed = ${consumedLiteral};
  var port = null;
  var outbox = [];
  var subs = new Set();
  var bus = Object.create(null);
  var pending = Object.create(null);
  var nextReq = 1;

  function post(msg) {
    if (port) { try { port.postMessage(msg); } catch (_) {} }
    else { outbox.push(msg); }
  }
  function emit(kind, payload) {
    var set = bus[kind];
    if (set) set.forEach(function(fn){ try { fn(payload); } catch (e) { reportError(e); } });
  }
  function notifySubs() {
    subs.forEach(function(fn){ try { fn(snap); } catch (e) { reportError(e); } });
  }
  function reportError(err, line, column) {
    var message = err && err.message ? String(err.message) : String(err);
    var stack = err && err.stack ? String(err.stack) : undefined;
    var diag = { kind: "runtime-error", viewId: viewId, message: message };
    if (typeof line === "number" && Number.isInteger(line)) diag.line = line;
    if (typeof column === "number" && Number.isInteger(column)) diag.column = column;
    if (stack) diag.stack = stack;
    post({ kind: "diagnostic", diagnostic: diag });
  }
  function warnContract(code, message) {
    post({ kind: "diagnostic", diagnostic: { kind: "contract-warn", viewId: viewId, code: code, message: message } });
  }
  function applyHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "snapshot") {
      snap = msg.snapshot;
      emit("snapshot", { reason: msg.reason, snapshot: snap });
      notifySubs();
    } else if (msg.kind === "prose:delta") {
      snap = Object.assign({}, snap, { turn: Object.assign({}, snap.turn, { prose: msg.prose, number: msg.turnNumber }) });
      emit("prose:delta", msg);
      notifySubs();
    } else if (msg.kind === "status:change") {
      snap = Object.assign({}, snap, { status: msg.status });
      emit("status:change", msg.status);
      notifySubs();
    } else if (msg.kind === "state:patch") {
      snap = Object.assign({}, snap, {
        state: msg.after,
        derived: msg.derived,
        meta: msg.meta,
        turn: Object.assign({}, snap.turn, { events: msg.events })
      });
      emit("state:patch", msg);
      notifySubs();
    } else if (msg.kind === "theater:update") {
      var nextTheaters = Object.assign({}, snap.theaters);
      nextTheaters[msg.theaterId] = msg.value;
      var patch = { theaters: nextTheaters };
      if (singleConsumed === msg.theaterId) patch.value = msg.value;
      snap = Object.assign({}, snap, patch);
      emit("theater:update", msg);
      notifySubs();
    } else if (msg.kind === "theme:change") {
      snap = Object.assign({}, snap, { theme: { scheme: msg.scheme } });
      emit("theme:change", msg);
      notifySubs();
    } else if (msg.kind === "composer:change") {
      snap = Object.assign({}, snap, { composer: { text: msg.text, note: msg.note } });
      emit("composer:change", msg);
      notifySubs();
    } else if (msg.kind === "ack") {
      var entry = pending[msg.reqId];
      if (!entry) return;
      delete pending[msg.reqId];
      if (msg.snapshot) {
        snap = msg.snapshot;
        notifySubs();
      }
      if (msg.ok) entry.resolve(msg.snapshot || snap);
      else entry.reject(new Error(msg.error || "rpc-failed"));
    }
  }
  function rpc(call) {
    var id = nextReq++;
    return new Promise(function(resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      post({ kind: "rpc", reqId: id, call: call });
    });
  }
  window.addEventListener("message", function(ev) {
    if (port) return;
    if (ev.data && ev.data.type === "__tavern_port__" && ev.ports && ev.ports[0]) {
      port = ev.ports[0];
      port.onmessage = function(pe) { applyHostMessage(pe.data); };
      port.start();
      for (var i = 0; i < outbox.length; i++) port.postMessage(outbox[i]);
      outbox.length = 0;
    }
  });
  window.addEventListener("error", function(ev) {
    reportError(ev.error || ev.message || "Script error", ev.lineno, ev.colno);
  });
  window.addEventListener("unhandledrejection", function(ev) {
    reportError(ev.reason || "Unhandled rejection");
  });
  document.addEventListener("DOMContentLoaded", function() { post({ kind: "ready" }); });
  var api = {
    get current() { return snap; },
    getSnapshot: function() { return snap; },
    subscribe: function(fn) {
      subs.add(fn);
      return function() { subs.delete(fn); };
    },
    on: function(kind, fn) {
      if (!bus[kind]) bus[kind] = new Set();
      bus[kind].add(fn);
      return function() { bus[kind].delete(fn); };
    },
    media: function(catalog, item) {
      var m = snap.media || {};
      if (item === undefined) {
        var p = m.portraits && m.portraits[catalog];
        if (!p) warnContract("unknown-media", 'portrait "' + catalog + '" not found');
        return p;
      }
      var cat = m.catalogs && m.catalogs[catalog];
      if (!cat) { warnContract("unknown-catalog", 'catalog "' + catalog + '" not found'); return undefined; }
      var hit = cat[item];
      if (!hit) { warnContract("unknown-media", 'item "' + item + '" not found in catalog "' + catalog + '"'); return undefined; }
      return hit;
    },
    fill: function(input) {
      var payload = typeof input === "string" ? { text: input } : (input || {});
      var msg = { kind: "fill" };
      if (typeof payload.text === "string") msg.text = payload.text;
      if (typeof payload.note === "string") msg.note = payload.note;
      post(msg);
    },
    lightbox: function(catalog, item) {
      post({ kind: "lightbox", catalog: String(catalog), item: String(item) });
    },
    send: function(text, opts) {
      var call = { method: "send", text: String(text) };
      if (opts && typeof opts.note === "string") call.note = opts.note;
      if (opts && Array.isArray(opts.invoke)) call.invoke = opts.invoke;
      return rpc(call);
    },
    demand: function(theaterId) {
      return rpc({ method: "demand", theaterId: String(theaterId) });
    },
    act: function(type, payload) {
      var call = { method: "act", type: String(type) };
      if (payload !== undefined) call.payload = payload;
      return rpc(call);
    },
    retry: function(nodeId) {
      var call = { method: "retry" };
      if (nodeId !== undefined) call.nodeId = nodeId;
      return rpc(call);
    },
    stop: function() {
      var runId = snap.status && snap.status.runId;
      if (typeof runId === "string") post({ kind: "control", signal: { action: "stop", runId: runId } });
    },
    skipStage: function(stage, nodeId) {
      var runId = snap.status && snap.status.runId;
      if (typeof runId !== "string") return;
      var signal = { action: "skipStage", runId: runId, stage: String(stage) };
      if (nodeId !== undefined) signal.nodeId = nodeId;
      post({ kind: "control", signal: signal });
    }
  };
  Object.defineProperty(window, "tavern", { value: Object.freeze(api), configurable: false, enumerable: true });
})();`
}

const isFullDocument = (html: string): boolean => /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(html)

const insertAfterFirstTag = (doc: string, re: RegExp, snippet: string): string | null => {
  const m = re.exec(doc)
  if (!m) return null
  const at = m.index + m[0].length
  return `${doc.slice(0, at)}\n${snippet}${doc.slice(at)}`
}

const insertBeforeLastTag = (doc: string, tag: string, snippet: string): string => {
  const idx = doc.toLowerCase().lastIndexOf(tag)
  if (idx < 0) return `${doc}${snippet}`
  return `${doc.slice(0, idx)}${snippet}\n${doc.slice(idx)}`
}

/** A shorthand fragment as the empty standard HTML5 document it stands for: the author's markup in its body, and nothing
 *  of the host's (no reset, no font, no colour, no height, no attribute on `<html>` or `<body>`). */
export const fragmentDocument = (html: string): string => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
${html}
</body>
</html>`

export interface BuildDocumentOptions {
  readonly view: Pick<ViewSpec, "id" | "consumes" | "html" | "css" | "script">
  readonly snapshot: FrontendSnapshot
  readonly mediaOrigin?: string
}

/**
 * Assembles the sandbox `srcdoc`, the same wherever the view mounts. A full document (`<!doctype html>` / `<html>`) is
 * hosted as written; a fragment is first the empty document `fragmentDocument` gives it. Into either the host puts two
 * things, first in its head: the CSP and the `window.tavern` prelude. The view's own `css` and `script` close its head
 * and its body.
 */
export const buildFrontendDocument = ({ view, snapshot, mediaOrigin }: BuildDocumentOptions): string => {
  const singleConsumed = view.consumes?.length === 1 ? view.consumes[0] : undefined
  const csp = buildFrontendCsp(collectMediaOrigins(snapshot, mediaOrigin))
  const host = [
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<script id="__tavern_prelude__">${buildPreludeScript(snapshot, singleConsumed)}</script>`,
  ].join("\n")
  const source = isFullDocument(view.html) ? view.html : fragmentDocument(view.html)
  let doc =
    insertAfterFirstTag(source, /<head[^>]*>/i, host) ??
    insertAfterFirstTag(source, /<html[^>]*>/i, `<head>\n${host}\n</head>`) ??
    `${host}\n${source}`
  if (view.css)
    doc = insertBeforeLastTag(doc, "</head>", `<style id="__tavern_author_css__">${escapeStyleText(view.css)}</style>`)
  if (view.script)
    doc = insertBeforeLastTag(
      doc,
      "</body>",
      `<script id="__tavern_author_js__">\n${escapeScriptText(transpileViewScript(view.script))}\n</script>`,
    )
  return doc
}
