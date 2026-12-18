// 读数, a page over the reader: every field at the last node, grouped and drawn by the readings the Record draws with,
// beside the active portraits.
import { createMemo, For, Show } from "solid-js"
import { AsyncView } from "./async-view.tsx"
import { read } from "./bridge.ts"
import { card } from "./card-view.ts"
import { compiledOf } from "./card-state.ts"
import { t } from "./i18n.ts"
import { Back } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { activePortraits } from "./media.ts"
import { close } from "./pages.ts"
import { latest } from "./reading-line.ts"
import { Reading } from "./readings.tsx"
import { status, whens } from "./record.ts"
import { fetchContext } from "./wire.ts"

const StatusTable = () => {
  const view = read(card)
  const last = read(latest)
  const current = createMemo(() => {
    view()
    return fetchContext(last()?.node.id ?? null)
  })
  // equal by content, like the Record's: the card view read again must not re-run unchanged rows
  const groups = createMemo(
    () => {
      const v = view()
      return v && last() ? status(compiledOf(v.state), current().state, whens(v)) : []
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )
  return (
    <div class="record" data-selectable>
      <For each={groups()} keyed={(g) => g.group ?? ""}>
        {(g) => (
          <div class="group">
            <Show when={g().group}>
              <h3>{g().group}</h3>
            </Show>
            <For each={g().items} keyed={(el) => ("path" in el ? el.path : el.kind)}>
              {(el) => <Reading el={el()} />}
            </For>
          </div>
        )}
      </For>
    </div>
  )
}

const StandingPortraits = () => {
  const portraits = activePortraits
  return (
    <Show when={portraits().length}>
      <section class="portraits">
        <h2>{t("readings.portraits")}</h2>
        <div class="portrait-grid">
          <For each={portraits()} keyed={(p) => p.id}>
            {(p) => (
              <figure class="portrait-card">
                <MediaFrame
                  class="portrait-card-frame"
                  src={p().url}
                  focus={p().focus}
                  aspect={p().aspect}
                  label={p().label}
                  triggerLabel={p().slotLabel ? `${p().slotLabel} · ${p().label}` : p().label}
                  lightboxLabel={p().label}
                  lightbox
                />
                <figcaption class="portrait-card-caption">
                  <span class="portrait-card-slot">{p().slotLabel || p().label}</span>
                  <Show when={p().slotLabel && p().itemLabel && p().itemLabel !== p().slotLabel}>
                    <span class="portrait-card-item">{p().itemLabel}</span>
                  </Show>
                </figcaption>
              </figure>
            )}
          </For>
        </div>
      </section>
    </Show>
  )
}

/** 读数, a page over the reader: the world now, the active portraits beside Status (one over the other on a narrow
 *  stage). A turn's change is its Record pill's (`RecordSheet`), not this page's. */
export const StatusPage = () => (
  <div class="status-page">
    <header>
      <button type="button" class="icon" aria-label={t("common.backToStory")} onClick={close}>
        <Back />
      </button>
      <h1>{t("side.readings")}</h1>
    </header>
    <div class="status-body">
      <StandingPortraits />
      <div class="still">
        <section class="status">
          <h2>{t("common.status")}</h2>
          <AsyncView>
            <StatusTable />
          </AsyncView>
        </section>
      </div>
    </div>
  </div>
)
