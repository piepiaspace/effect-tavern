// The client's state engine: effect/reactivity's Atom + AtomRegistry surface (make, keepAlive, registry.get/set/
// update/subscribe) on Solid 2 signals, so the state modules (turn-state.ts, library.ts and their kin) and their readers keep their shape with one reactive system in the
// page. An atom is its own tracked getter: `make(v)` is a signal, `make(get => …)` a memo whose `get` tracks. Everything
// lives under one root owned by no component, for the page's life, as the registry did.
import {
  type Accessor,
  createEffect,
  createMemo,
  createProjection,
  createRoot,
  createSignal,
  flush,
  getOwner,
  markRaw,
  runWithOwner,
  untrack,
} from "solid-js"

export interface Atom<A> extends Accessor<A> {
  pipe<B>(f: (self: this) => B): B
}
export interface Writable<A> extends Atom<A> {
  set: (f: (a: A) => A) => void
}

const root = runWithOwner(null, () => createRoot(() => getOwner()))!
const pipe = function <T, B>(this: T, f: (self: T) => B): B {
  return f(this)
}

/** `equals`: when a derived value is the one before it, kept as it was, so a write it does not depend on wakes nothing. */
export function make<A>(
  derive: (get: <B>(a: Atom<B>) => B) => A,
  options?: { readonly equals: (a: A, b: A) => boolean },
): Atom<A>
export function make<A>(value: A): Writable<A>
export function make<A>(
  arg: A | ((get: <B>(a: Atom<B>) => B) => A),
  options?: { readonly equals: (a: A, b: A) => boolean },
): Atom<A> {
  return runWithOwner(root, () => {
    if (typeof arg === "function") {
      const derive = arg as (get: <B>(a: Atom<B>) => B) => A
      return Object.assign(
        createMemo(() => derive((a) => a()), options),
        { pipe },
      )
    }
    // oxlint-disable-next-line typescript/no-unsafe-function-type -- createSignal's value overload is typed Exclude<T, Function>
    const [get, set] = createSignal(arg as Exclude<A, Function>)
    return Object.assign(get as Accessor<A>, { pipe, set: (f: (a: A) => A) => void set(f as never) })
  })
}

/** `fn` under the page's one root: a derived store or memo made outside `make` lives as long as the atoms do. */
export const inRoot = <T>(fn: () => T): T => runWithOwner(root, fn)

/** Memos already live for the page under the one root. */
export const keepAlive = <T>(self: T): T => self

/** O(1) per-key selection over a single active key (Solid 2's replacement for `createSelector`). */
export const selector = <K extends number | string>(source: () => K | null | undefined): ((key: K) => boolean) => {
  let map: Record<PropertyKey, boolean> | undefined
  const init = () => {
    if (!map) {
      map = inRoot(() => {
        let prev: K | null | undefined = null
        return createProjection<Record<PropertyKey, boolean>>((draft) => {
          const next = source()
          if (prev != null && prev !== next) delete draft[prev]
          if (next != null) draft[next] = true
          prev = next
        }, {})
      })
    }
    return map
  }
  return (key: K) => Boolean(init()[key])
}

/** Local O(1) per-key selection over a single active key, scoped to the caller's reactive owner. */
export const createKeyedSelector = <K extends number | string>(
  source: () => K | null | undefined,
): ((key: K) => boolean) => {
  let prev: K | null | undefined = null
  const map = createProjection<Record<PropertyKey, boolean>>((draft) => {
    const next = source()
    if (prev != null && prev !== next) delete draft[prev]
    if (next != null) draft[next] = true
    prev = next
  }, {})
  return (key: K) => Boolean(map[key])
}

/** Local O(1) per-key membership over a small active key set, scoped to the caller's reactive owner. */
export const createKeyedSetSelector = <K extends number | string>(source: () => Iterable<K>): ((key: K) => boolean) => {
  let prev = new Set<K>()
  const map = createProjection<Record<PropertyKey, boolean>>((draft) => {
    const next = new Set<K>(source())
    for (const key of prev) {
      if (!next.has(key)) delete draft[key]
    }
    for (const key of next) {
      if (!prev.has(key)) draft[key] = true
    }
    prev = next
  }, {})
  return (key: K) => Boolean(map[key])
}

const parentKey = (parent: number | null): string => (parent === null ? "root" : String(parent))
export const sameItems = <T>(a: readonly T[] | undefined, b: readonly T[]): boolean =>
  !!a && a.length === b.length && a.every((x, i) => x === b[i])

/** Per-parent sibling lookup backed by a keyed projection so adding a child under P wakes only readers of P. */
export const parentIndex = <T extends { readonly id: number; readonly parent: number | null }>(
  source: () => { readonly nodes: ReadonlyMap<number, T> } | undefined,
): ((parent: number | null) => readonly T[]) => {
  const empty: readonly T[] = []
  const prev = new Map<string, readonly T[]>()
  const store = inRoot(() =>
    createProjection<Record<string, readonly T[]>>((draft) => {
      const tree = source()
      const next = new Map<string, T[]>()
      if (tree) {
        for (const n of tree.nodes.values()) {
          const key = parentKey(n.parent)
          const bucket = next.get(key)
          if (bucket) bucket.push(n)
          else next.set(key, [n])
        }
      }
      for (const key of prev.keys()) {
        if (!next.has(key)) {
          delete draft[key]
          prev.delete(key)
        }
      }
      for (const [key, bucket] of next) {
        if (bucket.length > 1) bucket.sort((a, b) => a.id - b.id)
        if (!sameItems(prev.get(key), bucket)) {
          const raw = markRaw(bucket)
          draft[key] = raw
          prev.set(key, raw)
        }
      }
    }, {}),
  )
  return (parent) => store[parentKey(parent)] ?? empty
}

// A write is visible to reads after Solid's microtask flush. A non-reactive get after a write in the same tick (the
// handlers, the wire's apply loop) flushes first, once for every write since the last flush: consecutive writes still
// land together, and a stretch of writes with no get between them (a streamed frame) waits for the microtask.
// Queueing the clear ahead of `a.set(f)` resets `dirty` right before Solid's own microtask flush runs effect
// callbacks, and skipping `flush()` under an owner prevents reentrant `FLUSH_IN_EFFECT_CALLBACK` warnings when an
// effect or component body reads an atom after writing one.
let dirty = false
let writeGen = 0
let subDepth = 0
const write = <A>(a: Writable<A>, f: (a: A) => A) => {
  if (!dirty && !subDepth) {
    dirty = true
    const mark = ++writeGen
    queueMicrotask(() => {
      if (writeGen === mark) dirty = false
    })
  }
  a.set(f)
}
export const registry = {
  get: <A>(a: Atom<A>): A => {
    if (dirty && !subDepth && !getOwner()) {
      dirty = false
      try {
        flush()
      } catch {
        // inside an action, where flush() is not reentrant: the pending writes stay in the transaction
        dirty = true
      }
    }
    return untrack(a)
  },
  set: <A>(a: Writable<A>, v: A): void => write(a, () => v),
  update: <A>(a: Writable<A>, f: (a: A) => A): void => write(a, f),
  /** `f` on every change after this call (not the current value); returns the unsubscribe. */
  subscribe: <A>(a: Atom<A>, f: (a: A) => void): (() => void) =>
    runWithOwner(root, () =>
      createRoot((dispose) => {
        createEffect(
          a,
          (v) => {
            subDepth++
            try {
              f(v)
            } finally {
              subDepth--
            }
          },
          { defer: true },
        )
        return dispose
      }),
    ),
}
