// Each agent role's face: a flat print on a 240×300 sheet, in the crest inks of tokens.css. The overview shows the whole
// sheet; the roster and a role's head crop it to a square with `viewBox`, so every size reads as the same print. A card's
// role wears the plain card's.
import { Dynamic, type JSX } from "@solidjs/web"
import { createUniqueId } from "solid-js"
import { AUTHOR, NARRATOR, SWEEP, WORLDKEEPER } from "./agents.ts"

type Sheet = (p: { dots: string }) => JSX.Element

/** A moon over an open book. */
const Narrator: Sheet = (p) => (
  <>
    <rect width="240" height="196" fill="var(--crest-ink)" />
    <circle cx="150" cy="92" r="58" fill="var(--crest-ochre)" />
    <circle cx="172" cy="78" r="46" fill="var(--crest-ink)" />
    <rect x="0" y="36" width="64" height="124" fill={`url(#${p.dots})`} />
    <path d="M120 300 V214 C92 190 44 186 0 200 V300 Z" fill="var(--crest-brick)" />
    <path d="M120 300 V214 C148 190 196 186 240 200 V300 Z" fill="var(--crest-cobalt)" />
    <rect x="117" y="206" width="6" height="94" fill="var(--crest-cream)" />
  </>
)
/** A globe on its stand, ruled by its parallels. */
const Worldkeeper: Sheet = () => (
  <>
    <circle cx="120" cy="128" r="88" fill="var(--crest-cobalt)" />
    <path d="M120 40 A88 88 0 0 1 120 216 A44 88 0 0 0 120 40 Z" fill="var(--crest-ochre)" />
    <rect x="16" y="124" width="208" height="8" fill="var(--crest-cream)" />
    <rect x="32" y="78" width="176" height="4" fill="var(--crest-cream)" />
    <rect x="32" y="174" width="176" height="4" fill="var(--crest-cream)" />
    <rect x="112" y="216" width="16" height="36" fill="var(--crest-ink)" />
    <path d="M52 300 A68 48 0 0 1 188 300 Z" fill="var(--crest-brick)" />
  </>
)
/** A drawing board: the square, the compass's arc, the blocks laid. */
const Author: Sheet = (p) => (
  <>
    <rect x="0" y="0" width="112" height="112" fill="var(--crest-brick)" />
    <path d="M112 112 H240 V240 A128 128 0 0 1 112 112 Z" fill="var(--crest-ochre)" />
    <path d="M0 300 V132 L168 300 Z" fill="var(--crest-ink)" />
    <path d="M34 266 V214 L86 266 Z" fill="var(--crest-cream)" />
    <rect x="128" y="0" width="112" height="96" fill={`url(#${p.dots})`} />
    <circle cx="204" cy="272" r="16" fill="var(--crest-cobalt)" />
  </>
)
/** A broom's strokes over a clean floor. */
const Sweep: Sheet = () => (
  <>
    <g transform="rotate(-28 120 150)" fill="var(--crest-ochre)">
      <rect x="-80" y="82" width="400" height="18" />
      <rect x="-80" y="116" width="400" height="8" />
      <rect x="-80" y="140" width="400" height="4" />
      <rect x="-80" y="160" width="400" height="2" fill="var(--crest-ink)" />
    </g>
    <path d="M60 300 A60 60 0 0 1 180 300 Z" fill="var(--crest-ink)" />
    <circle cx="188" cy="58" r="12" fill="var(--crest-brick)" />
  </>
)
/** A playing card's lozenge. */
const Carded: Sheet = (p) => (
  <>
    <rect x="0" y="228" width="240" height="72" fill={`url(#${p.dots})`} />
    <path d="M120 40 L204 150 L120 260 L36 150 Z" fill="var(--crest-brick)" />
    <path d="M120 40 L204 150 H36 Z" fill="var(--crest-ink)" />
    <circle cx="120" cy="150" r="26" fill="var(--crest-cream)" />
  </>
)

/** Each sheet, and the square that keeps its subject when it shrinks to a tile. */
const CRESTS: Record<string, readonly [Sheet, string]> = {
  [NARRATOR]: [Narrator, "0 34 240 240"],
  [WORLDKEEPER]: [Worldkeeper, "10 20 220 220"],
  [AUTHOR]: [Author, "0 30 240 240"],
  [SWEEP]: [Sweep, "0 40 240 240"],
}
const CARDED = [Carded, "0 30 240 240"] as const

export const AgentCrest = (props: { id: string; square?: boolean }) => {
  const dots = `crest-${createUniqueId()}`
  const crest = () => CRESTS[props.id] ?? CARDED
  return (
    <svg
      class="agent-crest"
      viewBox={props.square ? crest()[1] : "0 0 240 300"}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <pattern id={dots} width="8" height="8" patternUnits="userSpaceOnUse">
          <circle cx="4" cy="4" r="1.8" fill="var(--crest-brick)" />
        </pattern>
      </defs>
      <rect width="240" height="300" fill="var(--crest-cream)" />
      <Dynamic component={crest()[0]} dots={dots} />
    </svg>
  )
}
