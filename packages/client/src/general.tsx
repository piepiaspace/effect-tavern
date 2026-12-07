import { createSignal, For, onSettled } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { chooseLocale, locale, localePick, t, type LocalePick } from "./i18n.ts"
import { Jump } from "./icons.tsx"
import { SavedProxy } from "./providers.tsx"
import { defaultProxy } from "./store.ts"
import { putDefaultProxy } from "./wire.ts"

const REPO_URL = "https://github.com/piepiaspace/effect-tavern"
const ISSUES_URL = `${REPO_URL}/issues`
const RELEASES_URL = `${REPO_URL}/releases`
const docsUrl = () => (locale() === "zh-CN" ? "https://tavern.piepia.space/zh/" : "https://tavern.piepia.space/")

const [version, setVersion] = createSignal<string | null>(null)
let versionLoaded = false
const loadVersion = () => {
  if (versionLoaded) return
  versionLoaded = true
  void fetch("/api/host")
    .then((r) => (r.ok ? r.json() : null))
    .then(
      (data: { version?: unknown } | null) => {
        if (typeof data?.version === "string" && data.version) setVersion(data.version)
      },
      () => {},
    )
}

const formatVersion = (v: string | null) => {
  if (!v) return "—"
  return /^\d/.test(v) ? `v${v}` : v
}

const aboutLinks = () => [
  { label: t("general.repository"), href: REPO_URL },
  { label: t("general.docs"), href: docsUrl() },
  { label: t("general.feedback"), href: ISSUES_URL },
  { label: t("general.releases"), href: RELEASES_URL },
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
        <div class="flex flex-col gap-5 max-w-[42rem]">
          <div class="setting-card flex flex-col gap-4">
            <div class="flex flex-wrap items-center justify-between gap-3">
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
            <div class="pt-3 hairline-t">
              <SavedProxy global value={proxy()} save={(v) => putDefaultProxy(v ?? null)} />
            </div>
          </div>

          <div class="flex flex-col gap-2">
            <div class="block-title">
              <h3>{t("general.about")}</h3>
            </div>
            <div class="setting-card flex flex-col p-0 overflow-hidden">
              <div class="flex items-center justify-between gap-3 px-4 py-3">
                <span class="text-body font-medium text-ink">{t("general.version")}</span>
                <span class="text-footnote text-ink-3 font-mono">{formatVersion(version())}</span>
              </div>
              <For each={aboutLinks()}>
                {(item) => (
                  <a class="general-link" href={item.href} target="_blank" rel="noopener noreferrer">
                    <span>{item.label}</span>
                    <Jump aria-hidden="true" />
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
