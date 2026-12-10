import { Effect } from "effect"
import type { TurnSignal } from "../pipeline/signal.ts"
import { javascript } from "./source.ts"
import { pureRealm } from "./realm.ts"
import { stringify } from "./prelude.ts"
import { launch, type Port } from "./launcher.ts"
import {
  checkSize,
  encode,
  limits,
  messageOf,
  OFFSTAGE,
  PURE,
  SandboxError,
  type CallTrace,
  type GuestEvent,
  type HostTools,
  type Json,
  type Policy,
  type RunResult,
} from "./policy.ts"

export { SandboxError } from "./policy.ts"
export type { HostTools, Policy, RunResult } from "./policy.ts"

// Supply the shipped quickjs-wasi/quickjs.wasm bytes (Bun.file or a bundled web asset).
// This preparation also owns the stripped source cache; callers can drop it with their card.
export async function prepareSandbox(
  input: Uint8Array<ArrayBuffer> | ArrayBuffer,
  options: { worker?: () => Worker } = {},
) {
  const bytes = new Uint8Array(input instanceof ArrayBuffer ? input.slice(0) : input)
  const wasm = await WebAssembly.compile(bytes)
  const freshPure = pureRealm(wasm, limits(PURE, {}))
  let lastModule: { source: string; bytecode: Uint8Array; length: number } | undefined

  function preparePure(source: string) {
    if (lastModule?.source !== source) {
      const compiled = javascript(source, PURE.maxBytes, true)
      const compiler = freshPure(limits(PURE, {}), () => false)
      try {
        // CommonJS exports are local to each call. evalBytecode only creates the
        // wrapper; module initialization is metered along with the named function.
        const bytecode = compiler.compile(
          `(function(select) {
          const exports = Object.create(null);
          ${compiled}
          return exports[select] ?? eval(select);
        })`,
          "card.js",
        )
        lastModule = { source, bytecode, length: new TextEncoder().encode(source).byteLength }
      } finally {
        compiler.dispose()
      }
    }
    const { bytecode, length } = lastModule
    return (fnName: string, args: readonly Json[], policy: Policy = {}): Json => {
      const budget = limits(PURE, policy)
      if (length > budget.maxBytes) throw new RangeError("Sandbox byte limit exceeded")
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) throw new TypeError("Invalid pure function name")
      const inputJson = encode(args, budget.maxBytes)
      let deadline = Infinity
      const expired = () => performance.now() >= deadline
      const vm = freshPure(budget, expired)
      try {
        return vm.withScope(() => {
          const module = vm.evalBytecode(bytecode)
          const invoke = vm.evalCode(
            `(function(fn, input) {return (${stringify})(fn(...JSON.parse(input)))})`,
            "pure.js",
          )
          const name = vm.newString(fnName)
          const json = vm.newString(inputJson)
          deadline = performance.now() + Math.min(budget.cpuMs, budget.timeoutMs)
          const fn = vm.callFunction(module, vm.undefined, name)
          if (!fn.isFunction) throw new TypeError("Missing pure function: " + fnName)
          const output = vm.callFunction(invoke, vm.undefined, fn, json)
          if (expired()) throw new Error("Sandbox execution timed out")
          if (!output.isString) throw new TypeError("Expected a synchronous JSON result")
          return JSON.parse(checkSize(output.toString(), budget.maxBytes)) as Json
        })
      } catch (cause) {
        const message = messageOf(cause)
        throw new Error(message === "interrupted" && expired() ? "Sandbox execution timed out" : message, { cause })
      } finally {
        vm.dispose()
      }
    }
  }

  async function runCodeMode(
    script: string,
    tools: HostTools,
    signal: AbortSignal | TurnSignal,
    policy: Policy & { launcher?: "worker" | "inline" } = {},
  ): Promise<RunResult> {
    const budget = limits(OFFSTAGE, policy)
    const names = Object.keys(tools)
    for (const name of names) {
      if (!name.split(".").every((s) => /^[A-Za-z_$][\w$]*$/.test(s)) || names.some((n) => n.startsWith(name + ".")))
        throw new TypeError(`Invalid host tool: ${name}`)
    }
    const calls: CallTrace[] = [],
      logs: string[] = []
    const controller = new AbortController()
    const abort = () => controller.abort()
    const unsubscribe =
      "onStop" in signal
        ? Effect.runCallback(signal.onStop.pipe(Effect.tap(() => Effect.sync(abort))))
        : (() => {
            signal.addEventListener("abort", abort)
            return () => signal.removeEventListener("abort", abort)
          })()
    if ("stopped" in signal ? signal.stopped() : signal.aborted) abort()
    let port: Port | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const pending = new Map<number, { trace: CallTrace; start: number }>()
    try {
      if (controller.signal.aborted) throw new Error("Sandbox cancelled")
      const source = javascript(script, budget.maxBytes)
      return await new Promise<RunResult>((resolve, reject) => {
        let finished = false
        const fail = (message: string) => {
          finished = true
          reject(new Error(message))
        }
        const accept = (event: GuestEvent) => {
          if (finished || controller.signal.aborted) return
          switch (event.kind) {
            case "error":
              return fail(event.message)
            case "log":
              logs.push(event.text)
              return
            case "done":
              finished = true
              resolve({ value: event.value, calls, console: logs })
              return
            case "call": {
              const { name, id, args } = event
              if (!Object.hasOwn(tools, name)) return fail(`Unavailable host tool: ${name}`)
              const trace: CallTrace = { name, status: "cancelled", ms: 0 }
              const start = performance.now()
              calls.push(trace)
              pending.set(id, { trace, start })
              void Promise.resolve()
                .then(() => {
                  controller.signal.throwIfAborted()
                  return tools[name](args, controller.signal)
                })
                .then((value) => {
                  if (finished || controller.signal.aborted) return
                  const checked = JSON.parse(encode(value, budget.maxBytes)) as Json
                  trace.status = "ok"
                  port?.reply({ id, ok: true, value: checked })
                })
                .catch((cause: unknown) => {
                  if (finished || controller.signal.aborted) return
                  trace.status = "error"
                  const message = messageOf(cause)
                  port?.reply({ id, ok: false, message: message.slice(0, Math.min(4096, budget.maxBytes)) })
                })
                .finally(() => {
                  if (pending.delete(id)) trace.ms = performance.now() - start
                })
            }
          }
        }
        controller.signal.addEventListener("abort", () => fail("Sandbox cancelled"), { once: true })
        timer = setTimeout(() => fail("Sandbox wall timeout"), budget.timeoutMs)
        port = launch(wasm, bytes, { source, names, budget }, accept, options.worker, policy.launcher === "inline")
      })
    } catch (cause) {
      throw new SandboxError({ message: messageOf(cause), calls, console: logs, cause })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe()
      controller.abort()
      port?.close()
      for (const { trace, start } of pending.values()) trace.ms = performance.now() - start
      pending.clear()
    }
  }

  return {
    preparePure,
    evalPure: (moduleCode: string, fnName: string, args: readonly Json[], policy?: Policy) =>
      preparePure(moduleCode)(fnName, args, policy),
    runCodeMode,
  }
}
