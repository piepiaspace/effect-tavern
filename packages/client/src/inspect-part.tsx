// What the inspector's details are made of: a titled part, whose product it is, and an off-stage call's answer.
import { dynamic } from "@solidjs/web"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { externalToolName } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Card, Check, Package, Read, Reword } from "./icons.tsx"
import type { Directed } from "./inspect-direct.ts"
import { fmt, type Pill } from "./inspect.ts"
export { fmt }
import { Marked } from "./request-view.tsx"
import { packs } from "./library.ts"

export type Glyph = typeof Check
export type Pane = "pipeline" | "node"
export const PTEXT = "m-0 text-body leading-prose whitespace-pre-wrap"
export const FROM = "from shrink-0 inline-flex items-center gap-1 text-ink-3 text-caption font-normal"

/** The number slots: time, ↑ in, ↓ out, and the cache (read, or written when nothing was read) when the turn has
 *  any. */
export const Slot = (p: { mark: string; value?: number }) => (
  <span class="empty:hidden">
    <Show when={p.value !== undefined}>
      <i class="not-italic opacity-70">{p.mark}</i>
      {fmt(p.value!)}
    </Show>
  </span>
)

export const PaneSwitcher = (props: { value: Pane; onPick: (v: Pane) => void }) => (
  <span class="panes">
    <Segment
      small
      label={t("common.view")}
      value={props.value}
      options={[
        { value: "pipeline", label: t("inspector.pipeline") },
        { value: "node", label: t("inspector.detail") },
      ]}
      onPick={props.onPick}
    />
  </span>
)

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

export const Pills = (props: { pills: readonly Pill[] }) => {
  const word = (p: Pill) =>
    p.word === "precheck"
      ? t("inspector.precheck")
      : p.word === "escalate"
        ? t("inspector.escalate")
        : p.word === "stopped"
          ? t("common.stopped")
          : p.word === "exhausted"
            ? t("inspector.exhausted")
            : p.word === "failed"
              ? t("inspector.failed")
              : p.word === "sentences"
                ? t("inspector.sentences", { n: p.n ?? 0 })
                : p.word === "motifs"
                  ? t("inspector.motifsCount", { n: p.n ?? 0 })
                  : p.word === "notes"
                    ? t("notes.count", { n: p.n ?? 0 })
                    : ""
  return (
    <For each={props.pills} keyed={false}>
      {(p) => <span class={{ tag: true, [p().tone ?? "plain"]: true }}>{p().text ?? word(p())}</span>}
    </For>
  )
}

/** A tool as a person knows it: an external one by its server and title, any other by its own name. */
export const toolName = (name: string): string => externalToolName(name) ?? name
/** A call's title in a step: its tool, and what a script did beside it. */
export const callTitle = (name: string, kind: string | undefined = name === "commit" ? name : undefined): string =>
  kind === "commit"
    ? `${name} · ${t("inspector.codeCommit")}`
    : kind === "inspect"
      ? `${name} · ${t("inspector.codeInspect")}`
      : toolName(name)
/** An off-stage `direct` call's answer: the motifs it found, or the notes a dream kept. */
export const DirectResult = (props: { of: Directed; q: string }) => (
  <Show
    when={Object.values(props.of).some((found) => found?.length)}
    fallback={<p class="dim">{t("readings.none")}</p>}
  >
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
  </Show>
)
