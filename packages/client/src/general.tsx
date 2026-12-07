import { Dynamic, type JSX } from "@solidjs/web"
import { createSignal, For, onSettled } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { chooseLocale, locale, localePick, t, type LocalePick } from "./i18n.ts"
import { GitHub, History, Info, Issue, Jump, Read } from "./icons.tsx"
import { SavedProxy } from "./providers.tsx"
import { defaultProxy } from "./store.ts"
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
  onSettled(loadVersion)

  return (
    <section class="detail-card" aria-label={t("settings.general")}>
      <header class="detail-header">
        <h2>{t("settings.general")}</h2>
      </header>
      <div class="detail-scroll scroller">
        <div class="general-stack">
          <div class="general-card general-row">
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

          <div class="general-card">
            <SavedProxy global value={proxy()} save={(v) => putDefaultProxy(v ?? null)} />
          </div>

          <div class="flex flex-col gap-2.5 pt-2">
            <div class="block-title">
              <h3>{t("general.about")}</h3>
            </div>
            <div class="general-card general-row">
              <div class="flex items-center gap-2.5 min-w-0">
                <Info class="general-icon" aria-hidden="true" />
                <span class="text-body font-medium text-ink">{t("general.version")}</span>
              </div>
              <span class="px-2.5 py-0.5 rounded-pill bg-alpha-1 text-caption font-mono text-ink-2">
                {formatVersion(version())}
              </span>
            </div>
            <div class="general-links">
              <For each={ABOUT_LINKS}>
                {(item) => (
                  <a
                    class="general-link"
                    href={item.href()}
                    target="_blank"
                    rel="noopener noreferrer"
                    draggable="false"
                  >
                    <Dynamic component={item.icon} class="general-icon" aria-hidden="true" />
                    <span class="flex-1 min-w-0 truncate">{item.label()}</span>
                    <Jump class="general-jump" aria-hidden="true" />
                  </a>
                )}
              </For>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
