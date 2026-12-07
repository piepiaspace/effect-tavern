// The interface's words (#67), in the locale in force. The dictionary is src/locales/zh-CN.ts (the source: every key
// and its Chinese), src/locales/en.ts the English under the same keys; TypeScript holds the two to one shape and
// `x18n check` (x18n.config.ts, in `verify`) reports a key used but not declared, declared but unused, or missing in
// a locale. `t("side.stories")` is a dotted path into the dictionary, checked at the type level; a message with
// `{name}` holes takes its values as the second argument. `t` reads the `locale` signal, so a word read in JSX, a
// memo or an effect follows a switch; a module-level constant does not, so tables of words are functions. The pick
// is the device's, like the theme (theme.ts): `system`, `zh-CN` or `en`, kept by the app's host (mygo.App.SetLocale)
// or in localStorage; without one, the browser's language (any Chinese is zh-CN, else en); under Bun (tests) zh-CN.
import { createSignal } from "solid-js"
import { host, type LocalePick } from "./host.ts"
import en from "./locales/en.ts"
import zh from "./locales/zh-CN.ts"

/** The dictionary's shape with string leaves: what every locale file holds. */
type Shape<T> = { [K in keyof T]: T[K] extends string ? string : Shape<T[K]> }
export type Dict = Shape<typeof zh>
export type Locale = "zh-CN" | "en"
export type { LocalePick }
const DICTS: Record<Locale, Dict> = { "zh-CN": zh, en }

/** Every dotted path to a leaf string of the dictionary. */
type Paths<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Paths<T[K], `${P}${K}.`>
}[keyof T & string]
export type Key = Paths<Dict>

const KEY = "locale"
const stored = (): Locale | undefined => {
  try {
    const v = localStorage.getItem(KEY)
    return v === "zh-CN" || v === "en" ? v : undefined
  } catch {
    return undefined
  }
}
const keep = (l: Locale | undefined) => {
  try {
    if (l) localStorage.setItem(KEY, l)
    else localStorage.removeItem(KEY)
  } catch {
    // a browser without storage keeps the pick for the page's life
  }
}
const system = (): Locale => {
  if (typeof document === "undefined") return "zh-CN" // no browser (Bun's tests): the source
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language]
  return langs.some((l) => /^zh/i.test(l ?? "")) ? "zh-CN" : "en"
}
const resolveLocale = (pick: LocalePick): Locale => (pick === "system" ? system() : pick)

const app = host()
const first: LocalePick = stored() ?? "system"
const [localePick, setPick] = createSignal<LocalePick>(first)
const [locale, setLocale] = createSignal<Locale>(resolveLocale(first))
/** The locale in force. */
export { locale }
/** The player's pick: `system` until they choose a language. */
export { localePick }
const mark = (l: Locale) => {
  if (typeof document !== "undefined") document.documentElement.lang = l
}
const apply = (p: LocalePick) => {
  setPick(p)
  const next = resolveLocale(p)
  mark(next)
  setLocale(next)
}
let chosen = false
/** The pick made: applied now and kept for the next load, by the app's host or by this page. */
export const chooseLocale = (p: LocalePick) => {
  chosen = true
  apply(p)
  if (app) {
    void app.locale.set(p).catch(() => app.locale.get().then(apply, () => {}))
    return
  }
  keep(p === "system" ? undefined : p)
}
mark(resolveLocale(first))

if (typeof window !== "undefined") {
  window.addEventListener("languagechange", () => {
    if (localePick() === "system") {
      const next = system()
      mark(next)
      setLocale(next)
    }
  })
  if (app) {
    const old = stored()
    if (old)
      void app.locale.set(old).then(
        () => keep(undefined),
        () => {},
      )
    else
      void app.locale.get().then(
        (p) => chosen || apply(p),
        () => {},
      )
  }
}

const leaf = (dict: Dict, key: string): string | undefined => {
  let v: unknown = dict
  for (const part of key.split(".")) {
    if (typeof v !== "object" || v === null) return undefined
    v = (v as Record<string, unknown>)[part]
  }
  return typeof v === "string" ? v : undefined
}
/** The word under `key` in the locale in force (the source's when the locale lacks it), its `{holes}` filled. A
 *  counted hole `{n|node|nodes}` is the number and the form `Intl.PluralRules` picks for it: the first for "one",
 *  the second otherwise (English needs no more; Chinese writes a bare `{n}`). x18n.config.ts reads it as `{n}`. */
export const t = (key: Key, params?: Record<string, string | number>): string => {
  const l = locale()
  const s = leaf(DICTS[l], key) ?? leaf(zh, key) ?? key
  if (!params) return s
  return s.replace(/\{(\w+)(?:\|([^|{}]*)\|([^|{}]*))?\}/g, (hole, name: string, one?: string, other?: string) => {
    if (!(name in params)) return hole
    const v = params[name]
    if (one === undefined) return String(v)
    return `${v} ${new Intl.PluralRules(l).select(Number(v)) === "one" ? one : other}`
  })
}
