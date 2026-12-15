import { projectFrontendMedia, projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { FrontendDiagnostic, FrontendStatus } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { resolveCatalogUrl } from "@effect-tavern/runtime/src/media.ts"
import {
  applyPatch,
  compileState,
  fieldMeta,
  getAtPointer,
  type ResolvedNode,
} from "@effect-tavern/runtime/src/state.ts"
import type { Schema } from "effect"
import { Button } from "@ui-sdk/solid/button"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { Stepper, Switch } from "../controls.tsx"
import { t } from "../i18n.ts"
import { FrontendSandbox } from "./surfaces.tsx"
import { currentThemeScheme } from "./tokens.ts"

const formatDiagnostic = (d: FrontendDiagnostic): string => {
  switch (d.kind) {
    case "runtime-error":
      return `${d.viewId}${d.line !== undefined ? `:${d.line}${d.column !== undefined ? `:${d.column}` : ""}` : ""} — ${d.message}`
    case "contract-warn":
      return `${d.viewId} [${d.code}] ${d.message}`
    case "console":
      return `${d.viewId} (${d.level}) ${d.text}`
  }
}

export const FrontendPreviewPanel = (props: { readonly card: Card }) => {
  const views = () => props.card.views ?? []
  const [selectedId, setSelectedId] = createSignal<string>(() => views()[0]?.id ?? "")
  const activeView = createMemo(() => views().find((v) => v.id === selectedId()) ?? views()[0])

  const compiled = createMemo(() => compileState(props.card.state))
  const fields = createMemo(() => compiled().listFields())
  const stateForOpening = (idx: number): Schema.Json => {
    const base = compiled().initial
    const patches = props.card.greetings[idx]?.patches
    if (!patches?.length) return base
    try {
      return applyPatch(base, patches)
    } catch {
      return base
    }
  }
  const [openingIdx, setOpeningIdx] = createSignal(0)
  const [stateVal, setStateVal] = createSignal<Schema.Json>(() => stateForOpening(0))
  const selectOpening = (idx: number) => {
    setOpeningIdx(idx)
    setStateVal(stateForOpening(idx))
  }
  const [streamingProse, setStreamingProse] = createSignal<{ prose: string; turnNumber: number } | null>(null)
  const [status, setStatus] = createSignal<FrontendStatus>({ phase: "idle", busy: false, streaming: false })
  const [diagnostics, setDiagnostics] = createSignal<
    readonly { readonly id: number; readonly item: FrontendDiagnostic }[]
  >([])
  let nextDiagId = 1

  let streamTimer: ReturnType<typeof setInterval> | undefined
  const stopStream = () => {
    if (streamTimer !== undefined) {
      clearInterval(streamTimer)
      streamTimer = undefined
    }
  }
  onSettled(() => stopStream)

  const simulateStream = () => {
    stopStream()
    const chunks = t("workshop.sampleStream").split("|")
    let idx = 0
    let acc = ""
    setStatus({ phase: "narrate", busy: true, streaming: true })
    setStreamingProse({ prose: "", turnNumber: 1 })
    streamTimer = setInterval(() => {
      if (idx >= chunks.length) {
        stopStream()
        setStatus({ phase: "idle", busy: false, streaming: false })
        return
      }
      acc += chunks[idx++]
      setStreamingProse({ prose: acc, turnNumber: 1 })
    }, 80)
  }

  const updateField = (field: ResolvedNode, next: Schema.Json) => {
    try {
      const patched = applyPatch(stateVal(), [{ op: "replace", path: field.pointer, value: next }])
      setStateVal(patched)
    } catch {
      // Ignore invalid intermediate values from controls.
    }
  }

  const snapshot = createMemo(() => {
    const view = activeView()
    if (!view) return null
    const st = stateVal()
    const opening = props.card.greetings[openingIdx()]
    const media = projectFrontendMedia({
      catalogs: props.card.catalogs,
      nodeId: 0,
      resolveTarget: (target) => resolveCatalogUrl(props.card.catalogs, target),
    })
    return projectFrontendSnapshot({
      view,
      latest: true,
      interactive: !status().busy,
      status: status(),
      state: st,
      derived: {},
      meta: fieldMeta(compiled(), st),
      theaters: {},
      turn: {
        id: 0,
        number: 0,
        input: { text: "" },
        prose: opening?.text ?? "",
        events: [],
      },
      names: props.card.names ?? {},
      media,
      scheme: currentThemeScheme(),
    })
  })

  return (
    <div class="flex flex-col gap-4 p-4 min-h-0" data-slot="frontend-preview">
      <div class="flex flex-wrap items-center gap-2">
        <Show when={views().length > 1}>
          <div class="flex flex-wrap gap-1">
            <For each={views()} keyed={(v) => v.id}>
              {(v) => (
                <Button
                  class="btn sm"
                  aria-pressed={activeView()?.id === v().id ? "true" : "false"}
                  onClick={() => setSelectedId(v().id)}
                >
                  {v().label ?? v().id}
                </Button>
              )}
            </For>
          </div>
        </Show>
        <Show when={props.card.greetings.length > 1}>
          <div class="flex items-center gap-1">
            <For each={props.card.greetings}>
              {(_, i) => (
                <Button
                  class="btn sm"
                  aria-pressed={openingIdx() === i() ? "true" : "false"}
                  onClick={() => selectOpening(i())}
                >
                  {`#${i() + 1}`}
                </Button>
              )}
            </For>
          </div>
        </Show>
        <Button class="btn sm" onClick={simulateStream}>
          {t("workshop.simulateStream")}
        </Button>
      </div>

      <Show when={fields().length}>
        <div class="flex flex-wrap gap-3">
          <For each={fields()} keyed={(f) => f.pointer}>
            {(f) => {
              const val = () => getAtPointer(stateVal(), f().pointer)
              const label = () => f().annotations.label ?? f().pointer.slice(1)
              return (
                <div class="flex items-center gap-2 text-footnote">
                  <span class="text-ink-2">{label()}</span>
                  <Show when={f().kind === "integer" || f().kind === "number"}>
                    <Stepper
                      label={label()}
                      min={f().min}
                      max={f().max}
                      step={f().kind === "integer" ? 1 : 0.1}
                      value={Number(val() ?? f().min ?? 0)}
                      onChange={(n) => updateField(f(), n)}
                    />
                  </Show>
                  <Show when={f().kind === "boolean"}>
                    <Switch label={label()} on={Boolean(val())} onFlip={() => updateField(f(), !val())} />
                  </Show>
                </div>
              )
            }}
          </For>
        </div>
      </Show>

      <Show when={activeView() && snapshot()}>
        <div class="rounded-card bg-surface-1 p-3">
          <FrontendSandbox
            view={activeView()}
            snapshot={snapshot()!}
            streamingProse={streamingProse()}
            status={status()}
            onDiagnostic={(d) => setDiagnostics((prev) => [...prev.slice(-49), { id: nextDiagId++, item: d }])}
          />
        </div>
      </Show>

      <section class="flex flex-col gap-2" data-slot="frontend-diagnostics">
        <div class="flex items-center justify-between">
          <span class="text-footnote text-ink-2">{t("workshop.diagnostics")}</span>
          <Show when={diagnostics().length}>
            <Button class="btn sm" onClick={() => setDiagnostics([])}>
              {t("workshop.clearDiagnostics")}
            </Button>
          </Show>
        </div>
        <Show
          when={diagnostics().length}
          fallback={<p class="text-footnote text-ink-3">{t("workshop.noDiagnostics")}</p>}
        >
          <ul class="flex flex-col gap-1 m-0 p-0 list-none">
            <For each={diagnostics()} keyed={(d) => d.id}>
              {(d) => (
                <li class="text-footnote" data-kind={d().item.kind}>
                  <code>{formatDiagnostic(d().item)}</code>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  )
}
