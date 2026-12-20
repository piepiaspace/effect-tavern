import { STRINGIFY_JSON_SOURCE } from "./policy.ts"
// These programs run inside QuickJS. Only JSON strings cross its native callback.
export const lockdown = String.raw`
(() => {
  "use strict";
  if (typeof globalThis.structuredClone !== "function") {
    const clone = (value, seen) => {
      if (value === null || typeof value !== "object") {
        if (typeof value === "function" || typeof value === "symbol") throw new TypeError("Value could not be cloned");
        return value;
      }
      if (seen.has(value)) return seen.get(value);
      if (Array.isArray(value)) {
        const out = [];
        seen.set(value, out);
        for (let i = 0; i < value.length; i++) out[i] = clone(value[i], seen);
        return out;
      }
      if (value instanceof RegExp) return new RegExp(value.source, value.flags);
      if (value instanceof Map) {
        const out = new Map();
        seen.set(value, out);
        for (const [k, v] of value) out.set(clone(k, seen), clone(v, seen));
        return out;
      }
      if (value instanceof Set) {
        const out = new Set();
        seen.set(value, out);
        for (const v of value) out.add(clone(v, seen));
        return out;
      }
      if (ArrayBuffer.isView(value)) return new value.constructor(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      if (value instanceof ArrayBuffer) return value.slice(0);
      const out = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
      seen.set(value, out);
      for (const key of Object.keys(value)) {
        Object.defineProperty(out, key, {
          value: clone(value[key], seen),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return out;
    };
    globalThis.structuredClone = function structuredClone(value) { return clone(value, new Map()); };
  }
  const queue = [], seen = new Set([globalThis]);
  function visit(value) {
    if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) return;
    seen.add(value); queue.push(value);
  }
  function children(obj) {
    visit(Object.getPrototypeOf(obj));
    for (const key of Reflect.ownKeys(obj)) {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      visit(d.value); visit(d.get); visit(d.set);
    }
  }
  // Include intrinsic objects reachable only through instances.
  children(globalThis);
  for (const value of [function*(){}, async function(){}, async function*(){},
      (function*(){})(), (async function*(){})(), [][Symbol.iterator](),
      new Map().entries(), new Set().values(), ""[Symbol.iterator](), /a/[Symbol.matchAll]("")]) visit(Object.getPrototypeOf(value));
  const overridable = new Set(["constructor", "name", "message", "toString", "toLocaleString", "valueOf", "toJSON"]);
  for (let i = 0; i < queue.length; i++) {
    const obj = queue[i];
    children(obj);
    for (const key of Reflect.ownKeys(obj)) {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      if (!d.configurable || !d.writable || (obj !== Object.prototype && !overridable.has(key))) continue;
      const get = Object.setPrototypeOf(() => d.value, null);
      const set = Object.setPrototypeOf(function(value) {
        if (this === obj) throw new TypeError("Frozen intrinsic");
        Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
      }, null);
      Object.defineProperty(obj, key, { get: Object.freeze(get), set: Object.freeze(set), enumerable: d.enumerable });
    }
    Object.freeze(obj);
  }
  // Lock the built-in bindings too. Host capabilities are installed once, afterwards.
  for (const key of Reflect.ownKeys(globalThis)) {
    const d = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, "value" in d ? {writable:false, configurable:false} : {configurable:false});
  }
})()
`

