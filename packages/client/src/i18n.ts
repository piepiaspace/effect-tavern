// The interface's words (#67), in the locale in force. The dictionary is src/locales/zh-CN.ts (the source: every key
// and its Chinese), src/locales/en.ts the English under the same keys; TypeScript holds the two to one shape and
// `x18n check` (x18n.config.ts, in `verify`) reports a key used but not declared, declared but unused, or missing in
// a locale. `t("side.stories")` is a dotted path into the dictionary, checked at the type level; a message with
// `{name}` holes takes its values as the second argument. `t` reads the `locale` signal, so a word read in JSX, a
// memo or an effect's compute follows a switch; a module-level constant does not, so tables of words are functions,
// and neither does a string kept in state, so a state keeps `words(() => t(...))`. The pick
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
const tagToLocale = (tag: string): Locale => (/^zh/i.test(tag) ? "zh-CN" : "en")
/** First supported language in the user's ordered preference list (matches Go i18n.Match order). */
export const matchSystemLocale = (langs: readonly (string | undefined)[]): Locale => {
  for (const l of langs) {
    if (!l) continue
    if (/^zh/i.test(l)) return "zh-CN"
    if (/^en/i.test(l)) return "en"
  }
  return "en"
}
const system = (): Locale => {
  const hostTag = app?.locale.resolved()
  if (hostTag) return tagToLocale(hostTag)
  if (typeof document === "undefined") return "zh-CN" // no browser (Bun's tests): the source
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language]
  return matchSystemLocale(langs)
}
const resolveLocale = (pick: LocalePick): Locale => (pick === "system" ? system() : pick)

const app = host()
const first: LocalePick = stored() ?? "system"
let currentPick: LocalePick = first
const [localePick, setPick] = createSignal<LocalePick>(first)
const [locale, setLocale] = createSignal<Locale>(resolveLocale(first))
/** The locale in force. */
export { locale }
/** The player's pick: `system` until they choose a language. */
export { localePick }
const mark = (l: Locale) => {
  if (typeof document !== "undefined") document.documentElement.lang = l
}
const apply = (p: LocalePick, hostTag?: string) => {
  currentPick = p
  setPick(p)
  const next = p === "system" ? (hostTag ? tagToLocale(hostTag) : system()) : p
  mark(next)
  setLocale(next)
}
let chosen = false
/** The pick made: applied now and kept for the next load, by the app's host and in localStorage (for crash fallback). */
export const chooseLocale = (p: LocalePick) => {
  chosen = true
  keep(p === "system" ? undefined : p)
  apply(p)
  if (app) {
    void app.locale.set(p).catch(() =>
      app.locale.get().then(
        (prev) => {
          keep(prev === "system" ? undefined : prev)
          apply(prev)
        },
        () => {},
      ),
    )
  }
}
mark(resolveLocale(first))

if (typeof window !== "undefined") {
  window.addEventListener("languagechange", () => {
    if (currentPick === "system" && !app?.locale.resolved()) {
      const next = system()
      mark(next)
      setLocale(next)
    }
  })
  if (app) {
    app.locale.onResolved((tag) => {
      if (currentPick === "system") {
        const next = tagToLocale(tag)
        mark(next)
        setLocale(next)
      }
    })
    const old = stored()
    void app.locale.get().then(
      (p) => {
        if (chosen) return
        if (p === "system" && old) {
          void app.locale.set(old).catch(() => {})
          return
        }
        keep(p === "system" ? undefined : p)
        apply(p)
      },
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
type Params = Record<string, string | number>
/** The message under `key` in `l` (the source's when `l` lacks it), as what fills its `{holes}`. A counted hole `{n|node|nodes}` is the number and the form
 *  `Intl.PluralRules` picks for it: the first for "one", the second otherwise (English needs no more; Chinese writes a
 *  bare `{n}`). x18n.config.ts reads it as `{n}`. */
const phraseIn = (l: Locale, key: Key): ((params?: Params) => string) => {
  const s = leaf(DICTS[l], key) ?? leaf(zh, key) ?? key
  return (params) =>
    !params
      ? s
      : s.replace(/\{(\w+)(?:\|([^|{}]*)\|([^|{}]*))?\}/g, (hole, name: string, one?: string, other?: string) => {
          if (!(name in params)) return hole
          const v = params[name]
          if (one === undefined) return String(v)
          return `${v} ${new Intl.PluralRules(l).select(Number(v)) === "one" ? one : other}`
        })
}
/** The message under `key` in the locale in force, to fill later: the locale is read here and not by the filling, so
 *  text written by hand, frame by frame, takes its phrase in an effect's compute and fills it wherever it writes. */
export const phrase = (key: Key): ((params?: Params) => string) => phraseIn(locale(), key)
/** The word under `key`, its holes filled: for JSX, a memo, an effect's compute, or a moment (a toast, a question). */
export const t = (key: Key, params?: Params): string => phrase(key)(params)

/** Words a state keeps for as long as they stand (a refusal, a failed save): said where they are drawn, so they follow
 *  a switch. A translated string kept instead would stay in the language it was said in. */
export interface Words {
  readonly text: () => string
}
export const words = (text: () => string): Words => ({ text })
