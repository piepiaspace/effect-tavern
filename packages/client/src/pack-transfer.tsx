import { Button } from "@ui-sdk/solid/button"
import { createSignal, For, Show } from "solid-js"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import {
  PackTransferError,
  packSections,
  selectPackItems,
  type PackSection,
  type PackSelection,
  type RenamedItem,
} from "@effect-tavern/runtime/src/pack-assets.ts"
import { blurField, dialogHandle, Menu, Modal, Tick } from "./controls.tsx"
import { t, type Key } from "./i18n.ts"
import { pendingPackWrite, saveFile, transferPackItems } from "./wire.ts"

const sectionNames: Record<PackSection, Key> = {
  entries: "prompts.tab",
  products: "packs.tabProducts",
  lexicon: "packs.lexicon",
  snippets: "writing.snippets",
  format: "composer.formatKeys",
}

function failure(error: unknown) {
  if (!(error instanceof PackTransferError)) return t("packs.transferFailed")
  if (
    (error.reason === "invalid-item" || error.reason === "duplicate-id") &&
    error.section &&
    error.index !== undefined
  )
    return t(error.reason === "duplicate-id" ? "packs.duplicateItem" : "packs.invalidItem", {
      section: t(sectionNames[error.section]),
      n: error.index + 1,
    })
  switch (error.reason) {
    case "palette-full":
      return error.index === undefined ? t("packs.paletteFull") : t("packs.paletteFullItem", { n: error.index + 1 })
    case "empty-selection":
      return t("packs.chooseItems")
    case "missing-item":
    case "missing-pack":
      return t("packs.selectionChanged")
    case "same-pack":
      return t("packs.differentDestination")
    case "invalid-file":
    case "invalid-item":
    case "duplicate-id":
      return t("packs.invalidFile")
    default:
      return t("packs.transferFailed")
  }
}

export function slotNotice(renamed: readonly RenamedItem[]) {
  const slots = renamed.filter((item) => item.section === "products").map(({ before, after }) => before + " → " + after)
  return slots.length ? t("packs.newSlots", { slots: slots.join(", ") }) : ""
}

export const PackImport = (props: {
  packs: readonly Layer[]
  onImported: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const modal = dialogHandle()
  const [file, setFile] = createSignal<{ body: unknown; name: string }>()
  const [error, setError] = createSignal("")
  const [fileError, setFileError] = createSignal(false)
  const [target, setTarget] = createSignal("")
  let input!: HTMLInputElement
  const openFile = async (f: File) => {
    setFileError(false)
    try {
      const body: unknown = JSON.parse(await f.text())
      const name =
        body !== null && typeof body === "object" && "name" in body && typeof body.name === "string"
          ? body.name.trim()
          : ""
      setFile({ body, name: name || f.name.replace(/(?:\.pack)?\.json$/i, "").trim() || t("packs.newPack") })
      setTarget("")
      setError("")
      void modal.open()
    } catch {
      setFileError(true)
    }
  }
  const apply = async () => {
    const imported = file()
    if (!imported) return
    setError("")
    try {
      await pendingPackWrite()
      const result = await transferPackItems({
        action: "import",
        file: imported.body,
        name: imported.name,
        target: target() || null,
      })
      modal.close()
      props.onImported(result.id, result.renamed)
    } catch (e) {
      setError(failure(e))
    }
  }
  return (
    <>
      <Button
        class="btn sm"
        onClick={() => {
          blurField()
          input.click()
        }}
      >
        {t("writing.import")}
      </Button>
      <input
        type="file"
        ref={(el) => (input = el)}
        hidden
        accept=".json,application/json"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (f) void openFile(f)
        }}
      />
      <Show when={fileError()}>
        <span class="tag warn" role="alert">
          {t("packs.invalidFile")}
        </span>
      </Show>
      <Modal controller={modal} title={t("writing.import")}>
        <div class="modal-body">
          <Menu
            value={target()}
            label={t("packs.destination")}
            onPick={setTarget}
            options={[
              { value: "", label: t("packs.newPack") },
              ...props.packs.map((p) => ({ value: p.id, label: p.name || t("prompts.untitled") })),
            ]}
          />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
        <div class="modal-foot">
          <Button class="btn" aria-label={t("packs.confirmImport")} onClick={apply}>
            {t("writing.import")}
          </Button>
        </div>
      </Modal>
    </>
  )
}

