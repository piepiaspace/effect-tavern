import { Dynamic, type JSX } from "@solidjs/web"
import { createSignal, For, onSettled, Show } from "solid-js"
import { BrandLockup } from "./brand-lockup.tsx"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { copyText, host } from "./host.ts"
import { chooseLocale, locale, localePick, t, type LocalePick } from "./i18n.ts"
import { Check, Copy, GitHub, History, Issue, Jump, Read } from "./icons.tsx"
import { SavedProxy } from "./providers.tsx"
import { defaultProxy } from "./store.ts"
import { choose as chooseTheme, pick as themePick, type Appearance } from "./theme.ts"
import { putDefaultProxy } from "./wire.ts"

const REPO_URL = "https://github.com/piepiaspace/effect-tavern"
const ISSUES_URL = `${REPO_URL}/issues`
const RELEASES_URL = `${REPO_URL}/releases`
const docsUrl = () => (locale() === "zh-CN" ? "https://tavern.piepia.space/zh/" : "https://tavern.piepia.space/")

const [version, setVersion] = createSignal<string | null>(null)
let versionLoaded = false
let versionLoading = false
const loadVersion = () => {
  if (versionLoaded || versionLoading) return
  versionLoading = true
  void fetch("/api/host")
    .then((r) => (r.ok ? r.json() : null))
    .then(
      (data: { version?: unknown } | null) => {
        if (typeof data?.version === "string" && data.version) {
          versionLoaded = true
          setVersion(data.version)
        }
      },
      () => {},
    )
    .finally(() => {
      versionLoading = false
    })
}

const formatVersion = (v: string | null) => {
  if (!v) return "—"
  return /^\d/.test(v) ? `v${v}` : v
}

type IconComponent = (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
const ABOUT_LINKS: readonly { id: string; label: () => string; href: () => string; icon: IconComponent }[] = [
  { id: "repository", label: () => t("general.repository"), href: () => REPO_URL, icon: GitHub },
  { id: "docs", label: () => t("general.docs"), href: docsUrl, icon: Read },
  { id: "feedback", label: () => t("general.feedback"), href: () => ISSUES_URL, icon: Issue },
  { id: "releases", label: () => t("general.releases"), href: () => RELEASES_URL, icon: History },
]

export const General = () => {
  const proxy = read(defaultProxy)
  const [copied, setCopied] = createSignal(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onSettled(() => {
    loadVersion()
    return () => {
      if (copyTimer) clearTimeout(copyTimer)
    }
  })

  const copyVersion = () => {
    const v = formatVersion(version())
    const env = host() ? "App" : "Web"
    void copyText(t("general.versionSummary", { version: v, host: env })).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (copyTimer) clearTimeout(copyTimer)
      copyTimer = setTimeout(() => setCopied(false), 1600)
    })
  }

  return (
    <section class="detail-card" aria-label={t("settings.general")}>
      <header class="detail-header">
        <h2>{t("settings.general")}</h2>
      </header>
      <div class="detail-scroll scroller general-scroll">
        <div class="general-stage">
          <div class="general-prefs">
            <div class="general-group">
              <div class="general-pref-row">
                <div class="general-pref-line">
                  <span class="text-body font-medium text-ink">{t("general.language")}</span>
                  <Segment<LocalePick>
                    label={t("general.language")}
                    value={localePick()}
                    options={[
                      { value: "system", label: t("general.languageSystem") },
                      { value: "zh-CN", label: t("general.languageZh") },
                      { value: "en", label: t("general.languageEn") },
                    ]}
                    onPick={chooseLocale}
                  />
                </div>
              </div>
              <div class="general-pref-row">
                <div class="general-pref-line">
                  <span class="text-body font-medium text-ink">{t("general.appearance")}</span>
                  <Segment<Appearance>
                    label={t("general.appearance")}
                    value={themePick()}
                    options={[
                      { value: "system", label: t("general.themeSystem") },
                      { value: "light", label: t("general.themeLight") },
                      { value: "dark", label: t("general.themeDark") },
                    ]}
                    onPick={chooseTheme}
                  />
                </div>
              </div>
              <div class="general-pref-row">
                <SavedProxy global inline value={proxy()} save={(v) => putDefaultProxy(v ?? null)} />
              </div>
            </div>
          </div>

          <div class="general-plinth">
            <div class="general-plinth-grid" aria-hidden="true" />
            <div class="general-plinth-body">
              <div class="general-lockup">
                <BrandLockup />
              </div>
              <button
                type="button"
                class="general-version-pill"
                aria-label={t("general.copyVersion")}
                title={t("general.copyVersion")}
                onClick={copyVersion}
              >
                <span class="font-mono">{formatVersion(version())}</span>
                <Show when={copied()} fallback={<Copy class="general-version-icon" aria-hidden="true" />}>
                  <Check class="general-version-icon ok" aria-hidden="true" />
                  <span class="general-version-copied">{t("general.versionCopied")}</span>
                </Show>
              </button>
            </div>
          </div>

          <div class="general-links">
            <For each={ABOUT_LINKS}>
              {(item) => (
                <a class="general-link" href={item.href()} target="_blank" rel="noopener noreferrer" draggable="false">
                  <Dynamic component={item.icon} class="general-icon" aria-hidden="true" />
                  <span class="flex-1 min-w-0 truncate">{item.label()}</span>
                  <Jump class="general-jump" aria-hidden="true" />
                </a>
              )}
            </For>
          </div>
        </div>
      </div>
    </section>
  )
}
