import { defaultTreeAdapter, html, parse, serialize, type DefaultTreeAdapterTypes } from "parse5"
import type { FrontendSnapshot } from "./protocol.ts"
import type { ViewSpec } from "./schema.ts"
import { historyWindow } from "./history.ts"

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

export const frontendCsp = (snapshot: FrontendSnapshot, mediaOrigin?: string): string => {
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
  return buildFrontendCsp(origins)
}

const escapeScriptText = (text: string): string => text.replace(/<\/script/gi, "<\\/script")
const escapeStyleText = (text: string): string => text.replace(/<\/style/gi, "<\\/style")

const buildPreludeScript = (initialSnapshot: FrontendSnapshot, singleConsumed: string | undefined): string => {
  const serialized = escapeScriptText(JSON.stringify(initialSnapshot))
  const consumedLiteral = singleConsumed !== undefined ? JSON.stringify(singleConsumed) : "null"
  return `(function(){
  var snap = ${serialized};
  var viewId = snap.view.id;
  var singleConsumed = ${consumedLiteral};
  var historyAt = snap.revision;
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
  function foldHistory(list, delta) {
    var dropped = new Set(delta.dropped);
    var amended = new Map();
    delta.amended.forEach(function(e){ amended.set(e.id, e); });
    return list.filter(function(e){ return !dropped.has(e.id); })
      .map(function(e){ return amended.has(e.id) ? amended.get(e.id) : e; })
      .concat(delta.added);
  }
  function with_(patch) { snap = Object.assign({}, snap, patch); }
  function takeSnapshot(reason, next, delta) {
    var kept = snap.history;
    snap = next;
    if (reason !== "update") { if (next.history !== undefined) historyAt = next.revision; return true; }
    if (kept === undefined) return true;
    if (!delta) { with_({ history: kept }); return true; }
    if (delta.from !== historyAt) { with_({ history: kept }); post({ kind: "resync" }); return false; }
    with_({ history: foldHistory(kept, delta) });
    historyAt = delta.to;
    return true;
  }
  /** One change of a frame folded into the snapshot; its events go to told. */
  function fold(msg, told) {
    if (msg.kind === "snapshot") {
      var folded = takeSnapshot(msg.reason, msg.snapshot, msg.history);
      if (folded && msg.history) told.push(["history:delta", msg.history]);
      told.push(["snapshot", { reason: msg.reason, get snapshot() { return snap; } }]);
    } else if (msg.kind === "draft") {
      with_({ draft: msg.draft });
      told.push(["draft", msg.draft]);
    } else if (msg.kind === "draft:delta") {
      var nextText = msg.reset ? msg.delta : ((snap.draft && snap.draft.runId === msg.runId ? snap.draft.text : "") + msg.delta);
      if (snap.draft && snap.draft.runId === msg.runId) with_({ draft: Object.assign({}, snap.draft, { text: nextText }) });
      told.push(["draft:delta", { runId: msg.runId, delta: msg.delta, text: nextText }]);
    } else if (msg.kind === "status:change") {
      with_({ status: msg.status });
      told.push(["status:change", msg.status]);
    } else if (msg.kind === "state:patch") {
      with_({
        state: msg.after,
        derived: msg.derived,
        meta: msg.meta,
        turn: snap.turn ? Object.assign({}, snap.turn, { events: msg.events }) : snap.turn
      });
      told.push(["state:patch", msg]);
    } else if (msg.kind === "theater:update") {
      if (snap.turn) {
        var theaters = Object.assign({}, snap.turn.theaters);
        theaters[msg.theaterId] = msg.value;
        var patch = { turn: Object.assign({}, snap.turn, { theaters: theaters }) };
        if (singleConsumed === msg.theaterId) patch.value = msg.value;
        with_(patch);
      }
      told.push(["theater:update", msg]);
    } else if (msg.kind === "theme:change") {
      with_({ theme: { scheme: msg.scheme } });
      told.push(["theme:change", msg]);
    } else if (msg.kind === "composer:change") {
      with_({ composer: { text: msg.text, note: msg.note } });
      told.push(["composer:change", msg]);
    }
  }
  function applyHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "ack") {
      var entry = pending[msg.reqId];
      if (!entry) return;
      delete pending[msg.reqId];
      if (msg.ok) entry.resolve(msg.value !== undefined ? msg.value : snap);
      else {
        var err = new Error(msg.error || "rpc-failed");
        if (msg.code) err.code = msg.code;
        if (msg.revision) err.revision = msg.revision;
        entry.reject(err);
      }
      return;
    }
    var told = [];
    (msg.kind === "batch" ? msg.messages : [msg]).forEach(function(m){ fold(m, told); });
    if (!told.length) return;
    told.forEach(function(t){ emit(t[0], t[1]); });
    notifySubs();
  }
  function rpc(call) {
    var id = nextReq++;
    return new Promise(function(resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      post({ kind: "rpc", reqId: id, call: call });
    });
  }
  function command(c) {
    var cmd = Object.assign({}, c);
    if (cmd.expectedRevision === undefined && snap.revision) cmd.expectedRevision = snap.revision;
    return rpc({ method: "command", command: cmd });
  }
  function at(cmd, nodeId) {
    if (nodeId !== undefined && nodeId !== null) cmd.node = nodeId;
    return cmd;
  }
  function lineOf(input) {
    return typeof input === "string" ? { text: input } : input;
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
    perform: function(cmd) { return command(cmd); },
    advance: function(turn) {
      var t = turn || {};
      var cmd = { kind: "advance" };
      if (t.parent !== undefined) cmd.parent = t.parent;
      if (t.input !== undefined) cmd.input = lineOf(t.input);
      if (t.action !== undefined) cmd.action = t.action;
      if (t.facts !== undefined) cmd.facts = t.facts;
      if (t.prose !== undefined) cmd.prose = t.prose;
      if (t.stages !== undefined) cmd.stages = t.stages;
      return command(cmd);
    },
    act: function(type, payload) {
      var action = { type: String(type) };
      if (payload !== undefined) action.payload = payload;
      return command({ kind: "act", action: action });
    },
    setField: function(patches, nodeId) { return command(at({ kind: "setField", patches: patches }, nodeId)); },
    greet: function(opening) {
      var o = opening || {};
      var cmd = { kind: "greet" };
      if (o.greeting !== undefined) cmd.greeting = o.greeting;
      if (o.patches !== undefined) cmd.patches = o.patches;
      if (o.note !== undefined) cmd.note = o.note;
      return command(cmd);
    },
    swipe: function(nodeId) { return command(at({ kind: "swipe" }, nodeId)); },
    reword: function(options) {
      var o = options || {};
      var cmd = { kind: "reword" };
      if (o.note !== undefined) cmd.note = o.note;
      return command(at(cmd, o.nodeId));
    },
    edit: function(options) {
      var o = options || {};
      var cmd = { kind: "edit" };
      if (o.text !== undefined) cmd.text = o.text;
      if (o.input !== undefined) cmd.input = lineOf(o.input);
      return command(at(cmd, o.nodeId));
    },
    checkout: function(nodeId) { return command({ kind: "checkout", node: nodeId === undefined ? null : nodeId }); },
    retry: function(nodeId) { return command(at({ kind: "runStage", stage: "narrate" }, nodeId)); },
    demand: function(theaterId, nodeId) {
      return command(at({ kind: "runStage", stage: "theater", product: String(theaterId) }, nodeId));
    },
    setNote: function(note, nodeId) {
      return command(at({ kind: "setNote", key: note.key, summary: note.summary, body: note.body }, nodeId));
    },
    forgetNote: function(key, nodeId) { return command(at({ kind: "forgetNote", key: String(key) }, nodeId)); },
    previewAct: function(type, payload, options) {
      var o = options || {};
      var call = { method: "previewAct", action: { type: String(type) } };
      if (payload !== undefined) call.action.payload = payload;
      if (o.state !== undefined) call.state = o.state;
      if (o.seed !== undefined) call.seed = o.seed;
      return rpc(call);
    },
    earlier: function(count) {
      var held = snap.history;
      if (!held || !held.length) return Promise.resolve([]);
      var before = held[0].id;
      return rpc({ method: "earlier", before: before, count: count }).then(function(entries) {
        if (entries.length && snap.history && snap.history.length && snap.history[0].id === before) {
          with_({ history: entries.concat(snap.history) });
          notifySubs();
        }
        return entries;
      });
    },
    foldHistory: foldHistory,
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

const findElement = (
  parent: DefaultTreeAdapterTypes.ParentNode,
  tagName: string,
): DefaultTreeAdapterTypes.Element | undefined =>
  parent.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element =>
      defaultTreeAdapter.isElementNode(node) && node.tagName === tagName,
  )

const createElement = (
  tagName: string,
  attrs: { name: string; value: string }[],
  text?: string,
): DefaultTreeAdapterTypes.Element => {
  const el = defaultTreeAdapter.createElement(tagName, html.NS.HTML, attrs)
  if (text !== undefined) {
    defaultTreeAdapter.appendChild(el, defaultTreeAdapter.createTextNode(text))
  }
  return el
}

const prependChildren = (
  parent: DefaultTreeAdapterTypes.ParentNode,
  nodes: readonly DefaultTreeAdapterTypes.ChildNode[],
): void => {
  const firstChild = parent.childNodes[0]
  if (firstChild) {
    for (const node of nodes) {
      defaultTreeAdapter.insertBefore(parent, node, firstChild)
    }
  } else {
    for (const node of nodes) {
      defaultTreeAdapter.appendChild(parent, node)
    }
  }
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

export interface AssembleDocumentOptions {
  readonly view: Pick<ViewSpec, "id" | "consumes" | "html" | "css" | "script" | "history">
  readonly snapshot: FrontendSnapshot
  readonly mediaOrigin?: string
  /** Pre-compiled JS for `view.script`; when omitted, `view.script` is embedded as plain JS. */
  readonly compiledScript?: string
}

/**
 * Assembles the sandbox `srcdoc` without bundling a TypeScript transpiler (expects pre-compiled JS in `compiledScript`
 * or plain JS in `view.script`). A full document (`<!doctype html>` / `<html>`) is hosted as written; a fragment is
 * first the empty document `fragmentDocument` gives it. Into either the host puts two things, first in its head: the
 * CSP and the `window.tavern` prelude. The view's own `css` and `script` close its head and its body.
 */
export const assembleFrontendDocument = ({
  view,
  snapshot: whole,
  mediaOrigin,
  compiledScript,
}: AssembleDocumentOptions): string => {
  const singleConsumed = view.consumes?.length === 1 ? view.consumes[0] : undefined
  // the first snapshot carries the history window the view declared (history.ts), never more of the line
  const snapshot =
    whole.history && view.history !== undefined
      ? { ...whole, history: historyWindow(whole.history, view.history) }
      : whole
  const csp = frontendCsp(snapshot, mediaOrigin)
  const source = isFullDocument(view.html) ? view.html : fragmentDocument(view.html)
  const doc = parse(source)
  let htmlEl = findElement(doc, "html")
  if (!htmlEl) {
    htmlEl = createElement("html", [])
    defaultTreeAdapter.appendChild(doc, htmlEl)
  }
  let headEl = findElement(htmlEl, "head")
  if (!headEl) {
    headEl = createElement("head", [])
    prependChildren(htmlEl, [headEl])
  }
  let bodyEl = findElement(htmlEl, "body")
  if (!bodyEl) {
    bodyEl = createElement("body", [])
    defaultTreeAdapter.appendChild(htmlEl, bodyEl)
  }

  const cspMeta = createElement("meta", [
    { name: "http-equiv", value: "Content-Security-Policy" },
    { name: "content", value: csp },
  ])
  const preludeScript = createElement(
    "script",
    [{ name: "id", value: "__tavern_prelude__" }],
    escapeScriptText(buildPreludeScript(snapshot, singleConsumed)),
  )
  prependChildren(headEl, [cspMeta, preludeScript])

  if (view.css) {
    defaultTreeAdapter.appendChild(
      headEl,
      createElement("style", [{ name: "id", value: "__tavern_author_css__" }], escapeStyleText(view.css)),
    )
  }
  const script = compiledScript ?? view.script
  if (script) {
    defaultTreeAdapter.appendChild(
      bodyEl,
      createElement("script", [{ name: "id", value: "__tavern_author_js__" }], `\n${escapeScriptText(script)}\n`),
    )
  }
  return serialize(doc)
}
