import {
  accessibleName,
  contentDirective,
  rowAliases,
  rowScope,
  readPath,
  viewBindings,
  visibleElement,
  type Scope,
} from "@effect-tavern/runtime/src/view-bindings.ts"
import {
  Dynamic,
  insert,
  getDelegatedRoot,
  registerDelegatedContainer,
  unregisterDelegatedContainer,
  type JSX,
} from "@solidjs/web"
import { createEffect, createMemo, For, Show, onSettled } from "solid-js"
import {
  residency,
  VIEW_DEFAULTS,
  type CompiledView,
  type TemplateNode,
} from "@effect-tavern/runtime/src/view-shell.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
import { Button } from "@ui-sdk/solid/button"
import { updateComposition, working, type CardView } from "./store.ts"
import { read } from "./bridge.ts"
import { MediaFrame } from "./lightbox.tsx"
import { presentation, safeCatalogUrl } from "./media.ts"
import { compiledOf } from "./card-state.ts"
import frameCss from "./lightbox.css?inline"

const scalar = (v: unknown) => (["string", "boolean", "number"].includes(typeof v) ? String(v) : undefined)

interface Props {
  view: CompiledView
  card: CardView
  node: TimelineNode
  latest: boolean
  context?: TimelineNode["latestContext"]
}
const stylesheet = (css: string) => {
  const s = new CSSStyleSheet()
  s.replaceSync(css)
  return s
}
// One sheet per view, by the view: the card's store keeps a view's object across refreshes for as long as its id, so
// the sheet is checked against the css it was made from, and a changed css is written into the same sheet (the
// shadow root and everything drawn in it stay). The view is only the key: its css comes from the effect's compute.
const sheets = new WeakMap<CompiledView, { css: string; sheet: CSSStyleSheet }>()
let mediaSheet: CSSStyleSheet | undefined
function viewSheet(view: CompiledView, css: string): CSSStyleSheet {
  const cached = sheets.get(view)
  if (!cached) {
    const sheet = stylesheet(css)
    sheets.set(view, { css, sheet })
    return sheet
  }
  if (cached.css !== css) {
    cached.sheet.replaceSync(css)
    cached.css = css
  }
  return cached.sheet
}

