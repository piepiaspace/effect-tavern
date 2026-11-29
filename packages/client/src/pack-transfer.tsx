import { createSignal, For, onSettled, Show } from "solid-js"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import {
  packSections,
  selectPackItems,
  type PackSection,
  type PackSelection,
} from "@effect-tavern/runtime/src/pack-assets.ts"
import { blurField, dialogHandle, Modal } from "./controls.tsx"
import { t, type Key } from "./i18n.ts"
import { pendingPackWrite, saveFile, transferPackItems } from "./wire.ts"

const sectionNames: Record<PackSection, Key> = {
  entries: "prompts.tab",
  products: "packs.tabProducts",
  lexicon: "packs.lexicon",
  snippets: "writing.snippets",
  format: "composer.formatKeys",
}

export const PackTransfer = (props: {
  packs: readonly Layer[]
  pack?: Layer | undefined
  manage: (open: () => void) => void
  notice: (message: string) => void
  onPick: (id: string) => void
}) => {
  const modal = dialogHandle()
  const [sourceId, setSourceId] = createSignal("")
  const source = () => props.packs.find((p) => p.id === sourceId())
  const [selection, setSelection] = createSignal<PackSelection>({})
  const [target, setTarget] = createSignal("")
  const [file, setFile] = createSignal<{ body: unknown; name: string } | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [message, setMessage] = createSignal("")
  const options = () => props.packs.filter((p) => file() || p.id !== sourceId())
  const count = () => Object.values(selection()).reduce((n, ids) => n + ids.length, 0)
  let input!: HTMLInputElement
  const show = async () => {
    blurField()
    await pendingPackWrite()
    props.notice("")
    setSelection({})
    setMessage("")
    setFile(null)
    setSourceId(props.pack!.id)
    setTarget(props.packs.find((p) => p.id !== props.pack!.id)?.id ?? "")
    void modal.open()
  }
  const report = (e: unknown) => setMessage(e instanceof Error ? e.message : String(e))
  const openFile = async (f: File) => {
    const body: unknown = JSON.parse(await f.text())
    const name =
      body && typeof body === "object" && "name" in body && typeof body.name === "string"
        ? body.name
        : f.name.replace(/(?:\.pack)?\.json$/i, "")
    setFile({ body, name })
    setTarget("")
    setMessage("")
    void modal.open()
  }
  const apply = async (action: "copy" | "move" | "import" | "export") => {
    if (busy()) return
    setBusy(true)
    setMessage("")
    try {
      await pendingPackWrite()
      if (action === "export") {
        const pack = source()!
        const contents = selectPackItems(pack, selection())
        await saveFile(
          new Blob([JSON.stringify(contents, null, 2) + "\n"], { type: "application/json" }),
          pack.name + ".items.pack.json",
        )
      } else {
        const importing = file()
        const result = await transferPackItems(
          action === "import" && importing
            ? { action, target: target() || null, file: importing.body, name: importing.name }
            : { action, target: target(), source: sourceId(), selection: selection() },
        )
        if (action === "import") props.onPick(result.id)
        const ids = result.renamed.filter((item) => item.section === "products")
        if (ids.length)
          props.notice(
            t("packs.newSlots", { slots: ids.map(({ before, after }) => before + " → " + after).join(", ") }),
          )
      }
      modal.close()
    } catch (e) {
      report(e)
    } finally {
      setBusy(false)
    }
  }
  const openManager = () => void show().catch(report)
  onSettled(() => props.manage(openManager))
  return (
    <>
      <button type="button" class="btn sm" onClick={() => (blurField(), input.click())}>
        {t("writing.import")}
      </button>
      <input
        type="file"
        ref={(el) => (input = el)}
        hidden
        accept=".json,application/json"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (f) void openFile(f).catch(report)
        }}
      />
      <Show when={message()}>
        <span class="tag wrap" role="status">
          {message()}
        </span>
      </Show>
      <Modal controller={modal} title={file() ? t("writing.import") : t("packs.transfer")}>
        <div class="modal-body">
          <Show when={!file()}>
            <For each={packSections}>
              {(section) => {
                const rows = () => source()?.[section] ?? []
                const ids = () => selection()[section] ?? []
                const pick = (items: string[]) => setSelection((prev) => ({ ...prev, [section]: items }))
                return (
                  <Show when={rows().length}>
                    <fieldset class="transfer-section">
                      <legend>
                        <label>
                          <input
                            type="checkbox"
                            checked={ids().length === rows().length}
                            onChange={(e) => pick(e.currentTarget.checked ? rows().map((r) => r.id) : [])}
                          />{" "}
                          {t(sectionNames[section])}
                        </label>
                      </legend>
                      <For each={rows()} keyed={(r) => r.id}>
                        {(row) => {
                          const title = () => {
                            const r = row()
                            if ("pattern" in r) return r.pattern
                            if ("name" in r) return r.name
                            if ("label" in r && r.label) return r.label
                            if ("title" in r && r.title) return r.title
                            return t("prompts.untitled")
                          }
                          return (
                            <label>
                              <input
                                type="checkbox"
                                checked={ids().includes(row().id)}
                                onChange={(e) =>
                                  pick(
                                    e.currentTarget.checked
                                      ? [...ids(), row().id]
                                      : ids().filter((id) => id !== row().id),
                                  )
                                }
                              />{" "}
                              {title()}
                            </label>
                          )
                        }}
                      </For>
                    </fieldset>
                  </Show>
                )
              }}
            </For>
          </Show>
          <label class="mfield">
            <span>{t("packs.destination")}</span>
            <select class="field" value={target()} onChange={(e) => setTarget(e.currentTarget.value)}>
              <Show when={file()}>
                <option value="">{t("packs.newPack")}</option>
              </Show>
              <For each={options()}>{(p) => <option value={p.id}>{p.name}</option>}</For>
            </select>
          </label>
          <Show when={message()}>
            <p role="status">{message()}</p>
          </Show>
        </div>
        <div class="modal-foot">
          <Show
            when={!file()}
            fallback={
              <button class="btn" type="button" disabled={busy()} onClick={() => void apply("import")}>
                {t("writing.import")}
              </button>
            }
          >
            <button class="btn" type="button" disabled={busy() || !count()} onClick={() => void apply("export")}>
              {t("common.export")}
            </button>
            <button
              class="btn"
              type="button"
              disabled={busy() || !count() || !target()}
              onClick={() => void apply("copy")}
            >
              {t("common.copy")}
            </button>
            <button
              class="btn"
              type="button"
              disabled={busy() || !count() || !target()}
              onClick={() => void apply("move")}
            >
              {t("packs.moveItems")}
            </button>
          </Show>
        </div>
      </Modal>
    </>
  )
}
