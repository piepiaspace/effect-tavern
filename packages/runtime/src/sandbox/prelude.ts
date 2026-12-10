// These programs run inside QuickJS. Only JSON strings cross its native callback.
export const lockdown = String.raw`
(() => {
  "use strict";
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
      new Map().entries(), new Set().values(), ""[Symbol.iterator]()]) visit(Object.getPrototypeOf(value));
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

export const stringify = String.raw`(value) => JSON.stringify(value, (_, item) => {
  if (item === null || typeof item === "string" || typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item)) ||
      (typeof item === "object" && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null))) return item;
  throw new TypeError("Expected a JSON value");
})`

// The settlement function and raw bridge are lexical capabilities held only by the host.
export const bootstrap = String.raw`(function(bridge, namesJson) {
  "use strict";
  const pending = new Map(), root = Object.create(null);
  let serial = 0;
  const encode = ${stringify};
  function send(message) { bridge(encode(message)); }
  function spell(name) { return name.toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function namespace(obj, prefix) {
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] !== "function") obj[key] = namespace(obj[key], prefix + key + ".");
    }
    Object.freeze(obj);
    return new Proxy(obj, {get(target, key) {
      if (typeof key !== "string" || Object.hasOwn(target, key)) return target[key];
      const names = Object.keys(target), matching = names.filter(name => spell(name) === spell(key));
      if (matching.length === 1) return target[matching[0]];
      throw new TypeError(prefix + key + " does not exist. Available: " + names.join(", "));
    }});
  }
  for (const name of JSON.parse(namesJson)) {
    const path = name.split("."), leaf = path.pop();
    let obj = root;
    for (const key of path) obj = obj[key] ??= Object.create(null);
    obj[leaf] = (...args) => new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, {resolve, reject});
      send({kind:"call", id, name, args});
    });
  }
  const log = (...args) => send({kind:"log", text:args.map(x => typeof x === "string" ? x : encode(x)).join(" ")});
  Object.defineProperties(globalThis, {
    host: {value:namespace(root, "host.")},
    console: {value:Object.freeze({log, info:log, warn:log, error:log, debug:log})}
  });
  function fail(e) {
    let message = String(e);
    if (e instanceof Error && e.stack) message += "\n" + e.stack;
    if (/\bhost is not initialized\b/.test(message)) message += "\nA local binding hides the global host; rename it.";
    send({kind:"error", message});
  }
  return {
    run(thunk) { thunk().then(value => send({kind:"done", value})).catch(fail); },
    reply(json) {
      const r = JSON.parse(json), job = pending.get(r.id);
      if (!job) return;
      pending.delete(r.id);
      if (r.ok) job.resolve(r.value); else job.reject(new Error(r.message));
    }
  };
})
`
