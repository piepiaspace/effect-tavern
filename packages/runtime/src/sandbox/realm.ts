import { Intrinsics, QuickJS, type WasiOptions } from "quickjs-wasi"
import type { Start } from "./policy.ts"
import { lockdown } from "./prelude.ts"

// The same generator for WASI here and for Math.random in QuickJS (as source: a function's own text is not there to
// read in a binary built without it, `--no-compile-function-source`).
const MULBERRY32_SOURCE = String.raw`function mulberry32(seed) {
  return () => {
    let n = (seed = (seed + 0x6d2b79f5) >>> 0)
    n = Math.imul(n ^ (n >>> 15), n | 1)
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
    return (n ^ (n >>> 14)) >>> 0
  }
}`
function mulberry32(seed: number) {
  return () => {
    let n = (seed = (seed + 0x6d2b79f5) >>> 0)
    n = Math.imul(n ^ (n >>> 15), n | 1)
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
    return (n ^ (n >>> 14)) >>> 0
  }
}
function deterministicWasi(seed: number): WasiOptions {
  const draw = mulberry32(seed ^ 0x9e3779b9)
  return (memory) => ({
    clock_time_get(id: number, _precision: bigint, out: number) {
      new DataView(memory.buffer).setBigUint64(out, id === 0 ? (BigInt(seed) + 1n) * 1000n : 0n, true)
      return 0
    },
    random_get(ptr: number, len: number) {
      const bytes = new Uint8Array(memory.buffer, ptr, len)
      for (let i = 0; i < len; i++) bytes[i] = draw() & 255
      return 0
    },
    fd_write(_fd: number, iov: number, count: number, out: number) {
      const view = new DataView(memory.buffer)
      let written = 0
      for (let i = 0; i < count; i++) written += view.getUint32(iov + 8 * i + 4, true)
      view.setUint32(out, written, true)
      return 0
    },
  })
}

// Compile once outside the fold. Each call gets fresh linear memory, intrinsics and PRNG.
function options(wasm: WebAssembly.Module, budget: Start["budget"], interrupt: () => boolean) {
  return {
    wasm,
    wasi: deterministicWasi(budget.seed),
    timezoneOffset: 0,
    intrinsics: Intrinsics.ALL & ~Intrinsics.WEAK_REF & ~Intrinsics.DATE,
    memoryLimit: budget.memoryBytes,
    maxStackSize: 256 << 10,
    interruptHandler: interrupt,
  }
}

// A snapshot contains only trusted intrinsics. Every restore owns fresh WASM memory.
export function prepareRealm(wasm: WebAssembly.Module, initial: Start["budget"]) {
  const template = QuickJS.createSync(options(wasm, initial, () => false))
  try {
    return template.withScope(() => {
      const setter = template.evalCode(`(() => {
        const generator = (${MULBERRY32_SOURCE});
        let draw = generator(0);
        Math.random = () => draw() / 4294967296;
        return seed => { draw = generator(seed); };
      })()`)
      template.evalCode(lockdown, "intrinsics.js").dispose()
      return { wasm, token: template.exportHandle(setter), snapshot: template.snapshot() }
    })
  } finally {
    template.dispose()
  }
}
export type Realm = ReturnType<typeof prepareRealm>
export function restoreRealm(image: Realm, budget: Start["budget"], interrupt: () => boolean) {
  const vm = QuickJS.restoreSync(image.snapshot, options(image.wasm, budget, interrupt))
  try {
    vm.withScope(() => vm.callFunction(vm.importHandle(image.token), vm.undefined, vm.newNumber(budget.seed)))
    return vm
  } catch (cause) {
    vm.dispose()
    throw cause
  }
}
