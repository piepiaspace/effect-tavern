import { transform } from "sucrase"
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

const transpiledScripts = new Map<string, string>()
const MAX_TRANSPILED_SCRIPTS = 64

/** Strips TypeScript types from a view's `script` via sucrase (<1ms, zero bundler), LRU-cached by source text. */
export const transpileViewScript = (source: string): string => {
  const hit = transpiledScripts.get(source)
  if (hit !== undefined) {
    transpiledScripts.delete(source)
    transpiledScripts.set(source, hit)
    return hit
  }
  const code = transform(source, { transforms: ["typescript"], disableESTransforms: true }).code
  if (transpiledScripts.size >= MAX_TRANSPILED_SCRIPTS) {
    const oldest = transpiledScripts.keys().next().value
    if (oldest !== undefined) transpiledScripts.delete(oldest)
  }
  transpiledScripts.set(source, code)
  return code
}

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
  function applyHostMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "snapshot") {
      var folded = takeSnapshot(msg.reason, msg.snapshot, msg.history);
      if (folded && msg.history) emit("history:delta", msg.history);
      emit("snapshot", { reason: msg.reason, snapshot: snap });
      notifySubs();
    } else if (msg.kind === "draft") {
      with_({ draft: msg.draft });
      emit("draft", msg.draft);
      notifySubs();
    } else if (msg.kind === "draft:delta") {
      var nextText = msg.reset ? msg.delta : ((snap.draft && snap.draft.runId === msg.runId ? snap.draft.text : "") + msg.delta);
      if (snap.draft && snap.draft.runId === msg.runId) with_({ draft: Object.assign({}, snap.draft, { text: nextText }) });
      emit("draft:delta", { runId: msg.runId, delta: msg.delta, text: nextText });
      notifySubs();
    } else if (msg.kind === "status:change") {
      with_({ status: msg.status });
      emit("status:change", msg.status);
      notifySubs();
    } else if (msg.kind === "state:patch") {
      with_({
        state: msg.after,
        derived: msg.derived,
        meta: msg.meta,
        turn: snap.turn ? Object.assign({}, snap.turn, { events: msg.events }) : snap.turn
      });
      emit("state:patch", msg);
      notifySubs();
    } else if (msg.kind === "theater:update") {
      if (snap.turn) {
        var theaters = Object.assign({}, snap.turn.theaters);
        theaters[msg.theaterId] = msg.value;
        var patch = { turn: Object.assign({}, snap.turn, { theaters: theaters }) };
        if (singleConsumed === msg.theaterId) patch.value = msg.value;
        with_(patch);
      }
      emit("theater:update", msg);
      notifySubs();
    } else if (msg.kind === "theme:change") {
      with_({ theme: { scheme: msg.scheme } });
      emit("theme:change", msg);
      notifySubs();
    } else if (msg.kind === "composer:change") {
      with_({ composer: { text: msg.text, note: msg.note } });
      emit("composer:change", msg);
      notifySubs();
    } else if (msg.kind === "ack") {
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
    }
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
      return rpc({ method: "earlier", before: held[0].id, count: count }).then(function(entries) {
        if (entries.length && snap.history === held) {
          with_({ history: entries.concat(held) });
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
  readonly view: Pick<ViewSpec, "id" | "consumes" | "html" | "css" | "script" | "history">
  readonly snapshot: FrontendSnapshot
  readonly mediaOrigin?: string
  /** Pre-compiled JS for `view.script` (or custom transpiler); defaults to `transpileViewScript`. */
  readonly compiledScript?: string
}

/**
 * Assembles the sandbox `srcdoc`, the same wherever the view mounts. A full document (`<!doctype html>` / `<html>`) is
 * hosted as written; a fragment is first the empty document `fragmentDocument` gives it. Into either the host puts two
 * things, first in its head: the CSP and the `window.tavern` prelude. The view's own `css` and `script` close its head
 * and its body.
 */
export const buildFrontendDocument = ({
  view,
  snapshot: whole,
  mediaOrigin,
  compiledScript,
}: BuildDocumentOptions): string => {
  const singleConsumed = view.consumes?.length === 1 ? view.consumes[0] : undefined
  // the first snapshot carries the history window the view declared (history.ts), never more of the line
  const snapshot =
    whole.history && view.history !== undefined
      ? { ...whole, history: historyWindow(whole.history, view.history) }
      : whole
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
  const script = compiledScript ?? (view.script ? transpileViewScript(view.script) : undefined)
  if (script)
    doc = insertBeforeLastTag(
      doc,
      "</body>",
      `<script id="__tavern_author_js__">\n${escapeScriptText(script)}\n</script>`,
    )
  return doc
}
