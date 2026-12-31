// Kubai Line icons (MIT, kubai-icons/line) plus Effect Tavern's own line icons (icons-custom.ts),
// under the names the chrome uses. Sizes come from CSS (`.icon svg`, `.record svg`), with `1em` as the default.
// Hover motion binds to the nearest interactive parent (button/link/menuitem/tab) by default via `trigger="parent"`.
import type { JSX } from "@solidjs/web"
import anchor from "kubai-icons/line/icons/anchor"
import appearance from "kubai-icons/line/icons/appearance"
import archive from "kubai-icons/line/icons/archive"
import arrowDown from "kubai-icons/line/icons/arrow-down"
import arrowLeft from "kubai-icons/line/icons/arrow-left"
import arrowRight from "kubai-icons/line/icons/arrow-right"
import arrowUp from "kubai-icons/line/icons/arrow-up"
import bot from "kubai-icons/line/icons/bot"
import bookOpen from "kubai-icons/line/icons/book-open"
import braces from "kubai-icons/line/icons/braces"
import brain from "kubai-icons/line/icons/brain"
import bug from "kubai-icons/line/icons/bug"
import chartBar from "kubai-icons/line/icons/chart-bar"
import check from "kubai-icons/line/icons/check"
import chevronDown from "kubai-icons/line/icons/chevron-down"
import chevronLeft from "kubai-icons/line/icons/chevron-left"
import chevronRight from "kubai-icons/line/icons/chevron-right"
import chevronUp from "kubai-icons/line/icons/chevron-up"
import chevronsUpDown from "kubai-icons/line/icons/chevrons-up-down"
import columns2 from "kubai-icons/line/icons/columns-2"
import clock from "kubai-icons/line/icons/clock"
import cloudDownload from "kubai-icons/line/icons/cloud-download"
import copy from "kubai-icons/line/icons/copy"
import cornerDownLeft from "kubai-icons/line/icons/corner-down-left"
import cube from "kubai-icons/line/icons/cube"
import curtains from "kubai-icons/line/icons/curtains"
import dice from "kubai-icons/line/icons/dice"
import download from "kubai-icons/line/icons/download"
import eye from "kubai-icons/line/icons/eye"
import eyeOff from "kubai-icons/line/icons/eye-off"
import feather from "kubai-icons/line/icons/feather"
import fileText from "kubai-icons/line/icons/file-text"
import gitCommit from "kubai-icons/line/icons/git-commit"
import history from "kubai-icons/line/icons/history"
import key from "kubai-icons/line/icons/key"
import layers from "kubai-icons/line/icons/layers"
import mail from "kubai-icons/line/icons/mail"
import maximize from "kubai-icons/line/icons/maximize"
import menu from "kubai-icons/line/icons/menu"
import messageCircle from "kubai-icons/line/icons/message-circle"
import messagesSquare from "kubai-icons/line/icons/messages-square"
import minus from "kubai-icons/line/icons/minus"
import moon from "kubai-icons/line/icons/moon"
import moreHorizontal from "kubai-icons/line/icons/more-horizontal"
import notebook from "kubai-icons/line/icons/notebook"
import pkg from "kubai-icons/line/icons/package"
import palette from "kubai-icons/line/icons/palette"
import panelRight from "kubai-icons/line/icons/panel-right"
import paperclip from "kubai-icons/line/icons/paperclip"
import pause from "kubai-icons/line/icons/pause"
import pencilRuler from "kubai-icons/line/icons/pencil-ruler"
import pin from "kubai-icons/line/icons/pin"
import play from "kubai-icons/line/icons/play"
import presentation from "kubai-icons/line/icons/presentation"
import plug from "kubai-icons/line/icons/plug"
import plus from "kubai-icons/line/icons/plus"
import quote from "kubai-icons/line/icons/quote"
import rotateCcw from "kubai-icons/line/icons/rotate-ccw"
import scale from "kubai-icons/line/icons/scale"
import search from "kubai-icons/line/icons/search"
import settings from "kubai-icons/line/icons/settings"
import sidebar from "kubai-icons/line/icons/sidebar"
import sliders from "kubai-icons/line/icons/sliders"
import sparkle from "kubai-icons/line/icons/sparkle"
import square from "kubai-icons/line/icons/square"
import squarePen from "kubai-icons/line/icons/square-pen"
import star from "kubai-icons/line/icons/star"
import sun from "kubai-icons/line/icons/sun"
import swatchBook from "kubai-icons/line/icons/swatch-book"
import sync from "kubai-icons/line/icons/sync"
import tag from "kubai-icons/line/icons/tag"
import trash from "kubai-icons/line/icons/trash"
import triangleAlert from "kubai-icons/line/icons/triangle-alert"
import upload from "kubai-icons/line/icons/upload"
import user from "kubai-icons/line/icons/user"
import volume2 from "kubai-icons/line/icons/volume-2"
import volumeX from "kubai-icons/line/icons/volume-x"
import wand from "kubai-icons/line/icons/wand"
import wrench from "kubai-icons/line/icons/wrench"
import x from "kubai-icons/line/icons/x"
import zap from "kubai-icons/line/icons/zap"
import {
  animate,
  bindTrigger,
  type KubaiIconData,
  type KubaiLineVariant,
  type KubaiTrigger,
  lineIconMarkup,
} from "kubai-icons/runtime"
import { createEffect, createMemo, createUniqueId, omit } from "solid-js"
import { githubMark, promptProbe, storyFork, tavernCard, turnSwipe } from "./icons-custom.ts"

