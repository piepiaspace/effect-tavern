// Each agent role's face: a flat print in the crest inks of tokens.css. A sheet's subject stands on 240×300, and the print
// runs on past it on every side, with more to see to the left and the right: a poster shows its subject whole and as much
// of the rest as the poster is wide or tall, so no shape of it cuts or stretches anything. The roster and a role's head
// crop the subject to a square, so every size reads as the same print. A card's role wears the plain card's.
import { Dynamic, type JSX } from "@solidjs/web"
import { createUniqueId } from "solid-js"
import { AUTHOR, NARRATOR, SWEEP, WORLDKEEPER } from "./agents.ts"

type Sheet = (p: { dots: string; rule: string }) => JSX.Element

/** A moon over an open book, whose leaves run out to both sides. */
const Narrator: Sheet = (p) => (
  <>
    <rect x="-900" y="-900" width="2040" height="1096" fill="var(--crest-ink)" />
    <circle cx="150" cy="92" r="58" fill="var(--crest-ochre)" />
    <circle cx="172" cy="78" r="46" fill="var(--crest-ink)" />
    <rect x="-896" y="36" width="960" height="124" fill={`url(#${p.dots})`} />
    <circle cx="264" cy="50" r="5" fill="var(--crest-cream)" />
    <circle cx="318" cy="118" r="3" fill="var(--crest-cream)" />
    <circle cx="374" cy="76" r="8" fill="var(--crest-brick)" />
    <circle cx="430" cy="34" r="4" fill="var(--crest-cream)" />
    <path d="M120 1200 V214 C92 190 44 186 0 200 C-64 220 -150 226 -900 226 V1200 Z" fill="var(--crest-brick)" />
    <path d="M120 1200 V214 C148 190 196 186 240 200 C304 220 390 226 1140 226 V1200 Z" fill="var(--crest-cobalt)" />
    <rect x="117" y="206" width="6" height="994" fill="var(--crest-cream)" />
  </>
)
/** A globe on its stand, ruled by its parallels, among the books of a shelf. */
const Worldkeeper: Sheet = (p) => (
  <>
    <circle cx="120" cy="128" r="88" fill="var(--crest-cobalt)" />
    <path d="M120 40 A88 88 0 0 1 120 216 A44 88 0 0 0 120 40 Z" fill="var(--crest-ochre)" />
    <rect x="16" y="124" width="208" height="8" fill="var(--crest-cream)" />
    <rect x="32" y="78" width="176" height="4" fill="var(--crest-cream)" />
    <rect x="32" y="174" width="176" height="4" fill="var(--crest-cream)" />
    <rect x="112" y="216" width="16" height="36" fill="var(--crest-ink)" />
    <path d="M52 1200 V300 A68 48 0 0 1 188 300 V1200 Z" fill="var(--crest-brick)" />
    <rect x="-50" y="132" width="34" height="1068" fill="var(--crest-ink)" />
    <rect x="-50" y="156" width="34" height="6" fill="var(--crest-cream)" />
    <rect x="-88" y="84" width="34" height="1116" fill="var(--crest-ochre)" />
    <rect x="-130" y="168" width="38" height="1032" fill="var(--crest-cobalt)" />
    <rect x="-184" y="60" width="48" height="1140" fill={`url(#${p.dots})`} />
    <rect x="-900" y="112" width="708" height="1088" fill="var(--crest-brick)" />
    <rect x="256" y="164" width="28" height="1036" fill="var(--crest-ochre)" />
    <rect x="288" y="100" width="40" height="1100" fill="var(--crest-brick)" />
    <rect x="288" y="124" width="40" height="6" fill="var(--crest-cream)" />
    <rect x="288" y="136" width="40" height="6" fill="var(--crest-cream)" />
    <rect x="332" y="140" width="38" height="1060" fill="var(--crest-ink)" />
    <rect x="374" y="72" width="48" height="1128" fill="var(--crest-cobalt)" />
    <rect x="426" y="128" width="714" height="1072" fill="var(--crest-ink)" />
  </>
)
/** A drawing board: the square, the compass's arc, the rule and the blocks laid. */
const Author: Sheet = (p) => (
  <>
    <rect x="-900" y="-900" width="1012" height="1012" fill="var(--crest-brick)" />
    <circle cx="-32" cy="62" r="22" fill="none" stroke="var(--crest-cream)" stroke-width="6" />
    <path d="M112 112 H368 A128 128 0 0 1 112 112 Z" fill="var(--crest-ochre)" />
    <path d="M-900 1200 V132 H0 L240 372 L1068 1200 Z" fill="var(--crest-ink)" />
    <path d="M34 266 V214 L86 266 Z" fill="var(--crest-cream)" />
    <rect x="-896" y="132" width="888" height="17" fill={`url(#${p.rule})`} />
    <rect x="128" y="-896" width="1012" height="992" fill={`url(#${p.dots})`} />
    <circle cx="204" cy="272" r="16" fill="var(--crest-cobalt)" />
    <rect x="336" y="208" width="804" height="992" fill="var(--crest-cobalt)" />
  </>
)
/** A broom's strokes over a clean floor, and the dust before them. */
const Sweep: Sheet = (p) => (
  <>
    <g transform="rotate(-28 120 150)" fill="var(--crest-ochre)">
      <rect x="-900" y="82" width="2040" height="18" />
      <rect x="-900" y="116" width="2040" height="8" />
      <rect x="-900" y="140" width="2040" height="4" />
      <rect x="-900" y="160" width="2040" height="2" fill="var(--crest-ink)" />
    </g>
    <rect x="248" y="220" width="892" height="980" fill={`url(#${p.dots})`} />
    <path d="M60 1200 V300 A60 60 0 0 1 180 300 V1200 Z" fill="var(--crest-ink)" />
    <path d="M-52 1200 V292 A40 40 0 0 1 28 292 V1200 Z" fill="var(--crest-cobalt)" />
    <circle cx="188" cy="58" r="12" fill="var(--crest-brick)" />
    <circle cx="-24" cy="84" r="20" fill="var(--crest-brick)" />
    <circle cx="-54" cy="136" r="7" fill="var(--crest-ink)" />
    <circle cx="-112" cy="64" r="5" fill="var(--crest-cobalt)" />
    <circle cx="272" cy="150" r="14" fill="var(--crest-cobalt)" />
  </>
)
/** A picture on the wall between two others: hills under a sun, in a frame. */
const Illustrator: Sheet = (p) => (
  <>
    <rect x="-900" y="-900" width="2040" height="1160" fill="var(--crest-ochre)" />
    <rect x="-896" y="268" width="2032" height="932" fill={`url(#${p.dots})`} />
    <rect x="20" y="44" width="200" height="180" fill="var(--crest-ink)" />
    <rect x="34" y="58" width="172" height="152" fill="var(--crest-cream)" />
    <circle cx="154" cy="102" r="24" fill="var(--crest-brick)" />
    <path d="M34 210 V166 L84 112 L134 166 L158 142 L206 190 V210 Z" fill="var(--crest-cobalt)" />
    <rect x="-900" y="70" width="868" height="128" fill="var(--crest-cobalt)" />
    <rect x="-900" y="84" width="854" height="100" fill="var(--crest-cream)" />
    <circle cx="-98" cy="134" r="28" fill="var(--crest-ink)" />
    <rect x="272" y="70" width="868" height="128" fill="var(--crest-brick)" />
    <rect x="286" y="84" width="854" height="100" fill="var(--crest-cream)" />
    <path d="M286 184 L336 108 L386 184 Z" fill="var(--crest-ink)" />
  </>
)
/** A horn turned to the room, and what it says going out in rings. */
const Voice: Sheet = (p) => (
  <>
    <rect x="-900" y="-900" width="2040" height="2100" fill="var(--crest-cobalt)" />
    <g fill="none" stroke="var(--crest-cream)" stroke-width="6">
      <circle cx="64" cy="140" r="132" />
      <circle cx="64" cy="140" r="176" />
      <circle cx="64" cy="140" r="220" />
      <circle cx="64" cy="140" r="264" />
      <circle cx="64" cy="140" r="308" />
    </g>
    <rect x="-900" y="-900" width="964" height="2100" fill="var(--crest-brick)" />
    <path d="M36 118 L156 48 V232 L36 162 Z" fill="var(--crest-ochre)" />
    <ellipse cx="156" cy="140" rx="24" ry="92" fill="var(--crest-ink)" />
    <circle cx="156" cy="140" r="12" fill="var(--crest-cream)" />
    <rect x="-900" y="126" width="944" height="28" fill="var(--crest-ink)" />
    <rect x="-900" y="250" width="2040" height="950" fill="var(--crest-ink)" />
    <rect x="-896" y="260" width="2032" height="940" fill={`url(#${p.dots})`} />
  </>
)
/** A playing card's lozenge, one of a row. */
const Carded: Sheet = (p) => (
  <>
    <rect x="-896" y="228" width="2032" height="972" fill={`url(#${p.dots})`} />
    <path d="M120 40 L204 150 L120 260 L36 150 Z" fill="var(--crest-brick)" />
    <path d="M120 40 L204 150 H36 Z" fill="var(--crest-ink)" />
    <circle cx="120" cy="150" r="26" fill="var(--crest-cream)" />
    <path d="M-88 40 L-4 150 L-88 260 L-172 150 Z" fill="var(--crest-ochre)" />
    <path d="M-88 40 L-4 150 H-172 Z" fill="var(--crest-ink)" />
    <path d="M328 40 L412 150 L328 260 L244 150 Z" fill="var(--crest-cobalt)" />
    <path d="M328 40 L412 150 H244 Z" fill="var(--crest-ink)" />
  </>
)

