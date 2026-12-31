import "./theme.ts"
import { render } from "@solidjs/web"
import { App } from "./App.tsx"
import { preloadPages } from "./page-chunks.ts"
import { drawAtOnce } from "./reveal.ts"
import { boot, hydrateDeferred } from "./pages.ts"
import { installPress } from "./press.ts"
import "./app.css"

document.addEventListener("visibilitychange", () => document.hidden && drawAtOnce())
installPress()

// Settle the initial snapshot and active tab before mounting so a reload paints once in its final state,
// then hydrate deferred secondary slices and warm lazy page chunks right after first paint.
await boot().catch(() => {})
render(() => <App />, document.getElementById("root")!)
requestAnimationFrame(() => {
  void hydrateDeferred()
  void preloadPages()
})