export interface IconProps extends JSX.SvgSVGAttributes<SVGSVGElement> {
  variant?: KubaiLineVariant
  strokeWidth?: number
  trigger?: KubaiTrigger
}

const HOST_SELECTOR = '[data-kubai-trigger], button, a, [role="button"], [role="menuitem"], [role="tab"]'
const svgParser = typeof DOMParser !== "undefined" ? new DOMParser() : undefined
const templateCache = new Map<string, DocumentFragment>()

const parseSvg = (markup: string): DocumentFragment | undefined => {
  if (!svgParser) return undefined
  const doc = svgParser.parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${markup}</svg>`, "image/svg+xml")
  const frag = document.createDocumentFragment()
  for (const node of Array.from(doc.documentElement.childNodes)) frag.appendChild(document.importNode(node, true))
  return frag
}

const mountSvg = (svg: SVGSVGElement, rawMarkup: string, id: string) => {
  if (!rawMarkup.includes("__K__")) {
    let cached = templateCache.get(rawMarkup)
    if (!cached) {
      cached = parseSvg(rawMarkup)
      if (!cached) return
      templateCache.set(rawMarkup, cached)
    }
    svg.replaceChildren(cached.cloneNode(true))
    return
  }
  const frag = parseSvg(rawMarkup.replace(/__K__/g, id))
  if (frag) svg.replaceChildren(frag)
}

const make = (data: KubaiIconData, defaultVariant: KubaiLineVariant = "outline") => {
  const Icon = (props: IconProps) => {
    const attrs = omit(props, "variant", "strokeWidth", "trigger", "ref")
    const id = "k" + createUniqueId()
    const variant = createMemo<KubaiLineVariant>(() => props.variant ?? defaultVariant)
    const rawMarkup = createMemo(() => lineIconMarkup(data, { strokeWidth: props.strokeWidth, variant: variant() }))
    let svg: SVGSVGElement | undefined
    createEffect(
      () => [rawMarkup(), variant(), props.trigger ?? "parent"] as const,
      ([markup, v, trigger]) => {
        if (!svg) return
        mountSvg(svg, markup, id)
        if (trigger === "none") return
        const ctl = animate(svg, data, { variant: v })
        const host = trigger === "parent" ? (svg.closest(HOST_SELECTOR) ?? svg) : svg
        const unbind = bindTrigger(host, ctl, data)
        return () => {
          unbind()
          ctl.destroy()
        }
      },
    )
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={data.viewBox ?? "0 0 24 24"}
        width="1em"
        height="1em"
        fill="none"
        overflow="visible"
        aria-hidden={props["aria-label"] || props["aria-labelledby"] ? undefined : "true"}
        {...attrs}
        ref={(el) => {
          svg = el
          if (typeof props.ref === "function") props.ref(el)
        }}
      />
    )
  }
  return Icon
}

export const Swipe = /* @__PURE__ */ make(turnSwipe) // custom: parallel reply cards, distinct from Refresh/Restore
export const Back = /* @__PURE__ */ make(arrowLeft)
export const Warning = /* @__PURE__ */ make(triangleAlert)
export const Down = /* @__PURE__ */ make(arrowDown)
export const Insert = /* @__PURE__ */ make(cornerDownLeft)
export const Change = /* @__PURE__ */ make(arrowRight)
export const Check = /* @__PURE__ */ make(check)
export const Copy = /* @__PURE__ */ make(copy)
export const Send = /* @__PURE__ */ make(arrowUp)
export const Checkout = /* @__PURE__ */ make(gitCommit)
export const Trash = /* @__PURE__ */ make(trash)
export const Prev = /* @__PURE__ */ make(chevronLeft)
export const Up = /* @__PURE__ */ make(chevronUp)
export const Next = /* @__PURE__ */ make(chevronRight)
export const Status = /* @__PURE__ */ make(chartBar)
export const Die = /* @__PURE__ */ make(dice)
export const Tree = /* @__PURE__ */ make(storyFork) // custom: the Timeline — a story's horizontal branching, not a repo's
export const Probe = /* @__PURE__ */ make(promptProbe) // custom: the Inspector — looking into the request, not a terminal
export const Reword = /* @__PURE__ */ make(wand)
export const Polish = /* @__PURE__ */ make(sparkle) // the polished take of a turn's prose (take-switch.tsx)
export const Edit = /* @__PURE__ */ make(squarePen)
export const Bot = /* @__PURE__ */ make(bot)
export const Write = /* @__PURE__ */ make(feather) // direct prose & the narrator's raw take (chat-tools.tsx, inspector.tsx, take-switch.tsx)
export const Swatch = /* @__PURE__ */ make(swatchBook) // the play sheet: per-story writing pack, palette & outputs (shell.tsx, side-tools.tsx, card.tsx)
export const Clue = /* @__PURE__ */ make(search)
export const Read = /* @__PURE__ */ make(bookOpen) // lookup's read of entries (inspector.tsx)
export const Record = /* @__PURE__ */ make(notebook)
export const Aside = /* @__PURE__ */ make(curtains) // 小剧场 (readings.tsx Demand)
export const Plus = /* @__PURE__ */ make(plus) // one more of a list
export const Stop = /* @__PURE__ */ make(square)
export const Close = /* @__PURE__ */ make(x)
export const Settings = /* @__PURE__ */ make(settings)
export const Sidebar = /* @__PURE__ */ make(sidebar) // the sidebar's fold key (shell.tsx)
export const List = /* @__PURE__ */ make(menu) // the phone's drawer key
export const Dock = /* @__PURE__ */ make(panelRight) // a card's side dock as a drawer, under 72rem (shell.tsx)
export const Stage = /* @__PURE__ */ make(presentation) // back to a card's stage from the reader (frontend/stage-chrome.tsx)
export const Shade = /* @__PURE__ */ make(appearance) // the theme key on the system's side (theme.ts)
export const Sun = /* @__PURE__ */ make(sun) // the theme key pinned light
export const Moon = /* @__PURE__ */ make(moon) // the theme key pinned dark
export const Sliders = /* @__PURE__ */ make(sliders) // 通用 (settings.tsx general)
export const Plugs = /* @__PURE__ */ make(plug)
export const Model = /* @__PURE__ */ make(brain)
export const Workshop = /* @__PURE__ */ make(pencilRuler) // 制卡工坊: its list and a card's manuscript
export const Tag = /* @__PURE__ */ make(tag) // the player's filing words on a card (side.tsx)
export const Expand = /* @__PURE__ */ make(maximize) // a text well opened full size (controls.tsx Well)
export const Archive = /* @__PURE__ */ make(archive) // a card's story manager (side.tsx)
export const Card = /* @__PURE__ */ make(tavernCard) // custom: a card page's tab icon (shell.tsx)
export const Chat = /* @__PURE__ */ make(messageCircle) // the reader's tab icon (shell.tsx)
export const Chats = /* @__PURE__ */ make(messagesSquare) // the free-chat space (#352): its shelf entry, its tabs
export const Compare = /* @__PURE__ */ make(columns2) // a free chat's versions side by side (chat-compare.tsx)
export const Template = /* @__PURE__ */ make(braces)
export const Package = /* @__PURE__ */ make(pkg)
export const User = /* @__PURE__ */ make(user)
export const Minus = /* @__PURE__ */ make(minus)
export const Eye = /* @__PURE__ */ make(eye)
export const EyeOff = /* @__PURE__ */ make(eyeOff)
export const Sync = /* @__PURE__ */ make(cloudDownload) // a list fetched again from where it lives; not Swipe's new take
export const Refresh = /* @__PURE__ */ make(sync) // refresh / check for updates (general.tsx model names)
export const Restore = /* @__PURE__ */ make(rotateCcw) // a field back to its default
export const Caret = /* @__PURE__ */ make(chevronDown)
export const Fold = /* @__PURE__ */ make(chevronsUpDown)
export const Key = /* @__PURE__ */ make(key)
export const Lightning = /* @__PURE__ */ make(zap)
export const Import = /* @__PURE__ */ make(download) // into the tavern
export const Export = /* @__PURE__ */ make(upload) // out of the tavern
export const Star = /* @__PURE__ */ make(star) // a story the player keeps first
export const StarFill = /* @__PURE__ */ make(star, "fill")
export const Play = /* @__PURE__ */ make(play)
export const Pause = /* @__PURE__ */ make(pause)
export const SoundOn = /* @__PURE__ */ make(volume2)
export const SoundOff = /* @__PURE__ */ make(volumeX)
export const Stack = /* @__PURE__ */ make(layers)
export const Wrapped = /* @__PURE__ */ make(mail, "fill") // a template that wraps its story context into the delivery tool (#220): sealed in, as a letter
export const Tool = /* @__PURE__ */ make(wrench, "fill") // a template that delivers prose through tool calling without wrapping
export const Wrench = /* @__PURE__ */ make(wrench) // native tool-calling capability badge
export const Anchor = /* @__PURE__ */ make(anchor) // single-layer checkpoint anchor (#238)
export const Pin = /* @__PURE__ */ make(pin) // pin current working state as the new checkpoint anchor (#238)
export const More = /* @__PURE__ */ make(moreHorizontal)
export const Cube = /* @__PURE__ */ make(cube) // fallback model glyph (family.tsx)
export const Scales = /* @__PURE__ */ make(scale) // unconfigured decision driver glyph (family.tsx)
export const Issue = /* @__PURE__ */ make(bug) // feedback & issues link (general.tsx)
export const Attach = /* @__PURE__ */ make(paperclip) // a text file onto the line (composer)
export const TextFile = /* @__PURE__ */ make(fileText) // a text that rides with a line (text-cards.tsx)
export const QuoteMark = /* @__PURE__ */ make(quote) // a passage of a reply, taken along
export const Waiting = /* @__PURE__ */ make(clock) // the next line, waiting for the turn in flight
export const History = /* @__PURE__ */ make(history) // releases / changelog link (general.tsx); the chats gone before, beside the workshop (workshop-companion.tsx)
export const GitHub = /* @__PURE__ */ make(githubMark) // GitHub Octocat outline with tail-wag motion (general.tsx)
export const Palette = /* @__PURE__ */ make(palette) // 外观 / color theme (settings.tsx)
