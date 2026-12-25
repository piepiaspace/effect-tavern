// The composer's menu (#181): one search field over what can go into the turn. The first page holds the card's
// snippets (the composer's `quick` rows) and a way into the player's and the card's tools; a tool page lists its
// groups or its entries. The snippets are there at once; the tools join them when the catalog answers (the menu
// never waits on it), and a failed read says so in the menu with a retry. Typing narrows the page, and on the first page (or the player's) it reaches every entry
// under it, so nothing has to be drilled to be found. @ui-sdk's Command keeps the focus in the field while the
// arrows move the highlight; Enter runs or opens, Backspace on an empty field and Escape go back.
import { availableInvocations, composition } from "./composition.ts"
import type { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { InvocationToken, PlayerCatalogItem } from "@effect-tavern/runtime/src/projection.ts"
import type { JSX } from "@solidjs/web"
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPage,
  createCommandController,
} from "@ui-sdk/solid/command"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { countText, fetchExternalMcp, shownServers } from "./external-mcp.ts"
import { path } from "./reading-line.ts"
import { registry } from "./atom.ts"
import { Attach, Check, Plugs, Record, Warning } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { fetchContext } from "./wire.ts"
import { t } from "./i18n.ts"

/** The only source is the authorized player catalog. Model lore and memory indexes never reach this menu. */
export const InvocationMenu = (props: {
  /** The card's snippets as rows, each valued `snippet/<id>`; `insert` gets the ID of the one that ran. */
  quick: JSX.Element
  insert: (id: string) => void
  /** Open (or focus) the out-of-character note strip. */
  note: () => void
  /** A text file to go with the line. */
  upload: () => void
  /** Story-level external MCP server toggles (shown only when servers are configured). */
  mcp?: {
    readonly mounted: readonly ExternalMcpId[]
    readonly toggle: (id: ExternalMcpId) => void
  }
  /** Opened from the keyboard: the field takes the focus, so the arrows and typing work at once. */
  keyboard?: boolean
  choose: (item: InvocationToken) => void
}) => {
  const servers = read(shownServers)
  const [catalog, setCatalog] = createSignal<readonly PlayerCatalogItem[]>([])
  const [failed, setFailed] = createSignal<string | null>(null)
  /** The catalog at the line's last turn, as the menu opens (wire.ts caches the read per turn). */
  const load = () => {
    setFailed(null)
    fetchContext(registry.get(path).at(-1)?.id ?? null).then(
      (c) => setCatalog(c.playerCatalog),
      (e) => setFailed(e instanceof Error ? e.message : String(e)),
    )
    if (props.mcp) void fetchExternalMcp().catch(() => {})
  }
  const command = createCommandController()
  const [pages, setPages] = createSignal<string[]>([])
  const [query, setQuery] = createSignal("")
  const available = createMemo(() => availableInvocations(catalog(), composition().invocations))
  const from = (source: "pack" | "card") => available().filter((i) => i.source === source)
  const mountedCount = () => {
    const mounted = props.mcp?.mounted
    if (!mounted?.length) return 0
    return servers().filter((s) => mounted.includes(s.id)).length
  }
  const page = () => pages().at(-1)
  let field: HTMLInputElement | undefined
  onSettled(() => {
    load()
    if (props.keyboard) field?.focus()
  })
  const title = () => (page() === "pack" ? t("settings.packs") : page() === "mcp" ? t("settings.mcp") : t("card.card"))
  const Entry = (p: { item: PlayerCatalogItem }) => {
    return (
      <CommandItem
        class="item asset"
        value={p.item.resourceId}
        label={p.item.title || t("prompts.untitled")}
        keywords={p.item.summary ? [p.item.summary] : []}
        onPointerDown={keepFocus}
      >
        <span class="name">{p.item.title || t("prompts.untitled")}</span>
        <Show when={p.item.summary && p.item.summary !== p.item.title}>
          <span class="hint">{p.item.summary}</span>
        </Show>
      </CommandItem>
    )
  }
  return (
    <Command
      class="invocation-menu"
      filter="contains"
      // nothing is lit until the hand asks: an arrow lights a row, and typing lights the best match so Enter runs it
      autoHighlight={query() !== ""}
      controller={command}
      pages={pages()}
      onPagesChange={setPages}
      query={query()}
      onQueryChange={setQuery}
      // a row that opens a page runs nothing: its value names no snippet and no entry
      onAction={(value) => {
        if (value.startsWith("snippet/")) return props.insert(value.slice(8))
        if (value.startsWith("mcp/")) {
          const hit = servers().find((s) => s.id === value.slice(4))
          if (hit) props.mcp?.toggle(hit.id)
          return
        }
        if (value === "note") return props.note()
        if (value === "upload") return props.upload()
        const item = available().find((i) => i.resourceId === value)
        if (item) props.choose(item)
      }}
    >
      <Show when={page()}>
        <div class="menu-heading">
          <button type="button" aria-label={t("common.back")} onPointerDown={keepFocus} onClick={() => command.pop()}>
            ‹
          </button>
          <strong>{title()}</strong>
        </div>
      </Show>
      <CommandInput
        autocapitalize="none"
        autocorrect="off"
        spellcheck="false"
        enterkeyhint="search"
        aria-label={t("writing.searchEntriesLabel")}
        placeholder={t("writing.searchEntries")}
        ref={(el) => (field = el)}
      />
      <CommandEmpty class="dim">{t("composer.noMatches")}</CommandEmpty>
      <Show when={failed()}>
        {(why) => (
          <div role="alert" class="error">
            <p>{why()}</p>
            <button type="button" onPointerDown={keepFocus} onClick={load}>
              {t("common.retry")}
            </button>
          </div>
        )}
      </Show>
      <CommandList class="list">
        <CommandPage>
          {props.quick}
          <For each={["pack", "card"] as const}>
            {(s) => (
              <Show when={from(s).length}>
                <CommandItem class="item" value={s} page={s} onPointerDown={keepFocus}>
                  <span class="name">{s === "pack" ? t("settings.packs") : t("card.card")}</span>
                  <span class="hint tabular-nums">{from(s).length}</span>
                  <span aria-hidden="true">›</span>
                </CommandItem>
              </Show>
            )}
          </For>
          <Show when={props.mcp && servers().length}>
            <CommandItem class="item" value="mcp" page="mcp" onPointerDown={keepFocus}>
              <span class="name">
                <Plugs aria-hidden="true" />
                {t("settings.mcp")}
              </span>
              <span class="hint tabular-nums">
                {mountedCount() > 0 ? `${mountedCount()} / ${servers().length}` : servers().length}
              </span>
              <span aria-hidden="true">›</span>
            </CommandItem>
          </Show>
          <CommandItem class="item" value="note" onPointerDown={keepFocus}>
            <span class="name">
              <Record aria-hidden="true" />
              {t("composer.note")}
            </span>
          </CommandItem>
          <CommandItem class="item" value="upload" onPointerDown={keepFocus}>
            <span class="name">
              <Attach aria-hidden="true" />
              {t("composer.upload")}
            </span>
          </CommandItem>
          {/* a search from the first page reaches every entry, wherever it is filed */}
          <Show when={query()}>
            <For each={available()} keyed={(i) => i.resourceId}>
              {(item) => <Entry item={item()} />}
            </For>
          </Show>
        </CommandPage>
        <CommandPage value="pack">
          <For each={from("pack")} keyed={(i) => i.resourceId}>
            {(item) => <Entry item={item()} />}
          </For>
        </CommandPage>
        <CommandPage value="card">
          <For each={from("card")} keyed={(i) => i.resourceId}>
            {(item) => <Entry item={item()} />}
          </For>
        </CommandPage>
        <Show when={props.mcp}>
          {(mcp) => (
            <CommandPage value="mcp">
              <For each={servers()} keyed={(s) => s.id}>
                {(s) => {
                  const on = () => mcp().mounted.includes(s().id)
                  return (
                    <CommandItem class="item" value={`mcp/${s().id}`} label={s().name} onPointerDown={keepFocus}>
                      <span class="name">
                        {s().name}
                        <Show when={s().problem}>
                          {(p) => (
                            <Warning
                              class="size-[14px] shrink-0 text-warn"
                              aria-label={t(`externalMcp.problem.${p().code}`)}
                            />
                          )}
                        </Show>
                      </span>
                      <Show when={countText(s())}>{(n) => <span class="hint tabular-nums">{n()}</span>}</Show>
                      <Show when={on()}>
                        <Check aria-hidden="true" />
                      </Show>
                    </CommandItem>
                  )
                }}
              </For>
            </CommandPage>
          )}
        </Show>
      </CommandList>
    </Command>
  )
}
