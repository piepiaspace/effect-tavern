// The workshop's list: every card on the shelf, each opening as a manuscript (workshop.tsx).
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { askRemoveCard, openImportCard } from "./cards.tsx"
import { Back, Export, Import, Trash } from "./icons.tsx"
import { t } from "./i18n.ts"
import { cards } from "./library.ts"
import { close, editCard, newCard } from "./pages.ts"
import { Tip } from "./tooltip.tsx"
import { cardFile, onDownload } from "./wire.ts"

const NewCard = (props: { primary?: boolean }) => (
  <button
    type="button"
    class={["btn", { primary: props.primary === true }]}
    onClick={() => void newCard(t("workshop.untitled"))}
  >
    {t("workshop.new")}
  </button>
)

export const Workshop = () => {
  const shelf = read(cards)
  return (
    <div class="status-page workshop-page">
      <header class="justify-start gap-2">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1 class="flex-none whitespace-nowrap">{t("side.workshop")}</h1>
        <span class="workshop-end flex items-center ml-auto gap-2 min-w-0">
          <Show when={shelf().length}>
            <button type="button" class="btn" onClick={() => openImportCard()}>
              <Import aria-hidden="true" />
              <span>{t("cards.importFile")}</span>
            </button>
            <NewCard />
          </Show>
        </span>
      </header>
      <div class="workshop-body flex-1 min-h-0 overflow-y-auto overscroll-contain">
        <Show
          when={shelf().length}
          fallback={
            <div class="workshop-none flex flex-col items-center justify-center min-h-[60%] gap-3 text-ink-3">
              <p class="m-0">{t("workshop.none")}</p>
              <div class="flex flex-wrap justify-center gap-2">
                <NewCard primary />
                <button type="button" class="btn" onClick={() => openImportCard()}>
                  <Import aria-hidden="true" />
                  <span>{t("cards.importFile")}</span>
                </button>
              </div>
            </div>
          }
        >
          <ul class="flex flex-col list-none mx-auto my-0 p-0 gap-2">
            <For each={shelf()} keyed={(c) => c.id}>
              {(c) => (
                <li class="tile workshop-item flex items-center p-0 pr-2">
                  <button type="button" class="workshop-card" onClick={() => void editCard(c().id)}>
                    <span class="title font-semibold wrap-anywhere">{c().title}</span>
                    <Show when={c().summary}>{(s) => <span class="summary">{s()}</span>}</Show>
                  </button>
                  <span class="workshop-item-actions inline-flex items-center flex-none gap-0.5 text-ink-3">
                    <a
                      class="icon sm"
                      href={cardFile(c().id)}
                      download
                      aria-label={t("cards.exportCard")}
                      data-tip={t("cards.exportCard")}
                      onClick={(e) => void onDownload(e)?.catch(() => {})}
                    >
                      <Export />
                    </a>
                    <Tip label={t("cards.removeCard")} class="icon sm" onClick={() => askRemoveCard(c())}>
                      <Trash />
                    </Tip>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </div>
  )
}
