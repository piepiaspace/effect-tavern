// What the inspector's details are made of: a titled part, whose product it is, and a director call's answer.
import { dynamic } from "@solidjs/web"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Card, Check, List, Package, Read, Reword } from "./icons.tsx"
import type { Directed } from "./inspect-direct.ts"
import { NOTEBOOK_FIELDS } from "./notebook.tsx"
import { Marked } from "./request-view.tsx"
import { packs } from "./store.ts"

export type Glyph = typeof Check
export const PTEXT = "m-0 text-body leading-prose whitespace-pre-wrap"
export const FROM = "from shrink-0 inline-flex items-center gap-1 text-ink-3 text-caption font-normal"

export const Icon = (props: { of: Glyph }) => {
  const Shown = dynamic(() => props.of)
  return <Shown aria-hidden="true" />
}

/** Whose product it is: the card's, or a pack's by its name. */
export const From = (props: { of: string | undefined }) => {
  const all = read(packs)
  return (
    <Show when={props.of}>
      {(from) => (
        <span class={FROM}>
          <Show
            when={from() === "card"}
            fallback={
              <>
                <Package class="size-[13px]" aria-hidden="true" />
                {all().find((p) => p.id === from())?.name ?? from()}
              </>
            }
          >
            <Card class="size-[13px]" aria-hidden="true" />
            {t("card.card")}
          </Show>
        </span>
      )}
    </Show>
  )
}
export const Part = (props: { icon: Glyph; title: JSX.Element; from?: string; children?: JSX.Element }) => (
  <section class="part flex flex-col gap-2">
    <h3 class="m-0 flex items-center gap-2 text-body font-semibold">
      <Icon of={props.icon} />
      <span>{props.title}</span>
      <From of={props.from} />
    </h3>
    <div class="min-w-0 ps-[calc(var(--icon-sm)+var(--space-2))] flex flex-col gap-2">{props.children}</div>
  </section>
)

/** A director call's answer, or what a node's notebook holds. */
export const DirectResult = (props: { of: Directed; q: string }) => (
  <Show
    when={
      props.of.nextDirection ||
      props.of.beats?.length ||
      props.of.offscreen?.length ||
      props.of.motifs?.length ||
      props.of.notes?.length ||
      props.of.forget?.length ||
      props.of.handoff
    }
    fallback={<p class="dim">{t("readings.none")}</p>}
  >
    <For each={NOTEBOOK_FIELDS}>
      {(field) => (
        <Show when={props.of[field]}>
          {(v) => (
            <Part icon={List} title={t(`notebook.${field}`)}>
              <p class={PTEXT}>
                <Marked
                  text={typeof v() === "string" ? (v() as string) : (v() as readonly string[]).join("\n")}
                  q={props.q}
                />
              </p>
            </Part>
          )}
        </Show>
      )}
    </For>
    <Show when={props.of.motifs?.length}>
      <Part icon={Reword} title={t("inspector.motifs")}>
        <div class="flex flex-wrap gap-1">
          <For each={props.of.motifs}>{(m) => <span class="tag">{m}</span>}</For>
        </div>
      </Part>
    </Show>
    <For each={props.of.notes} keyed={(n) => n.key}>
      {(n) => (
        <Part icon={Read} title={n().key}>
          <p class={PTEXT}>
            <Marked text={n().body} q={props.q} />
          </p>
        </Part>
      )}
    </For>
    <Show when={props.of.forget?.length}>
      <Part icon={Read} title={t("notes.archived")}>
        <div class="flex flex-wrap gap-1">
          <For each={props.of.forget}>{(key) => <span class="tag">{key}</span>}</For>
        </div>
      </Part>
    </Show>
    <Show when={props.of.handoff}>
      {(text) => (
        <Part icon={Read} title={t("notes.handoff")}>
          <p class={PTEXT}>
            <Marked text={text()} q={props.q} />
          </p>
        </Part>
      )}
    </Show>
  </Show>
)
