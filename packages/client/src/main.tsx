import "./theme.ts"
import { render } from "@solidjs/web"
import { App, preloadPages } from "./App.tsx"
import { flushHiddenProse } from "./store.ts"
import { boot } from "./pages.ts"
import { installPress } from "./press.ts"
import "./app.css"

document.addEventListener("visibilitychange", flushHiddenProse)
installPress()

if (import.meta.env.DEV && "serviceWorker" in navigator) {
  await navigator.serviceWorker
    .register("/__dev-media-sw.js", { scope: "/" })
    .then(async () => {
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) => {
          const done = () => {
            navigator.serviceWorker.removeEventListener("controllerchange", done)
            resolve()
          }
          navigator.serviceWorker.addEventListener("controllerchange", done)
          setTimeout(done, 800)
        })
      }
    })
    .catch(() => {})
}

// Settle the initial snapshot and active tab before mounting so a reload paints once in its final state,
// then warm the lazy page chunks right after first paint so in-app navigation stays instant.
await boot().catch(() => {})
render(() => <App />, document.getElementById("root")!)
requestAnimationFrame(() => void preloadPages())
