// Cosmic Noir 02 — Arch Eclipse: Effect Tavern's architectural doorway framing a live interactive
// solar/lunar eclipse, tilted orbital ellipses, constellation sightlines, and five suspended plumb stars.
// Base vector generated via Rikyū (QuiverAI), decomposed into Anatomy sub-assemblies and rigged to HomeMechanism.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import { t } from "../i18n.ts"
import artworkRaw from "./noir-arch-eclipse.svg?raw"

const CX = 512
const CY = 480
const ECLIPSE_CX = 511.8
const ECLIPSE_CY = 383.0

// 04 Arch Eclipse: slow-breathing observatory singing-bowl drone + solemn suspended pendant bells
const SOUND: SoundProfile = {
  engine: "eclipse",
  filter: { baseHz: 4600, rangeHz: 900 },
  room: { wet: 0.48 },
}

const ExtraHairline = () => (
  <>
    <circle cx={ECLIPSE_CX} cy={ECLIPSE_CY} r="285" class="hl-belt hl-orbit-inner" stroke-dasharray="3 12" />
    <g class="hl-callout pr-detail-fine">
      <path d="M512 40V66 M244 794H94 M780 794H930" opacity="0.45" />
    </g>
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const noirArchEclipse: HomeFigure = {
  id: "noir-arch-eclipse",
  shape: "square",
  idleSpeed: 4.2,
  detentDeg: 12.0,
  sound: SOUND,
  frame: {
    viewBox: "-140 -140 1304 1304",
    cx: CX,
    cy: CY,
    r: 530,
    outerR: 586,
    cornerX: 590,
    cornerY: 590,
    axisX: [560, 632],
    axisY: [560, 632],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const corona = svg.querySelector<SVGGElement>("#nae-corona")
    const moon = svg.querySelector<SVGGElement>("#nae-moon")
    const orbits = svg.querySelector<SVGGElement>("#nae-orbits")
    const pendFL = svg.querySelector<SVGGElement>("#nae-pend-far-left")
    const pendML = svg.querySelector<SVGGElement>("#nae-pend-mid-left")
    const pendR = svg.querySelector<SVGGElement>("#nae-pend-right")
    const spill = svg.querySelector<SVGPathElement>("#nae-spill")
    const orbitInner = hairline.querySelector<SVGCircleElement>(".hl-orbit-inner")

    return {
      apply: (s, dirty) => {
        const rad = (s.theta * Math.PI) / 180

        // Live eclipse offset driven by pointer parallax + gentle celestial drift
        const ex = s.px * 38 + Math.cos(rad * 0.6) * 6
        const ey = s.py * 28 + Math.sin(rad * 0.6) * 5
        if (moon && (dirty("eX", ex, 0.04) || dirty("eY", ey, 0.04))) {
          moon.setAttribute("transform", `translate(${ex.toFixed(2)} ${ey.toFixed(2)})`)
        }

        // Subtle corona breathing with hover/focus iris
        const cScale = 1 + s.iris * 0.055 + Math.sin(rad * 0.9) * 0.012
        if (corona && dirty("cScale", cScale, 0.001)) {
          corona.setAttribute(
            "transform",
            `translate(${ECLIPSE_CX} ${ECLIPSE_CY}) scale(${cScale.toFixed(4)}) translate(${-ECLIPSE_CX} ${-ECLIPSE_CY})`,
          )
        }

        // Orbital ellipse gentle rock
        const oRot = Math.sin(rad * 0.5) * 4.5 + s.dial * 0.35
        if (orbits && dirty("oRot", oRot, 0.03)) {
          orbits.setAttribute("transform", `rotate(${oRot.toFixed(2)} ${ECLIPSE_CX} ${ECLIPSE_CY})`)
        }

        // Pendulum star sway from arch suspension points
        const fl = Math.sin(rad * 0.8 + 0.4) * 2.2 + s.px * 5.5
        if (pendFL && dirty("fl", fl, 0.03)) pendFL.setAttribute("transform", `rotate(${fl.toFixed(2)} 322 144)`)

        const ml = Math.sin(rad * 0.95 + 1.8) * 3.0 + s.px * 6.8
        if (pendML && dirty("ml", ml, 0.03)) pendML.setAttribute("transform", `rotate(${ml.toFixed(2)} 370 154)`)

        const pr = Math.sin(rad * 0.75 + 2.9) * 2.0 + s.px * 4.8
        if (pendR && dirty("pr", pr, 0.03)) pendR.setAttribute("transform", `rotate(${pr.toFixed(2)} 701 144)`)

        if (spill && dirty("spill", s.iris, 0.005)) {
          spill.style.opacity = (0.84 + s.iris * 0.16).toFixed(3)
        }

        const dash = (s.theta * 1.1) % 30
        if (orbitInner && dirty("dash", dash, 0.15)) {
          orbitInner.style.strokeDashoffset = dash.toFixed(1)
        }
      },
      readout: (s) => {
        const cov = Math.max(0, Math.min(100, Math.round(92 - Math.hypot(s.px, s.py) * 34)))
        return t("home.eclipseReadout", { coverage: cov, scale: (1 + s.iris * 0.35).toFixed(2) })
      },
    }
  },
}
