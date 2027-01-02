// Live streaming Prose in a real browser: formatted paragraphs, headings, and blockquotes keep stable parent and
// committed prefix inline DOM nodes across streaming frames so active user text selection and `.prose-in` blur-in
// animations stay intact, while `{{hole}}` marks and safe link filtering match static Prose output.
import { render } from "@solidjs/web"
import { createSignal, flush } from "solid-js"
import { Prose } from "../src/prose.tsx"
import "../src/app.css"
import { runBrowserFixture } from "./fixture-runner.ts"

runBrowserFixture(async ({ check }) => {
  const root = document.getElementById("root")!
  const host = document.createElement("div")
  host.style.cssText = "width: 480px; display: flex; flex-direction: column; gap: 12px; padding: 16px;"
  root.appendChild(host)

  // 1. Streaming formatted paragraph: parent <p>, committed inline spans, selection preservation, holes, safe links
  const [paraText, setParaText] = createSignal("")
  const [paraOpen, setParaOpen] = createSignal(true)
  const disposePara = render(() => <Prose text={paraText()} open={paraOpen()} />, host)
  flush()

  const PARA_FULL =
    "She whispered _quietly_ about **“the old road”**她 and checked `cache_key` with ~~old~~ [notes](https://example.com/a_b) for {{hero}} and [bad](javascript:alert(1)) as rain fell."

  let pEl: HTMLParagraphElement | null = null
  let emEl: HTMLElement | null = null
  let strongEl: HTMLElement | null = null
  let codeEl: HTMLElement | null = null
  let delEl: HTMLElement | null = null
  let linkEl: HTMLAnchorElement | null = null
  let pStable = true
  let emStable = true
  let strongStable = true
  let codeStable = true
  let delStable = true
  let linkStable = true
  let blurred = false
  let selectionPreserved = false

  for (let i = 4; i < PARA_FULL.length + 4; i += 4) {
    const slice = PARA_FULL.slice(0, Math.min(i, PARA_FULL.length))
    setParaText(slice)
    flush()

    const curP = host.querySelector("p")
    const curEm = host.querySelector("em")
    const curStrong = host.querySelector("strong")
    const curCode = host.querySelector("code")
    const curDel = host.querySelector("del")
    const curLink = host.querySelector("a")

    // Once plain prose transitions to formatted prose (after `_quietly_ `), <p> and committed spans must stay stable.
    if (!pEl && curEm && slice.includes("_quietly_ ")) {
      pEl = curP
      emEl = curEm
      // Select text inside the committed <em> span and verify selection survives subsequent streaming frames.
      const sel = window.getSelection()!
      const range = document.createRange()
      range.selectNodeContents(curEm)
      sel.removeAllRanges()
      sel.addRange(range)
    } else if (pEl) {
      if (curP !== pEl) pStable = false
      if (curEm !== emEl) emStable = false
      const sel = window.getSelection()
      if (sel && sel.toString() === "quietly" && emEl?.contains(sel.anchorNode)) {
        selectionPreserved = true
      } else if (selectionPreserved) {
        selectionPreserved = false
      }
    }

    if (!strongEl && curStrong && slice.includes("**“the old road”**她 ")) {
      strongEl = curStrong
    } else if (strongEl && curStrong !== strongEl) {
      strongStable = false
    }

    if (!codeEl && curCode && slice.includes("`cache_key` ")) {
      codeEl = curCode
    } else if (codeEl && curCode !== codeEl) {
      codeStable = false
    }

    if (!delEl && curDel && slice.includes("~~old~~ ")) {
      delEl = curDel
    } else if (delEl && curDel !== delEl) {
      delStable = false
    }

    if (!linkEl && curLink && slice.includes("(https://example.com/a_b) ")) {
      linkEl = curLink
    } else if (linkEl && curLink !== linkEl) {
      linkStable = false
    }

    blurred ||= !!host.querySelector(".prose-in")
  }

  setParaOpen(false)
  flush()

  check(pStable && !!pEl, "formatted streaming paragraph keeps stable <p> DOM identity")
  check(emStable && emEl?.textContent === "quietly", "committed <em> retains strict DOM identity across frames")
  check(
    strongStable && strongEl?.textContent === "“the old road”",
    "committed <strong> retains strict DOM identity across frames",
  )
  check(codeStable && codeEl?.textContent === "cache_key", "committed <code> retains strict DOM identity")
  check(delStable && delEl?.textContent === "old", "committed <del> retains strict DOM identity")
  check(
    linkStable && linkEl?.getAttribute("href") === "https://example.com/a_b",
    "committed <a> retains strict DOM identity",
  )
  check(selectionPreserved, "active user text selection on committed span survives streaming frames")
  check(blurred, "newly streamed formatted characters animate with .prose-in")
  check(host.querySelector("mark.hole")?.textContent === "{{hero}}", "{{hole}} marks render in live formatted prose")
  check(host.querySelectorAll("a").length === 1, "unsafe javascript: link is filtered out and not rendered as <a>")

  disposePara()
  host.replaceChildren()

  // 2. Streaming heading and multi-paragraph blockquote
  const [richText, setRichText] = createSignal("")
  const [richOpen, setRichOpen] = createSignal(true)
  const disposeRich = render(() => <Prose text={richText()} open={richOpen()} />, host)
  flush()

  const HEADING_AND_QUOTE =
    "## Chapter **One** and _Two_ Begins\n\n> First **quoted** line with _emphasis_ here\n> Second line with `code` inside\n>\n> Trailing paragraph with __strong__ ending."

  let h2El: HTMLHeadingElement | null = null
  let h2Strong: HTMLElement | null = null
  let bqEl: HTMLElement | null = null
  let bqFirstP: HTMLParagraphElement | null = null
  let bqFirstStrong: HTMLElement | null = null
  let h2Stable = true
  let h2StrongStable = true
  let bqStable = true
  let bqFirstPStable = true
  let bqFirstStrongStable = true

  for (let i = 4; i < HEADING_AND_QUOTE.length + 4; i += 4) {
    const slice = HEADING_AND_QUOTE.slice(0, Math.min(i, HEADING_AND_QUOTE.length))
    setRichText(slice)
    flush()

    const curH2 = host.querySelector("h2")
    const curH2Strong = curH2?.querySelector("strong") ?? null
    if (!h2El && curH2 && curH2Strong && slice.includes("**One** ")) {
      h2El = curH2
      h2Strong = curH2Strong
    } else if (h2El) {
      if (curH2 !== h2El) h2Stable = false
      if (curH2Strong !== h2Strong) h2StrongStable = false
    }

    const curBq = host.querySelector("blockquote")
    const curBqPs = curBq ? [...curBq.querySelectorAll("p")] : []
    const curBqStrong = curBqPs[0]?.querySelector("strong") ?? null
    if (!bqEl && curBq && curBqPs[0] && curBqStrong && slice.includes("**quoted** ")) {
      bqEl = curBq
      bqFirstP = curBqPs[0]
      bqFirstStrong = curBqStrong
    } else if (bqEl) {
      if (curBq !== bqEl) bqStable = false
      if (curBqPs[0] !== bqFirstP) bqFirstPStable = false
      if (curBqStrong !== bqFirstStrong) bqFirstStrongStable = false
    }
  }

  setRichOpen(false)
  flush()

  check(h2Stable && !!h2El, "streaming heading keeps stable <h2> DOM identity")
  check(h2StrongStable && h2Strong?.textContent === "One", "streaming heading keeps committed <strong> identity")
  check(bqStable && !!bqEl, "streaming blockquote keeps stable <blockquote> DOM identity")
  check(bqFirstPStable && !!bqFirstP, "streaming blockquote keeps committed first <p> DOM identity")
  check(
    bqFirstStrongStable && bqFirstStrong?.textContent === "quoted",
    "streaming blockquote keeps committed <strong> DOM identity across lines and paragraphs",
  )

  disposeRich()
  host.remove()
})
