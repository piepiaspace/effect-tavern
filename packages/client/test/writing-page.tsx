import { createAgent } from "@ui-sdk/solid/agent"
import { verifyWritingControls } from "./writing-controls.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import "../src/app.css"

const agent = createAgent()
runBrowserFixture(() => verifyWritingControls(agent, document.getElementById("root")!), {
  snapshot: () => agent.snapshot(),
})
