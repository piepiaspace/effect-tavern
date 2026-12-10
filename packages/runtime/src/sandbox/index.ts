import { EvalFlags } from "quickjs-wasi"
import { Effect } from "effect"
import type { TurnSignal } from "../pipeline/signal.ts"
import { compileScript } from "./source.ts"
import { prepareRealm, restoreRealm } from "./realm.ts"

import { launch, type Port } from "./launcher.ts"
import {
  stringifyJson,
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
  const wasm = await WebAssembly.compile(input)
  const image = prepareRealm(wasm, limits(PURE, {}))

  function compilePure(source: string) {
    const compiled = compileScript(source, PURE.maxBytes)
    const compiler = restoreRealm(image, limits(PURE, {}), () => false)
    let bytecode: Uint8Array
    try {
      bytecode = compiler.compile(compiled, "card.js", EvalFlags.TYPE_MODULE)
    } finally {
      compiler.dispose()
    }
    const length = new TextEncoder().encode(source).byteLength
    return (fnName: string, args: readonly Json[], policy: Policy = {}): Json => {
      const budget = limits(PURE, policy)
      if (length > budget.maxBytes) throw new RangeError("Sandbox byte limit exceeded")
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) throw new TypeError("Invalid pure function name")
      const inputJson = encode(args, budget.maxBytes)
      const wallDeadline = performance.now() + budget.timeoutMs
      let deadline = wallDeadline
      const expired = () => performance.now() >= deadline
      const vm = restoreRealm(image, budget, expired)
      try {
        return vm.withScope(() => {
          const select = vm.evalCode(
            `(module, name, input) => {
            let invoke = () => { throw new TypeError("Pure module did not initialize synchronously"); };
            module.then(ns => { invoke = () => {
              if (!Object.hasOwn(ns, name) || typeof ns[name] !== "function") throw new TypeError("Missing pure function: " + name);
              const fn = ns[name];
              return (${stringifyJson.toString()})(fn(...JSON.parse(input)));
            }; }, error => { invoke = () => { throw error; }; });
            return () => invoke();
          }`,
            "pure.js",
          )
          deadline = Math.min(wallDeadline, performance.now() + budget.cpuMs)
          const module = vm.evalBytecode(bytecode)
          const invoke = vm.callFunction(select, vm.undefined, module, vm.newString(fnName), vm.newString(inputJson))
          while (vm.executePendingJobs(50) === 50) {
            if (expired()) throw new Error("Sandbox execution timed out")
          }
          const output = vm.callFunction(invoke, vm.undefined)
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

  // Loaded cards retain their prepared function. Bound the convenience evalPure cache too.
  const prepared = new Map<string, ReturnType<typeof compilePure>>()
  function preparePure(source: string) {
    const fn = prepared.get(source) ?? compilePure(source)
    prepared.delete(source)
    prepared.set(source, fn)
    if (prepared.size > 4) prepared.delete(prepared.keys().next().value!)
    return fn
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
      const source = compileScript(script, budget.maxBytes)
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
                  const tool = tools[name]
                  const input: (Json | undefined)[] = args.slice()
                  for (const i of event.absent ?? []) input[i] = undefined
                  return (typeof tool === "function" ? tool : tool.run)(input, controller.signal)
                })
                .then((value) => {
                  if (finished || controller.signal.aborted) return
                  const checked = value === undefined ? undefined : (JSON.parse(encode(value, budget.maxBytes)) as Json)
                  trace.status = "ok"
                  port?.reply(checked === undefined ? { id, ok: true } : { id, ok: true, value: checked })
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
        const decisions = names.filter((name) => typeof tools[name] !== "function" && tools[name].quota === "decision")
        if (policy.launcher === "worker" && !options.worker) return fail("Sandbox worker factory required")
        port = launch(
          image,
          { source, names, decisions, budget },
          accept,
          policy.launcher === "inline" ? undefined : options.worker,
        )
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
