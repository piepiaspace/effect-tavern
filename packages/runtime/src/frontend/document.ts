import { transform } from "sucrase"
import { DEFAULT_TAVERN_TOKENS_CSS, FRAGMENT_BASE_CSS } from "./kit.ts"
import type { FrontendSnapshot } from "./protocol.ts"
import { effectiveSurface, type ViewSpec } from "./schema.ts"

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

const buildPreludeScript = (
  initialSnapshot: FrontendSnapshot,
  singleConsumed: string | undefined,
  manageRootTheme: boolean,
): string => {
  const serialized = escapeScriptText(JSON.stringify(initialSnapshot))
  const consumedLiteral = singleConsumed !== undefined ? JSON.stringify(singleConsumed) : "null"
  return `(function(){
  var snap = ${serialized};
  var viewId = snap.view.id;
  var surface = snap.view.surface;
  var singleConsumed = ${consumedLiteral};
  var manageRootTheme = ${manageRootTheme ? "true" : "false"};
  var port = null;
  var outbox = [];
  var subs = new Set();
  var bus = Object.create(null);
  var pending = Object.create(null);
  var nextReq = 1;
  var readySent = false;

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
  function updateTokens(tokensCss, scheme) {
    var el = document.getElementById("__tavern_tokens__");
    if (el && typeof tokensCss === "string") el.textContent = "@layer tavern.tokens {\\n" + tokensCss + "\\n}";
    if (manageRootTheme && (scheme === "light" || scheme === "dark")) {
      document.documentElement.dataset.theme = scheme;
      document.documentElement.style.colorScheme = scheme;
    }
  }
  function applyHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "snapshot") {
      snap = msg.snapshot;
      if (msg.tokensCss !== undefined) updateTokens(msg.tokensCss, snap.theme && snap.theme.scheme);
      else if (snap.theme) updateTokens(undefined, snap.theme.scheme);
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
      updateTokens(msg.tokensCss, msg.scheme);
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
  function sendReady() {
    if (readySent) return;
    readySent = true;
    post({ kind: "ready", height: 0, width: window.innerWidth || 0 });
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
  if (surface === "inline") {
    // The frame is as tall as its content: a fragment's #__tavern_inline_root__ (a flow-root, so its children's margins
    // stay inside it), a full document's <html> (its height is auto and its overflow hidden, so neither box is the
    // viewport and neither sticks at the frame's height once the content shrinks). Measured as the ResizeObserver
    // reports, after layout and before paint, and posted at once.
    var lastH = -1;
    var lastW = -1;
    var pressed = null;
    var pressedAt = -Infinity;
    var press = function(ev) {
      var t = ev.target;
      pressed = t && t.nodeType === 1 ? t : (t && t.parentElement) || null;
      pressedAt = performance.now();
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("keydown", press, true);
    var sizeBox = function() {
      return document.getElementById("__tavern_inline_root__") || document.documentElement;
    };
    var syncSize = function() {
      var h = Math.max(0, Math.ceil(sizeBox().getBoundingClientRect().height));
      var w = document.documentElement.clientWidth || window.innerWidth || 0;
      if (!readySent) {
        readySent = true;
        lastH = h;
        lastW = w;
        post({ kind: "ready", height: h, width: w });
        return;
      }
      if (h === lastH && w === lastW) return;
      lastH = h;
      lastW = w;
      var msg = { kind: "resize", height: h, width: w, userInitiated: false };
      if (pressed && pressed.isConnected && performance.now() - pressedAt <= 400) {
        msg.userInitiated = true;
        msg.anchorOffsetTop = pressed.getBoundingClientRect().top;
      }
      post(msg);
    };
    var observing = false;
    var startObserving = function() {
      if (observing || typeof ResizeObserver !== "function") return;
      observing = true;
      new ResizeObserver(syncSize).observe(sizeBox());
    };
    // vh, vmin, vmax and vb inside an auto-height frame measure the frame itself: content sized by them holds the frame
    // at whatever height it reached. Said once per document.
    var unitsChecked = false;
    var VIEWPORT_UNIT = /(?:^|[^A-Za-z0-9_.-])-?(?:[0-9]+[.]?[0-9]*|[.][0-9]+)[dsl]?v(?:h|min|max|b)(?![A-Za-z0-9_-])/;
    var checkViewportUnits = function() {
      if (unitsChecked) return;
      unitsChecked = true;
      var hit = false;
      var sheets = document.styleSheets;
      for (var i = 0; i < sheets.length && !hit; i++) {
        var rules;
        try { rules = sheets[i].cssRules; } catch (_) { continue; }
        for (var j = 0; j < rules.length; j++) {
          if (VIEWPORT_UNIT.test(rules[j].cssText)) { hit = true; break; }
        }
      }
      if (!hit) {
        var styled = document.querySelectorAll("[style]");
        for (var k = 0; k < styled.length; k++) {
          if (VIEWPORT_UNIT.test(styled[k].getAttribute("style") || "")) { hit = true; break; }
        }
      }
      if (hit) {
        warnContract(
          "inline-viewport-unit",
          "an inline view is as tall as its content; vh/vmin/vmax measure the frame itself and hold it at its height: size with content, px or rem"
        );
      }
    };
    var onDomReady = function() { startObserving(); syncSize(); };
    if (document.readyState !== "loading") onDomReady();
    else document.addEventListener("DOMContentLoaded", onDomReady);
    window.addEventListener("load", function() { onDomReady(); checkViewportUnits(); });
  } else {
    window.addEventListener("DOMContentLoaded", sendReady);
    window.addEventListener("load", sendReady);
  }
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
  if (snap.theme) updateTokens(undefined, snap.theme.scheme);
  Object.defineProperty(window, "tavern", { value: Object.freeze(api), configurable: false, enumerable: true });
})();`
}

