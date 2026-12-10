import type { JSValueHandle, QuickJS } from "quickjs-wasi"
import { bootstrap } from "./prelude.ts"
import { realm } from "./realm.ts"
import { checkSize, messageOf, type GuestEvent, type Reply, type Start } from "./policy.ts"

// VM execution is synchronous between host replies. Charge those intervals only;
// an outstanding host request consumes wall time but no guest CPU allowance.
export function startGuest(
  wasm: WebAssembly.Module,
  request: Start,
  post: (event: GuestEvent) => void,
  stopped: () => boolean,
) {
  const { budget } = request
  const wallDeadline = performance.now() + budget.timeoutMs
  let remaining = budget.cpuMs,
    deadline = Infinity
  let vm: QuickJS | undefined
  let receive: JSValueHandle | undefined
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
        if (++calls > budget.maxCalls || (event.name === "decide" && ++decisions > budget.maxDecisions))
          throw new RangeError("Host call budget exhausted")
        checkSize(JSON.stringify(event.args), budget.maxBytes)
        pending++
        post(event)
      } else if (event.kind === "log") {
        logBytes += new TextEncoder().encode(event.text).length
        if (++logs > 256 || logBytes > budget.maxBytes) throw new RangeError("Console output limit exceeded")
        post(event)
      } else {
        if (event.kind === "done") checkSize(JSON.stringify(event.value), budget.maxBytes)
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
      finish({ kind: "error", message: interrupted() ? "Sandbox execution timed out" : messageOf(cause) })
    } finally {
      remaining -= performance.now() - start
      deadline = Infinity
    }
  }
  drive(() => {
    vm = realm(wasm, budget, interrupted)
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
      )
      receive = scope.escape(controller.getProp("reply"))
      const thunk = vm!.evalCode("(async () => {" + request.source + "\n})", "codemode.js")
      vm!.callFunction(controller.getProp("run"), vm!.undefined, thunk)
    })
  })
  return {
    reply(r: Reply) {
      drive(() =>
        vm!.withScope(() => {
          pending--
          vm!.callFunction(receive!, vm!.undefined, vm!.newString(JSON.stringify(r)))
        }),
      )
    },
    close() {
      finished = true
      receive?.dispose()
      vm?.dispose()
    },
  }
}