// The settlement function and raw bridge are lexical capabilities held only by the host.
export const bootstrap = String.raw`(function(bridge, namesJson, snapshotJson) {
  "use strict";
  const pending = new Map(), root = Object.create(null);
  let serial = 0;
  const encode = (${STRINGIFY_JSON_SOURCE});
  const tools = Object.create(null), names = JSON.parse(namesJson);
  const snap = snapshotJson && snapshotJson !== "null" ? JSON.parse(snapshotJson) : null;
  function send(message) { bridge(encode(message)); }
  function spell(name) { return name.toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function distance(a, b) {
    let row = Array.from({length:b.length+1}, (_, i) => i);
    for (let i=0; i<a.length; i++) {
      const next = [i+1];
      for (let j=0; j<b.length; j++) next.push(Math.min(next[j]+1, row[j+1]+1, row[j]+Number(a[i]!==b[j])));
      row = next;
    }
    return row[b.length];
  }
  const allNames = names.slice();
  if (snap) {
    const readPtr = (obj, path) => {
      if (typeof path !== "string") throw new TypeError("host.state.pointer(path): path must be a string");
      if (!path) return obj;
      const segs = path.startsWith("/")
        ? path.slice(1).split("/").map(s => s.replace(/~1/g, "/").replace(/~0/g, "~"))
        : path.split(".");
      let cur = obj;
      for (const seg of segs) {
        if (cur === null || typeof cur !== "object") return undefined;
        if (Array.isArray(cur)) {
          const idx = Number(seg);
          if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
          cur = cur[idx];
        } else {
          if (!Object.hasOwn(cur, seg)) return undefined;
          cur = cur[seg];
        }
      }
      return cur;
    };
    const stateNs = Object.create(null);
    stateNs.get = (mode) => {
      if (mode === undefined || mode === "full") return structuredClone(snap.state);
      if (mode === "news") return structuredClone(snap.newsState !== undefined ? snap.newsState : snap.state);
      throw new TypeError('host.state.get(mode?): mode must be "full" or "news"');
    };
    stateNs.pointer = (path) => {
      const val = readPtr(snap.state, path);
      return val === undefined ? undefined : structuredClone(val);
    };
    stateNs.derived = () => structuredClone(snap.derived ?? {});
    root.state = stateNs;
    for (const k of ["state.get", "state.pointer", "state.derived"]) {
      tools[k] = stateNs[k.slice(6)];
      if (!allNames.includes(k)) allNames.push(k);
    }
  }
  function namespace(obj, prefix) {
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] !== "function") obj[key] = namespace(obj[key], prefix + key + ".");
    }
    Object.freeze(obj);
    return new Proxy(obj, {get(target, key) {
      if (typeof key !== "string" || Object.hasOwn(target, key)) return target[key];
      const path = prefix + key, normalized = spell(path);
      const matches = Object.keys(target).filter(k => spell(prefix + k) === normalized);
      const deeper = allNames.filter(n => n.startsWith(prefix) && n.slice(prefix.length).includes(".") && spell(n) === normalized);
      if (matches.length + deeper.length === 1) return matches.length ? target[matches[0]] : tools[deeper[0]];
      const ranked = allNames.map(n => [n, distance(normalized, spell(n))]).sort((a,b) => a[1]-b[1]);
      const hints = ranked.slice(0,3).map(([n]) => "host." + n);
      throw new TypeError("host." + path + " does not exist." + (hints.length ? " Did you mean " + hints.join(", ") + "?" : ""));
    }});
  }
  for (const name of names) {
    const path = name.split("."), leaf = path.pop();
    let obj = root;
    for (const key of path) obj = obj[key] ??= Object.create(null);
    tools[name] = obj[leaf] = (...args) => new Promise((resolve, reject) => {
      const absent = args.flatMap((v, i) => v === undefined ? [i] : []);
      // Failed argument serialization never consumes a sequence number.
      const id = serial + 1, wire = encode({kind:"call", id, name, args, absent});
      serial = id;
      pending.set(id, {resolve, reject});
      bridge(wire);
    });
  }
  const log = (...args) => send({kind:"log", text:args.map(x => typeof x === "string" ? x : x === undefined ? "undefined" : encode(x)).join(" ")});
  Object.defineProperties(globalThis, {
    host: {value:namespace(root, "")},
    console: {value:Object.freeze({log, info:log, warn:log, error:log, debug:log})}
  });
  function fail(e) {
    let message = e instanceof Error && typeof e.code === "string" ? e.name + ": " + e.code + ": " + e.message : String(e);
    if (e instanceof Error && e.stack) message += "\n" + e.stack.split("\n").filter(line => !line.includes("bridge.js")).join("\n");
    const binding = /\b(host|console) is not initialized\b|redeclaration of '(host|console)'/.exec(message);
    const hidden = binding && (binding[1] || binding[2]);
    if (hidden) message += "\nA local binding hides the global " + hidden + "; rename it.";
    send({kind:"error", message});
  }
  return {
    run(thunk) {
      Promise.resolve().then(thunk)
        .then(v => typeof v === "function" ? v() : v)
        .then(value => send({kind:"done", value}))
        .catch(fail);
    },
    runAsync(promise) {
      Promise.resolve(promise)
        .then(r => r && typeof r === "object" && "value" in r ? r.value : r)
        .then(v => typeof v === "function" ? v() : v)
        .then(value => send({kind:"done", value}))
        .catch(fail);
    },
    reply(json) {
      const r = JSON.parse(json), job = pending.get(r.id);
      if (!job) return;
      pending.delete(r.id);
      if (r.ok) return job.resolve(r.value);
      const error = new Error(r.message);
      if (r.code !== undefined) error.code = r.code;
      if (r.fault !== undefined) error.fault = r.fault;
      job.reject(error);
    }
  };
})
`