const isFullDocument = (html: string): boolean => /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(html)

const hasViewportMeta = (html: string): boolean => /<meta\b[^>]*\bname\s*=\s*["']?viewport\b/i.test(html)

/** An inline frame's own boxes, last in the head so they hold over the author's: no root scroll (CSS Overflow 3 reads a
 *  visible viewport as auto, the scrollbar flash of #347) and no height tied to the frame. A fragment's html and body
 *  are the host's wrapper outright; a full document keeps its body's display, margins and the rest of its layout. */
const INLINE_FRAGMENT_FRAME_CSS = `html, body { margin: 0 !important; padding: 0 !important; overflow: hidden !important; height: auto !important; min-height: 0 !important; }`
const INLINE_DOCUMENT_FRAME_CSS = `html { overflow: hidden !important; height: auto !important; min-height: 0 !important; }
body { height: auto !important; min-height: 0 !important; }`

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

export interface BuildDocumentOptions {
  readonly view: Pick<ViewSpec, "id" | "surface" | "consumes" | "html" | "css" | "script">
  readonly snapshot: FrontendSnapshot
  readonly tokensCss?: string
  readonly mediaOrigin?: string
}

/**
 * Assembles the self-contained sandbox `srcdoc` HTML string.
 * Supports both full single-file HTML documents (`<!doctype html>`) and HTML fragments with optional `css` / `script`.
 */
export const buildFrontendDocument = ({ view, snapshot, tokensCss, mediaOrigin }: BuildDocumentOptions): string => {
  const surface = effectiveSurface(view)
  const inline = surface === "inline"
  const scheme = snapshot.theme.scheme
  const fullDoc = isFullDocument(view.html)
  const singleConsumed = view.consumes?.length === 1 ? view.consumes[0] : undefined
  const rawTokens = tokensCss ?? DEFAULT_TAVERN_TOKENS_CSS
  const csp = buildFrontendCsp(collectMediaOrigins(snapshot, mediaOrigin))
  const headInjection = [
    `<meta charset="utf-8">`,
    ...(fullDoc && hasViewportMeta(view.html)
      ? []
      : [`<meta name="viewport" content="width=device-width, initial-scale=1">`]),
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    ...(!fullDoc ? [`<style id="__tavern_base__">${escapeStyleText(FRAGMENT_BASE_CSS)}</style>`] : []),
    `<style id="__tavern_tokens__">@layer tavern.tokens {\n${escapeStyleText(rawTokens)}\n}</style>`,
    `<script id="__tavern_prelude__">${buildPreludeScript(snapshot, singleConsumed, !fullDoc)}</script>`,
  ].join("\n")

  const authorCss = view.css ? `\n<style id="__tavern_author_css__">${escapeStyleText(view.css)}</style>` : ""
  const frameCss = inline
    ? `\n<style id="__tavern_inline__">${fullDoc ? INLINE_DOCUMENT_FRAME_CSS : INLINE_FRAGMENT_FRAME_CSS}</style>`
    : ""
  const authorJs = view.script
    ? `\n<script id="__tavern_author_js__">\n${escapeScriptText(transpileViewScript(view.script))}\n</script>`
    : ""

  if (fullDoc) {
    let doc =
      insertAfterFirstTag(view.html, /<head[^>]*>/i, headInjection) ??
      insertAfterFirstTag(view.html, /<html[^>]*>/i, `<head>\n${headInjection}\n</head>`) ??
      `${headInjection}\n${view.html}`
    if (authorCss || frameCss) doc = insertBeforeLastTag(doc, "</head>", authorCss + frameCss)
    if (authorJs) doc = insertBeforeLastTag(doc, "</body>", authorJs)
    return doc
  }

  const body = inline
    ? `<body>\n<div id="__tavern_inline_root__" style="display:flow-root">\n${view.html}\n</div>${authorJs}\n</body>`
    : `<body style="height:100%">\n${view.html}${authorJs}\n</body>`
  return `<!doctype html>
<html data-theme="${scheme}" style="color-scheme:${scheme}${inline ? "" : ";height:100%"}">
<head>
${headInjection}${authorCss}${frameCss}
</head>
${body}
</html>`
}
