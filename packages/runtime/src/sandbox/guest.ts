import { EvalFlags, type JSValueHandle, type QuickJS } from "quickjs-wasi"
import { bootstrap } from "./prelude.ts"
import { restoreRealm, type Realm } from "./realm.ts"
import { checkSize, messageOf, type GuestEvent, type Reply, type Start } from "./policy.ts"

// VM execution is synchronous between host replies. Charge those intervals only;
// an outstanding host request consumes wall time but no guest CPU allowance.
export function startGuest(image: Realm, request: Start, post: (event: GuestEvent) => void, stopped: () => boolean) {
  const { budget } = request
  const wallDeadline = performance.now() + budget.timeoutMs
  let remaining = budget.cpuMs,
    deadline = Infinity
  let vm: QuickJS | undefined
  let receive: JSValueHandle | undefined
  const early = new Map<number, Reply>()
  let nextReply = 1
  let finished = false
  let pending = 0,
    calls = 0,
    decisions = 0,
    logBytes = 0,
    logs = 0
  const interrupted = () => finished || stopped() || performance.now() >= Math.min(deadline, wallDeadline)
  const finish = (event: GuestEvent) => {
    if (finished) return
    finished = true
    post(event)
  }
  const bridge = (wire: JSValueHandle) => {
    if (finished || stopped()) return
    if (interrupted()) return finish({ kind: "error", message: "Sandbox execution timed out" })
    if (!wire.isString) throw new TypeError("Invalid sandbox bridge message")
    try {
      const event = JSON.parse(checkSize(wire.toString(), budget.maxBytes + 1024)) as GuestEvent
      if (event.kind === "call") {
        if (++calls > budget.maxCalls || (request.decisions.includes(event.name) && ++decisions > budget.maxDecisions))
          throw new RangeError("Host call budget exhausted")
        checkSize(JSON.stringify(event.args), budget.maxBytes)
        pending++
        post(event)
      } else if (event.kind === "log") {
        logBytes += new TextEncoder().encode(event.text).length
        if (++logs > budget.maxLogs || logBytes > budget.maxBytes) throw new RangeError("Console output limit exceeded")
        post(event)
      } else {
        if (event.kind === "done" && event.value !== undefined) checkSize(JSON.stringify(event.value), budget.maxBytes)
        finish(event)
      }
    } catch (cause) {
      finish({ kind: "error", message: messageOf(cause) })
    }
  }
  const drive = (step: () => void) => {
    if (finished || stopped()) return
    const start = performance.now()
    deadline = start + remaining
    try {
      step()
      while (!finished && !stopped()) {
        if (interrupted()) throw new Error("Sandbox execution timed out")
        if (vm!.executePendingJobs(50) < 50) {
          if (!finished && !pending) throw new Error("The promise cannot settle: no host call is pending")
          break
        }
      }
    } catch (cause) {
      const message = messageOf(cause)
      finish({
        kind: "error",
        message: message === "interrupted" && interrupted() ? "Sandbox execution timed out" : message,
      })
    } finally {
      remaining -= performance.now() - start
      deadline = Infinity
    }
  }
  try {
    vm = restoreRealm(image, budget, interrupted)
    vm.withScope((scope) => {
      const raw = vm!.newFunction("bridge", (wire) => {
        bridge(wire)
        return vm!.undefined
      })
      const controller = vm!.callFunction(
        vm!.evalCode(bootstrap, "bridge.js"),
        vm!.undefined,
        raw,
        vm!.newString(JSON.stringify(request.names)),
        vm!.newString(request.snapshot ? JSON.stringify(request.snapshot) : "null"),
      )
      receive = scope.escape(controller.getProp("reply"))
      drive(() => {
        let bytecode: Uint8Array | undefined
        try {
          bytecode = vm!.compile(request.source, "codemode.js", EvalFlags.ASYNC | EvalFlags.STRICT)
        } catch {
          // Scripts with top-level `return` fail EvalFlags.ASYNC compilation; wrap as an async function body.
        }
        if (bytecode) {
          const promise = vm!.evalBytecode(bytecode)
          vm!.callFunction(controller.getProp("runAsync"), vm!.undefined, promise)
        } else {
          const thunk = vm!.evalCode("(async () => {" + request.source + "\n})", "codemode.js", EvalFlags.STRICT)
          vm!.callFunction(controller.getProp("run"), vm!.undefined, thunk)
        }
      })
    })
  } catch (cause) {
    finish({ kind: "error", message: messageOf(cause) })
  }
  return {
    reply(r: Reply) {
      early.set(r.id, r)
      while (!finished && !stopped() && early.has(nextReply)) {
        const ready = early.get(nextReply)!
        early.delete(nextReply++)
        drive(() =>
          vm!.withScope(() => {
            pending--
            vm!.callFunction(receive!, vm!.undefined, vm!.newString(JSON.stringify(ready)))
          }),
        )
      }
    },
    close() {
      finished = true
      receive?.dispose()
      vm?.dispose()
    },
  }
}
