// The Solid diagnostics gate of the browser fixtures. test/build-browser.ts puts this module ahead of every fixture, and
// test/ui.ts asks for what it held once the fixture reports: a fixture neither installs it, reads it nor turns it off.
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { defects } from "./clocked.ts"

const bridge = installDiagnosticsBridge()
bridge.begin()
const uncaught: string[] = []
const warn = console.warn.bind(console)
console.warn = (...args: unknown[]) => {
  if (typeof args[0] === "string" && args[0].startsWith("[ui-sdk]")) uncaught.push(args[0])
  warn(...args)
}
addEventListener("error", (e: ErrorEvent) => {
  if (e.error) uncaught.push(`uncaught: ${(e.error as Error).stack ?? e.message}`)
})
addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
  uncaught.push(`unhandled rejection: ${(e.reason as Error | undefined)?.stack ?? String(e.reason)}`)
})
/** What a person would find in the console: every defect Solid named and every error nobody caught. */
const found = (): string[] => [
  ...(bridge.active() ? defects(bridge.end().diagnostics).map((d) => d.message) : []),
  ...uncaught.splice(0),
]
Object.assign(globalThis, { found })
// a fixture that reloads its page hands over what the document it leaves had raised
addEventListener("pagehide", () => {
  const left = found()
  if (left.length > 0) navigator.sendBeacon("/__diagnostics", JSON.stringify(left))
})