export const ViewBlock = (props: Props) => {
  const busy = read(working)
  const bindings = createMemo(() => {
    const context = residency(props.view) === "latest" ? (props.context ?? props.node.latestContext) : undefined
    return viewBindings({
      view: props.view,
      node: props.node,
      theaters: props.card.layer.theaters,
      names: props.card.layer.names,
      compiledState: compiledOf(props.card.state),
      ...(context && { context }),
    })
  })
  let loopSequence = 0
  function image(binding: string, aliases: Record<string, string>) {
    const target = bindings().image(binding, aliases)
    if (!target) return
    const entry = props.card.catalogs?.find((c) => c.id === target.catalog)?.items.find((i) => i.id === target.item)
    return (
      entry && {
        src: safeCatalogUrl(props.card.catalogs, target),
        label: entry.label ?? entry.id,
        ...presentation(entry),
      }
    )
  }
  function branch(
    nodes: TemplateNode[],
    data: () => Scope,
    aliases: () => Record<string, string>,
    rowPrefix = "",
  ): JSX.Element {
    return nodes.map((n) => {
      if (typeof n === "string") return n
      const a = n.attrs
      const tag = n.tag
      const directive = contentDirective(a)
      const loop = directive === "each" ? ++loopSequence : 0
      const get = (key: string) => readPath(data(), a[key])
      const media = createMemo(() => image(a["data-media"], aliases()), {
        equals: (a, b) =>
          a === b ||
          (!!a && !!b && a.src === b.src && a.label === b.label && a.aspect === b.aspect && a.focus === b.focus),
      })
      const attributes = () => {
        const out: Record<string, unknown> = n.svg ? { xmlns: "http://www.w3.org/2000/svg" } : {}
        const style: Record<string, string> = {}
        for (const [key, value] of Object.entries(a)) {
          if (key.startsWith("data-var-")) {
            const v = readPath(data(), value)
            if (typeof v === "number" && Number.isFinite(v)) style["--" + key.slice(9)] = String(v)
          } else if (key.startsWith("data-attr-")) out["data-" + key.slice(10)] = scalar(readPath(data(), value))
          else if (key === "checked") out.defaultChecked = true
          else if (key === "name" && a.type === "radio")
            out.name = `${props.node.id}-${props.view.id}-${rowPrefix}${value}`
          else if (rowPrefix && ((n.tag === "input" && key === "id") || (n.tag === "label" && key === "for")))
            out[key] = rowPrefix + value
          else if (!key.startsWith("data-")) out[key] = key === "open" ? true : value
        }
        if (a["data-open"] === "latest") out.open = props.latest
        return { ...out, style }
      }
      const body = () => {
        if (directive === "text") return scalar(get("data-text")) ?? ""
        if (directive === "media")
          return (
            <Show when={media()}>
              {(m) => (
                <MediaFrame
                  class="view-image"
                  {...m()}
                  fit={(a["data-fit"] as "cover" | "contain" | "natural") ?? "cover"}
                  lightbox={"data-lightbox" in a}
                />
              )}
            </Show>
          )
        if (directive === "each") {
          const items = () => get("data-each")
          const alias = a["data-as"]
          return (
            <For each={Array.isArray(items()) ? (items() as unknown[]) : []} keyed={false}>
              {(item, i) => {
                const row = createMemo(() =>
                  branch(
                    n.children,
                    () => rowScope(data(), alias, item(), i),
                    () => rowAliases(aliases(), alias, a["data-each"], i),
                    "row-" + loop + "-" + i + "-",
                  ),
                )
                return <>{row()}</>
              }}
            </For>
          )
        }
        return branch(n.children, data, aliases, rowPrefix)
      }
      // The view's one button (#248): it fills the composer as an Options chip does (the text as it stands) and never
      // sends; live only on the latest turn, with no turn in flight, with words at its path, and with a name to be
      // found by: its accessible name is computed from the same template and data it renders.
      // A ui-sdk part, so the agent bridge can press it.
      if (tag === "button") {
        const fill = () => scalar(get("data-fill")) ?? ""
        const named = () => accessibleName(n, data()) !== ""
        return (
          <Show when={visibleElement(a, data())}>
            <Button
              {...attributes()}
              type="button"
              disabled={!props.latest || busy() || !fill().trim() || !named()}
              onClick={() => updateComposition({ text: fill() })}
            >
              {body()}
            </Button>
          </Show>
        )
      }
      return (
        <Show when={visibleElement(a, data()) && (!a["data-media"] || media())}>
          <Dynamic component={tag as "div"} {...attributes()}>
            {body()}
          </Dynamic>
        </Show>
      )
    })
  }
  const host = document.createElement("div")
  host.className = "view-shell"
  const root = host.attachShadow({ mode: "open" })
  createEffect(
    () => ({ view: props.view, css: props.view.css ?? "", id: props.view.id, latest: props.latest }),
    ({ view, css, id, latest }) => {
      host.dataset.view = id
      host.toggleAttribute("data-latest", latest)
      root.adoptedStyleSheets = [(mediaSheet ??= stylesheet(frameCss + VIEW_DEFAULTS)), viewSheet(view, css)]
    },
  )
  // Keep the template's computations under the reader's Loading boundary.
  const contents = createMemo(() =>
    branch(
      props.view.tree,
      () => bindings().scope,
      () => bindings().aliases,
    ),
  )
  insert(root, <>{contents()}</>)
  onSettled(() => {
    const owner = getDelegatedRoot(host)
    if (!owner) return
    registerDelegatedContainer(root, owner)
    return () => unregisterDelegatedContainer(root, owner)
  })
  return <div class="view-boundary">{host}</div>
}
