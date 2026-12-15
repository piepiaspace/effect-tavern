const TOKEN_NAMES = [
  "--surface-0",
  "--surface-1",
  "--surface-2",
  "--surface-3",
  "--ink",
  "--ink-2",
  "--ink-3",
  "--alpha-1",
  "--alpha-2",
  "--alpha-3",
  "--alpha-4",
  "--line",
  "--line-strong",
  "--fill",
  "--fill-hover",
  "--primary",
  "--primary-ink",
  "--brand",
  "--ok",
  "--ok-soft",
  "--warn",
  "--warn-soft",
  "--danger",
  "--danger-soft",
  "--info",
  "--info-soft",
  "--violet",
  "--violet-soft",
  "--radius-sm",
  "--radius",
  "--radius-card",
  "--radius-pill",
  "--font-sans",
  "--font-prose",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-body",
  "--text-lg",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-5",
  "--space-6",
  "--dur-1",
  "--dur-2",
  "--dur-3",
  "--dur-4",
  "--ease",
] as const

export const currentThemeScheme = (): "light" | "dark" => {
  if (typeof document === "undefined") return "light"
  const explicit = document.documentElement.dataset.theme
  if (explicit === "dark" || explicit === "light") return explicit
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

/** Snapshots the live `:root` design tokens from the host document for injection into `@layer tavern.tokens`. */
export const extractHostTokensCss = (): string => {
  const scheme = currentThemeScheme()
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return `:root { color-scheme: ${scheme}; }`
  }
  const style = getComputedStyle(document.documentElement)
  const decls: string[] = [`color-scheme: ${scheme};`]
  for (const name of TOKEN_NAMES) {
    const val = style.getPropertyValue(name).trim()
    if (val) decls.push(`${name}: ${val};`)
  }
  return `:root {\n  ${decls.join("\n  ")}\n}`
}

/** Watches host theme changes (`data-theme` attribute & OS color scheme) and fires `onChange`. */
export const observeHostTheme = (onChange: (scheme: "light" | "dark", tokensCss: string) => void): (() => void) => {
  if (typeof document === "undefined") return () => {}
  let lastScheme = currentThemeScheme()
  let lastCss = extractHostTokensCss()
  const check = () => {
    const scheme = currentThemeScheme()
    const css = extractHostTokensCss()
    if (scheme !== lastScheme || css !== lastCss) {
      lastScheme = scheme
      lastCss = css
      onChange(scheme, css)
    }
  }
  const mo = typeof MutationObserver === "function" ? new MutationObserver(check) : null
  mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] })
  const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null
  mq?.addEventListener?.("change", check)
  return () => {
    mo?.disconnect()
    mq?.removeEventListener?.("change", check)
  }
}
