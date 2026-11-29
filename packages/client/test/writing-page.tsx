import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { createAgent } from "@ui-sdk/solid/agent"
import { verifyWritingControls } from "./writing-controls.tsx"
import { defects } from "./settle.ts"
import "../src/app.css"

const bridge = installDiagnosticsBridge()
bridge.begin()
const agent = createAgent()
const failures: string[] = []
async function run() {
  try {
    await verifyWritingControls(agent, document.getElementById("root")!)
  } catch (e) {
    failures.push(String(e))
  }
  for (const d of defects(bridge.end().diagnostics)) failures.push(d.code + " " + d.message)
  await fetch("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: agent.snapshot() }) })
}
void run()
