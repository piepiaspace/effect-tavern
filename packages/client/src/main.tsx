import "./theme.ts"
import { render } from "@solidjs/web"
import { App } from "./App.tsx"
import { RootBoundary } from "./error-boundary.tsx"
import { preloadPages } from "./page-chunks.ts"
import { drawAtOnce } from "./reveal.ts"
import { boot } from "./pages.ts"
import { installPress } from "./press.ts"
import "./app.css"

document.addEventListener("visibilitychange", () => document.hidden && drawAtOnce())
installPress()

// Settle the initial snapshot and active tab before mounting so a reload paints once in its final state,
// then warm the lazy page chunks right after first paint so in-app navigation stays instant.
await boot().catch(() => {})
render(
  () => (
    <RootBoundary>
      <App />
    </RootBoundary>
  ),
  document.getElementById("root")!,
)
requestAnimationFrame(() => void preloadPages())