export const PackTransfer = (props: {
  pack: Layer
  packs: readonly Layer[]
  onTransferred: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const modal = dialogHandle()
  const [selection, setSelection] = createSignal<PackSelection>({})
  const [target, setTarget] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const options = () =>
    props.packs
      .filter((p) => p.id !== props.pack.id)
      .map((p) => ({ value: p.id, label: p.name || t("prompts.untitled") }))
  const selected = () => Object.values(selection()).some((ids) => ids.length)
  const show = async () => {
    blurField()
    setSelection({})
    setTarget(options()[0]?.value ?? "")
    setError("")
    try {
      await pendingPackWrite()
    } catch (e) {
      setError(failure(e))
    }
    void modal.open()
  }
  const apply = async (action: "copy" | "move" | "export") => {
    if (busy()) return
    setBusy(true)
    setError("")
    const source = props.pack.id
    try {
      await pendingPackWrite()
      if (action === "export") {
        const contents = selectPackItems(props.pack, selection())
        await saveFile(
          new Blob([JSON.stringify(contents, null, 2) + "\n"], { type: "application/json" }),
          props.pack.name + ".items.pack.json",
        )
      } else {
        const result = await transferPackItems({ action, source, target: target(), selection: selection() })
        props.onTransferred(source, result.renamed)
      }
      modal.close()
    } catch (e) {
      setError(failure(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button class="btn sm ghost" onClick={show}>
        {t("packs.transfer")}
      </Button>
      <Modal controller={modal} title={t("packs.transfer")}>
        <div class="modal-body">
          <For each={packSections}>
            {(section) => {
              const rows = () => props.pack[section] ?? []
              const ids = () => selection()[section] ?? []
              const pick = (items: readonly string[]) => setSelection((prev) => ({ ...prev, [section]: items }))
              return (
                <Show when={rows().length}>
                  <fieldset class="transfer-section">
                    <legend>
                      <Tick
                        label={t("packs.selectSection", { section: t(sectionNames[section]) })}
                        on={ids().length === rows().length}
                        onFlip={() => pick(ids().length === rows().length ? [] : rows().map((r) => r.id))}
                      >
                        {t(sectionNames[section])}
                      </Tick>
                    </legend>
                    <For each={rows()} keyed={(r) => r.id}>
                      {(row, index) => {
                        const title = () => {
                          const r = row()
                          return (
                            ("pattern" in r
                              ? r.pattern
                              : "name" in r
                                ? r.name
                                : "label" in r
                                  ? r.label
                                  : "title" in r
                                    ? r.title
                                    : "") || t("prompts.untitled")
                          )
                        }
                        return (
                          <Tick
                            label={t("packs.itemLabel", {
                              section: t(sectionNames[section]),
                              n: index() + 1,
                              title: title(),
                            })}
                            on={ids().includes(row().id)}
                            onFlip={() =>
                              pick(
                                ids().includes(row().id) ? ids().filter((id) => id !== row().id) : [...ids(), row().id],
                              )
                            }
                          >
                            {title()}
                          </Tick>
                        )
                      }}
                    </For>
                  </fieldset>
                </Show>
              )
            }}
          </For>
          <Menu value={target()} label={t("packs.destination")} options={options()} onPick={setTarget} />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
        <div class="modal-foot">
          <Button class="btn" disabled={busy() || !selected()} onClick={() => apply("export")}>
            {t("common.export")}
          </Button>
          <Button class="btn" disabled={busy() || !selected() || !target()} onClick={() => apply("copy")}>
            {t("common.copy")}
          </Button>
          <Button class="btn" disabled={busy() || !selected() || !target()} onClick={() => apply("move")}>
            {t("packs.moveItems")}
          </Button>
        </div>
      </Modal>
    </>
  )
}
