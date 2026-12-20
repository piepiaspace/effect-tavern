// Web servers advertise MCP on /host. In the app only the desktop listener can admit a caller.
// Keep its token in the settings panel, never in shared state.
import { createSignal } from "solid-js"
import { host, type LoopbackState } from "./host.ts"
import { req } from "./route.ts"

const [serverVersion, setServerVersion] = createSignal<string>()
const [outsideEnabled, setAvailable] = createSignal(false)
export { serverVersion, outsideEnabled }
export const listenerChanged = (state: LoopbackState) =>
  setAvailable(state.available && state.enabled && state.listening)

export const loadHost = () => {
  const native = host()
  if (native) void native.loopback?.state().then(listenerChanged, () => {})
  void req("GET /host").then(
    (facts) => {
      setServerVersion(facts.version)
      if (!native) setAvailable(facts.mcp === true)
    },
    () => {},
  )
}
