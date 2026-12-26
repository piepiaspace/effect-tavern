// The JS side of the two pilot kernels: a corpus written into linear memory once, a query's few bytes per call, and
// the rows read back as `u32`. `encodeInto` is inside every timed call, as the issue asks.
interface Exports {
  readonly memory: WebAssembly.Memory
  readonly blood_alloc: (len: number, align: number) => number
  readonly blood_free: (ptr: number, len: number) => void
  readonly __wasm_call_ctors?: () => void
  readonly [name: string]: unknown
}
type Call = (...args: (number | bigint)[]) => number | bigint

const encoder = new TextEncoder()

export class Kernel {
  readonly #e: Exports
  readonly #query: number
  readonly #rows: number
  static readonly QUERY = 4096
  static readonly ROWS = 1 << 20

  constructor(module: WebAssembly.Module) {
    if (WebAssembly.Module.imports(module).length) throw new Error("the kernel imports something from its host")
    this.#e = new WebAssembly.Instance(module, {}).exports as unknown as Exports
    this.#e.__wasm_call_ctors?.()
    this.#query = this.alloc(Kernel.QUERY)
    this.#rows = this.alloc(Kernel.ROWS)
  }
  get bytes(): number {
    return this.#e.memory.buffer.byteLength
  }
  alloc(n: number): number {
    const p = this.#e.blood_alloc(n, 16) >>> 0
    if (!p) throw new Error(`no memory for ${n} bytes`)
    return p
  }
  call(name: string, ...args: (number | bigint)[]): number | bigint {
    return (this.#e[name] as Call)(...args)
  }
  /** `text` in the reused query buffer, or in one of its own past its size (freed by the caller through `done`). */
  put(text: string): { ptr: number; len: number; done: () => void } {
    const own = text.length * 3 > Kernel.QUERY
    const cap = own ? text.length * 3 : Kernel.QUERY
    const ptr = own ? this.alloc(cap) : this.#query
    const { written } = encoder.encodeInto(text, new Uint8Array(this.#e.memory.buffer, ptr, cap))
    return { ptr, len: written, done: () => own && this.#e.blood_free(ptr, cap) }
  }
  u32(values: ArrayLike<number>): { ptr: number; done: () => void } {
    const size = Math.max(4, values.length * 4)
    const ptr = this.alloc(size)
    new Uint32Array(this.#e.memory.buffer, ptr, values.length).set(values)
    return { ptr, done: () => this.#e.blood_free(ptr, size) }
  }
  view(ptr: number, len: number): Uint8Array {
    return new Uint8Array(this.#e.memory.buffer, ptr, len)
  }
  get rows(): number {
    return this.#rows
  }
  read(n: number): Uint32Array {
    return new Uint32Array(this.#e.memory.buffer, this.#rows, n)
  }
}

export class Search {
  readonly #k: Kernel
  readonly #h: bigint
  constructor(module: WebAssembly.Module) {
    this.#k = new Kernel(module)
    this.#h = this.#k.call("search_new") as bigint
  }
  get bytes(): number {
    return this.#k.bytes
  }
  load(docs: readonly string[], index = false): void {
    const ends = new Uint32Array(docs.length)
    const parts = docs.map((d) => encoder.encode(d))
    let at = 0
    parts.forEach((p, i) => (ends[i] = at += p.length))
    const data = this.#k.alloc(Math.max(1, at))
    const table = this.#k.u32(ends)
    // a view taken after the last alloc: growing memory detaches older ones
    const memory = this.#k.view(data, at)
    parts.forEach((p, i) => memory.set(p, i ? ends[i - 1] : 0))
    if (!this.#k.call("search_load", this.#h, data, at, table.ptr, docs.length, Number(index)))
      throw new Error("the kernel refused the corpus")
    table.done()
    this.#k.call("blood_free", data, Math.max(1, at))
  }
  #ask(name: string, query: string, width: number): Uint32Array {
    const q = this.#k.put(query)
    const n = this.#k.call(name, this.#h, q.ptr, q.len, this.#k.rows, Kernel.ROWS / 4) as number
    q.done()
    return this.#k.read(n * width)
  }
  /** `(doc, score, start, end)` per row. */
  fuzzy(query: string): Uint32Array {
    return this.#ask("search_fuzzy", query, 4)
  }
  /** `(doc, score * 1024)` per row. */
  rank(query: string): Uint32Array {
    return this.#ask("search_rank", query, 2)
  }
  /** `(doc, needle, start, end)` per hit. */
  literals(needles: readonly string[]): Uint32Array {
    const parts = needles.map((n) => encoder.encode(n))
    let at = 0
    const ends = this.#k.u32(parts.map((p) => (at += p.length)))
    const q = this.#k.put(needles.join(""))
    const n = this.#k.call(
      "search_literals",
      this.#h,
      q.ptr,
      q.len,
      ends.ptr,
      needles.length,
      this.#k.rows,
      Kernel.ROWS / 4,
    ) as number
    q.done()
    ends.done()
    return this.#k.read(n * 4)
  }
}

export class Prose {
  readonly #k: Kernel
  constructor(module: WebAssembly.Module) {
    this.#k = new Kernel(module)
  }
  get bytes(): number {
    return this.#k.bytes
  }
  /** The block and inline events of `text`, three `u32`s each. */
  markdown(text: string): Uint32Array {
    const s = this.#k.put(text)
    const n = this.#k.call("prose_markdown", s.ptr, s.len, this.#k.rows, Kernel.ROWS / 4) as number
    s.done()
    return this.#k.read(Math.min(n, Kernel.ROWS / 4))
  }
  lexer(lang: string): { feed: (lines: string) => Uint32Array; free: () => void } {
    const s = this.#k.put(lang)
    const h = this.#k.call("prose_lexer_new", s.ptr, s.len) as bigint
    s.done()
    return {
      feed: (lines) => {
        const t = this.#k.put(lines)
        const n = this.#k.call("prose_lexer_feed", h, t.ptr, t.len, this.#k.rows, Kernel.ROWS / 4) as number
        t.done()
        return this.#k.read(Math.min(n, Kernel.ROWS / 4))
      },
      free: () => void this.#k.call("prose_lexer_free", h),
    }
  }
}
