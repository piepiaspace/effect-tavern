import { EvalFlags } from "quickjs-wasi"
import { Deferred, Effect, Exit, Option } from "effect"
import type { TurnSignal } from "../pipeline/signal.ts"
import { compileScript } from "./source.ts"
import { prepareRealm, restoreRealm } from "./realm.ts"

import { withPort, type Port } from "./launcher.ts"
import {
  STRINGIFY_JSON_SOURCE,
  checkSize,
  encode,
  limits,
  messageOf,
  OFFSTAGE,
  refusalOf,
  PURE,
  SandboxError,
  type CallTrace,
  type GuestEvent,
  type HostTools,
  type Json,
  type Policy,
  type RunResult,
  type SandboxSnapshot,
} from "./policy.ts"

export { SandboxError } from "./policy.ts"
export type { CallTrace, HostTools, Policy, RunResult, SandboxSnapshot } from "./policy.ts"

export type RunCodeModeEffect = (
  script: string,
  tools: HostTools,
  signal: AbortSignal | TurnSignal,
  policy?: Policy & { launcher?: "worker" | "inline"; snapshot?: SandboxSnapshot },
) => Effect.Effect<RunResult, SandboxError>

function makePureCompiler(wasm: WebAssembly.Module) {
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
    const exported = new Set<string>()
    {
      const budget = limits(PURE, {})
      let deadline = performance.now() + Math.min(budget.timeoutMs, budget.cpuMs)
      const expired = () => performance.now() >= deadline
      const inspector = restoreRealm(image, budget, expired)
      try {
        inspector.withScope(() => {
          const inspect = inspector.evalCode(
            `(module) => {
            let read = () => { throw new TypeError("Pure module did not initialize synchronously"); };
            module.then(ns => { read = () => JSON.stringify(Object.keys(ns).filter(k => typeof ns[k] === "function")); }, error => { read = () => { throw error; }; });
            return () => read();
          }`,
            "pure-inspect.js",
          )
          deadline = performance.now() + Math.min(budget.timeoutMs, budget.cpuMs)
          const module = inspector.evalBytecode(bytecode)
          const read = inspector.callFunction(inspect, inspector.undefined, module)
          while (inspector.executePendingJobs(50) === 50) {
            if (expired()) throw new Error("Sandbox execution timed out")
          }
          const out = inspector.callFunction(read, inspector.undefined)
          if (expired()) throw new Error("Sandbox execution timed out")
          if (!out.isString) throw new TypeError("Expected a synchronous module export list")
          for (const name of JSON.parse(out.toString()) as string[]) exported.add(name)
        })
      } catch (cause) {
        const message = messageOf(cause)
        throw new Error(message === "interrupted" && expired() ? "Sandbox execution timed out" : message, { cause })
      } finally {
        inspector.dispose()
      }
    }
    const invoker = (fnName: string, args: readonly Json[], policy: Policy = {}): Json => {
      const budget = limits(PURE, policy)
      if (length > budget.maxBytes) throw new RangeError("Sandbox byte limit exceeded")
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) throw new TypeError("Invalid pure function name")
      const inputJson = encode(args, budget.maxBytes)
      let deadline = Number.POSITIVE_INFINITY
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
              const parsed = JSON.parse(input);
              const out = name === "act" ? fn(parsed[0], parsed[1], { random: Math.random }) : fn(...parsed);
              return (${STRINGIFY_JSON_SOURCE})(out);
            }; }, error => { invoke = () => { throw error; }; });
            return () => invoke();
          }`,
            "pure.js",
          )
          deadline = performance.now() + Math.min(budget.timeoutMs, budget.cpuMs)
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
    return Object.assign(invoker, { exports: exported })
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

  return { image, preparePure }
}

/** Synchronous full sandbox (Tier 2 pure + Tier 1 Code Mode) for Bun / Node / test hosts. */
export function prepareSandboxSync(
  input: Uint8Array<ArrayBuffer> | ArrayBuffer,
  options: { worker?: () => Worker } = {},
) {
  return makeSandbox(new WebAssembly.Module(input), options)
}

// Supply the shipped quickjs-wasi/quickjs.wasm bytes (Bun.file or a bundled web asset).
// This preparation also owns the stripped source cache; callers can drop it with their card.
export async function prepareSandbox(
  input: Uint8Array<ArrayBuffer> | ArrayBuffer,
  options: { worker?: () => Worker } = {},
) {
  const wasm = await WebAssembly.compile(input)
  return makeSandbox(wasm, options)
}

function makeSandbox(wasm: WebAssembly.Module, options: { worker?: () => Worker } = {}) {
  const { image, preparePure } = makePureCompiler(wasm)

  const awaitAbort = (signal: AbortSignal): Effect.Effect<void> =>
    Effect.callback<void>((resume) => {
      if (signal.aborted) return resume(Effect.void)
      const onAbort = () => resume(Effect.void)
      signal.addEventListener("abort", onAbort, { once: true })
      return Effect.sync(() => signal.removeEventListener("abort", onAbort))
    })

  function runCodeModeEffect(
    script: string,
    tools: HostTools,
    signal: AbortSignal | TurnSignal,
    policy: Policy & { launcher?: "worker" | "inline"; snapshot?: SandboxSnapshot } = {},
  ): Effect.Effect<RunResult, SandboxError> {
    return Effect.suspend(() => {
      const calls: CallTrace[] = []
      const logs: string[] = []
      const toSandboxError = (cause: unknown) =>
        cause instanceof SandboxError
          ? cause
          : new SandboxError({ message: messageOf(cause), calls, console: logs, cause })
      const sandboxError = (message: string) => new SandboxError({ message, calls, console: logs })

      return Effect.gen(function* () {
        const { budget, names, source } = yield* Effect.try({
          try: () => {
            const budget = limits(OFFSTAGE, policy)
            const names = Object.keys(tools)
            for (const name of names) {
              if (
                !name.split(".").every((s) => /^[A-Za-z_$][\w$]*$/.test(s)) ||
                names.some((n) => n.startsWith(name + "."))
              )
                throw new TypeError(`Invalid host tool: ${name}`)
            }
            if ("stopped" in signal ? signal.stopped() : signal.aborted) throw new Error("Sandbox cancelled")
            if (policy.launcher === "worker" && !options.worker) throw new Error("Sandbox worker factory required")
            return { budget, names, source: compileScript(script, budget.maxBytes, { stripDefaultExport: true }) }
          },
          catch: (cause) => cause,
        })
        const decisions = names.filter((name) => typeof tools[name] !== "function" && tools[name].quota === "decision")
        const controller = new AbortController()
        const pending = new Map<number, { trace: CallTrace; start: number }>()
        const done = yield* Deferred.make<RunResult, SandboxError>()
        let port: Port | undefined

        const fail = (message: string) => Deferred.doneUnsafe(done, Exit.fail(sandboxError(message)))
        const accept = (event: GuestEvent) => {
          if (controller.signal.aborted) return
          switch (event.kind) {
            case "error":
              return fail(event.message)
            case "log":
              logs.push(event.text)
              return
            case "done":
              Deferred.doneUnsafe(done, Exit.succeed({ value: event.value, calls, console: logs }))
              return
            case "call": {
              const { name, id, args } = event
              if (!Object.hasOwn(tools, name)) return fail(`Unavailable host tool: ${name}`)
              const trace: CallTrace = { name, status: "cancelled", ms: 0 }
              const start = performance.now()
              calls.push(trace)
              pending.set(id, { trace, start })
              const runTool = () => {
                controller.signal.throwIfAborted()
                const tool = tools[name]
                const input: (Json | undefined)[] = args.slice()
                for (const i of event.absent ?? []) input[i] = undefined
                return (typeof tool === "function" ? tool : tool.run)(input, controller.signal)
              }
              let invocation: Promise<unknown>
              try {
                invocation = Promise.resolve(runTool())
              } catch (cause) {
                invocation = Promise.reject(cause)
              }
              void invocation
                .then((value) => {
                  if (controller.signal.aborted) return
                  const checked = value === undefined ? undefined : (JSON.parse(encode(value, budget.maxBytes)) as Json)
                  trace.status = "ok"
                  port?.reply(checked === undefined ? { id, ok: true } : { id, ok: true, value: checked })
                })
                .catch((cause: unknown) => {
                  if (controller.signal.aborted) return
                  trace.status = "error"
                  const message = messageOf(cause)
                  port?.reply({
                    id,
                    ok: false,
                    message: message.slice(0, Math.min(4096, budget.maxBytes)),
                    ...refusalOf(cause, budget.maxBytes),
                  })
                })
                .finally(() => {
                  if (pending.delete(id)) trace.ms = performance.now() - start
                })
            }
          }
        }

        const finalize = () => {
          controller.abort()
          for (const { trace, start } of pending.values()) trace.ms = performance.now() - start
          pending.clear()
        }

        const execution = withPort(
          image,
          { source, names, decisions, budget, ...(policy.snapshot && { snapshot: policy.snapshot }) },
          accept,
          policy.launcher === "inline" ? undefined : options.worker,
          (opened) => {
            port = opened
            return Deferred.await(done).pipe(Effect.ensuring(Effect.sync(finalize)))
          },
        )
        const cancelled = ("onStop" in signal ? signal.onStop : awaitAbort(signal)).pipe(
          Effect.andThen(Effect.fail(sandboxError("Sandbox cancelled"))),
        )
        const timed = Effect.raceFirst(execution, cancelled).pipe(
          Effect.timeoutOption(budget.timeoutMs),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(sandboxError("Sandbox wall timeout")),
              onSome: Effect.succeed,
            }),
          ),
        )
        return yield* timed.pipe(Effect.ensuring(Effect.sync(finalize)))
      }).pipe(Effect.catch((cause) => Effect.fail(toSandboxError(cause))))
    })
  }

  function runCodeMode(
    script: string,
    tools: HostTools,
    signal: AbortSignal | TurnSignal,
    policy: Policy & { launcher?: "worker" | "inline"; snapshot?: SandboxSnapshot } = {},
  ): Promise<RunResult> {
    return Effect.runPromise(runCodeModeEffect(script, tools, signal, policy))
  }

  return {
    preparePure,
    evalPure: (moduleCode: string, fnName: string, args: readonly Json[], policy?: Policy) =>
      preparePure(moduleCode)(fnName, args, policy),
    runCodeMode,
    runCodeModeEffect,
  }
}