/** Each sheet, the part of it a poster always shows, and the square that keeps its subject when it shrinks to a tile. */
const CRESTS: Record<string, readonly [Sheet, poster: string, square: string]> = {
  [NARRATOR]: [Narrator, "0 14 240 240", "0 34 240 240"],
  [WORLDKEEPER]: [Worldkeeper, "0 20 240 260", "10 20 220 220"],
  [AUTHOR]: [Author, "0 28 240 264", "0 30 240 240"],
  [SWEEP]: [Sweep, "0 24 240 264", "0 40 240 240"],
  "companion:illustrator": [Illustrator, "0 16 240 264", "6 20 228 228"],
  "companion:voice": [Voice, "0 16 240 264", "10 30 220 220"],
}
const CARDED = [Carded, "0 20 240 264", "0 30 240 240"] as const

export const AgentCrest = (props: { id: string; square?: boolean }) => {
  const at = createUniqueId()
  const dots = `crest-dots-${at}`
  const rule = `crest-rule-${at}`
  const crest = () => CRESTS[props.id] ?? CARDED
  return (
    <svg class="agent-crest" viewBox={crest()[props.square ? 2 : 1]} aria-hidden="true">
      <defs>
        <pattern id={dots} width="8" height="8" patternUnits="userSpaceOnUse">
          <circle cx="4" cy="4" r="1.8" fill="var(--crest-brick)" />
        </pattern>
        <pattern id={rule} width="40" height="20" y="132" patternUnits="userSpaceOnUse">
          <path d="M1 0 V16 M9 0 V8 M17 0 V8 M25 0 V8 M33 0 V8" stroke="var(--crest-cream)" stroke-width="2" />
        </pattern>
      </defs>
      <rect x="-900" y="-900" width="2040" height="2100" fill="var(--crest-cream)" />
      <Dynamic component={crest()[0]} dots={dots} rule={rule} />
    </svg>
  )
}
