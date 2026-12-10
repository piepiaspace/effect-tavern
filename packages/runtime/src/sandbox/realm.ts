import { Intrinsics, QuickJS, type WasiOptions } from "quickjs-wasi"
import type { Start } from "./policy.ts"
import { lockdown } from "./prelude.ts"

function deterministicWasi(seed: number): WasiOptions {
  let state = (seed ^ 0x9e3779b9) >>> 0
  return (memory) => ({
    clock_time_get(id: number, _precision: bigint, out: number) {
      new DataView(memory.buffer).setBigUint64(out, id === 0 ? (BigInt(seed) + 1n) * 1000n : 0n, true)
      return 0
    },
    random_get(ptr: number, len: number) {
      const bytes = new Uint8Array(memory.buffer, ptr, len)
      for (let i = 0; i < len; i++) {
        let n = (state = (state + 0x6d2b79f5) >>> 0)
        n = Math.imul(n ^ (n >>> 15), n | 1)
        n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
        bytes[i] = (n ^ (n >>> 14)) & 255
      }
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

export function realm(wasm: WebAssembly.Module, budget: Start["budget"], interrupt: () => boolean) {
  const vm = QuickJS.createSync(options(wasm, budget, interrupt))
  try {
    vm.evalCode(lockdown, "intrinsics.js").dispose()
    return vm
  } catch (cause) {
    vm.dispose()
    throw cause
  }
}

// Capture only trusted intrinsics. The seed setter is retained by handle, never
// exposed to card code. Restoring the image allocates fresh WASM linear memory.
export function pureRealm(wasm: WebAssembly.Module, initial: Start["budget"]) {
  const template = QuickJS.createSync(options(wasm, initial, () => false))
  try {
    return template.withScope(() => {
      const setter = template.evalCode(`(() => {
        let state = 0;
        Math.random = () => {
          let n = state = (state + 0x6d2b79f5) >>> 0;
          n = Math.imul(n ^ (n >>> 15), n | 1);
          n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
          return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
        };
        return seed => { state = seed; };
      })()`)
      template.evalCode(lockdown, "intrinsics.js").dispose()
      const token = template.exportHandle(setter)
      const snapshot = template.snapshot()
      return (budget: Start["budget"], interrupt: () => boolean) => {
        const vm = QuickJS.restoreSync(snapshot, options(wasm, budget, interrupt))
        try {
          vm.withScope(() => vm.callFunction(vm.importHandle(token), vm.undefined, vm.newNumber(budget.seed)))
          return vm
        } catch (cause) {
          vm.dispose()
          throw cause
        }
      }
    })
  } finally {
    template.dispose()
  }
}
