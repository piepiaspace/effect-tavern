// A view's page with just enough of a document for a script to draw a column of rows in it: elements in a tree, a layout
// that stacks the rows, and a window that scrolls over them. What a test reads is what the reader has: which elements
// are there, which stood where they were, and where the page is.
import { runInNewContext } from "node:vm"
import { buildFrontendDocument } from "@effect-tavern/runtime/src/frontend/document.ts"
import {
  mountFrontendHost,
  type FrontendFrame,
  type FrontendHostHandlers,
} from "@effect-tavern/runtime/src/frontend/host.ts"
import type { FrontendSnapshot } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"

type Listener = (event?: unknown) => void

export class El {
  parentElement: El | null = null
  children: El[] = []
  dataset: Record<string, string | undefined> = {}
  style: Record<string, string> = {}
  attributes = new Map<string, string>()
  hidden = false
  private own = ""
  private classes = new Set<string>()
  private listeners: Record<string, Listener[]> = {}
  constructor(
    readonly tag: string,
    private readonly page: { top: (el: El) => number; root: El },
  ) {}

  get className() {
    return [...this.classes].join(" ")
  }
  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean))
  }
  get classList() {
    return {
      add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
    }
  }
  get textContent(): string {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this.own
  }
  set textContent(v: string) {
    this.replaceChildren()
    this.own = v
  }
  get isConnected(): boolean {
    return this === this.page.root || !!this.parentElement?.isConnected
  }
  get firstElementChild(): El | null {
    return this.children[0] ?? null
  }
  get lastElementChild(): El | null {
    return this.children.at(-1) ?? null
  }
  get nextElementSibling(): El | null {
    const all = this.parentElement?.children ?? []
    return all[all.indexOf(this) + 1] ?? null
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
    this.parentElement = null
  }
  insertBefore(el: El, before: El | null) {
    el.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, el)
    el.parentElement = this
    return el
  }
  append(...els: El[]) {
    for (const el of els) this.insertBefore(el, null)
  }
  replaceChildren(...els: El[]) {
    for (const c of this.children) c.remove() // each leaves by a new array
    this.append(...els)
  }
  replaceWith(el: El) {
    this.parentElement!.insertBefore(el, this)
    this.remove()
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  toggleAttribute(name: string, on: boolean) {
    if (on) this.attributes.set(name, "")
    else this.attributes.delete(name)
  }
  addEventListener(type: string, fn: Listener) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  click() {
    for (const fn of this.listeners["click"] ?? []) fn()
  }
  /** A tag or one class, all the views here ask for. */
  querySelectorAll(selector: string): El[] {
    return this.children.flatMap((c) => [
      ...((selector.startsWith(".") ? c.classes.has(selector.slice(1)) : c.tag === selector) ? [c] : []),
      ...c.querySelectorAll(selector),
    ])
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  getBoundingClientRect() {
    const top = this.page.top(this)
    return { top, bottom: top + heightOf(this) }
  }
}

/** A line of text is 20 high and a picture 300: a row is as high as what it holds. */
const heightOf = (el: El): number =>
  el.tag === "img" ? 300 : el.children.length ? el.children.reduce((h, c) => h + heightOf(c), 0) : 20

/** The view mounted by the real host, its script run against the page above; its rows are the children of `#list`. */
export const openPage = (
  view: ViewSpec,
  snapshot: FrontendSnapshot,
  list: string,
  handlers: Omit<FrontendHostHandlers, "viewId" | "history" | "initialSnapshot"> = {},
) => {
  const WINDOW = 200
  const scroller = {
    at: 0,
    clientHeight: WINDOW,
    get scrollHeight() {
      return Math.max(WINDOW, heightOf(rows))
    },
    get scrollTop() {
      return this.at
    },
    set scrollTop(v: number) {
      this.at = Math.max(0, Math.min(v, this.scrollHeight - WINDOW))
      for (const fn of heard["scroll"] ?? []) fn()
    },
  }
  const top = (el: El): number => {
    if (el === rows) return -scroller.at
    const { parentElement: up } = el
    if (!up) return 0
    return up.children.slice(0, up.children.indexOf(el)).reduce((y, c) => y + heightOf(c), top(up))
  }
  const page = { top, root: undefined as unknown as El }
  const byId = new Map<string, El>()
  for (const [, tag, id] of view.html.matchAll(/<(\w+)[^>]*\bid="([\w-]+)"/g)) byId.set(id, new El(tag, page))
  const rows = byId.get(list)!
  page.root = rows

  const heard: Record<string, Listener[]> = {}
  const on = (type: string, fn: Listener) => void (heard[type] ??= []).push(fn)
  const global: Record<string, unknown> = {
    console,
    setTimeout,
    queueMicrotask,
    addEventListener: on,
    IntersectionObserver: class {
      observe() {}
    },
    document: {
      addEventListener: on,
      createElement: (tag: string) => new El(tag, page),
      getElementById: (id: string) => byId.get(id) ?? null,
      scrollingElement: scroller,
      documentElement: new El("html", page),
    },
  }
  global["window"] = global
  let loaded: Listener | undefined
  const element: FrontendFrame = {
    contentWindow: {
      postMessage: (data, _origin, ports) => {
        for (const fn of heard["message"] ?? []) fn({ data, ports })
      },
    },
    addEventListener: (_type, fn) => void (loaded = fn),
    removeEventListener: () => {},
  }
  const host = mountFrontendHost(element, {
    ...handlers,
    viewId: view.id,
    history: view.history,
    initialSnapshot: snapshot,
  })
  const scripts = buildFrontendDocument({ view, snapshot }).matchAll(
    /<script id="__tavern_(?:prelude|author_js)__">([\s\S]*?)<\/script>/g,
  )
  for (const [, code] of scripts) runInNewContext(code, global)
  loaded?.()
  return { host, rows, scroller, byId }
}
