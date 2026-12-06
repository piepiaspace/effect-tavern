// Cosmic Noir 04 — Vinyl Cosmos: a midnight-jazz celestial turntable whose vinyl grooves are
// concentric star-orbits dotted with a crescent moon and sparkles, tracked by an architectural tonearm.
// Base vector generated via Rikyū (QuiverAI), decomposed into Anatomy sub-assemblies and rigged to HomeMechanism.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import { t } from "../i18n.ts"
import artworkRaw from "./noir-vinyl-cosmos.svg?raw"

const CX = 501
const CY = 515
const PIVOT_X = 890
const PIVOT_Y = 172

// 06 Vinyl Cosmos: authentic vinyl hiss/rumble/crackle + 74 BPM late-night Rhodes jazz progression
const SOUND: SoundProfile = {
  engine: "vinyl",
  filter: { baseHz: 4400, rangeHz: 850 },
  room: { wet: 0.42 },
}

const ExtraHairline = () => (
  <>
    <circle cx={CX} cy={CY} r="438" class="hl-belt hl-orbit-inner" stroke-dasharray="5 13" />
    <circle cx={PIVOT_X} cy={PIVOT_Y} r="108" class="hl-ring-faint pr-detail-fine" stroke-dasharray="3 9" />
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const noirVinylCosmos: HomeFigure = {
  id: "noir-vinyl-cosmos",
  shape: "square",
  idleSpeed: 10.0,
  detentDeg: 15.0,
  sound: SOUND,
  frame: {
    viewBox: "-140 -140 1304 1304",
    cx: CX,
    cy: CY,
    r: 528,
    outerR: 586,
    cornerX: 590,
    cornerY: 590,
    axisX: [560, 632],
    axisY: [560, 632],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const platter = svg.querySelector<SVGGElement>("#nvc-platter")
    const tonearm = svg.querySelector<SVGGElement>("#nvc-tonearm")
    const spark = svg.querySelector<SVGGElement>("#nvc-stylus-spark")
    const outerStars = svg.querySelector<SVGGElement>("#nvc-outer-stars")
    const orbitInner = hairline.querySelector<SVGCircleElement>(".hl-orbit-inner")

    return {
      apply: (s, dirty) => {
        // Smooth 33 1/3 RPM style continuous platter spin
        const spin = s.theta * 0.85
        if (platter && dirty("spin", spin, 0.04)) {
          platter.setAttribute("transform", `rotate(${spin.toFixed(2)} ${CX} ${CY})`)
        }

        // Tonearm tracks groove depth with hover/focus iris + pointer parallax
        const armAng = -s.iris * 4.2 + s.px * 6.5 + s.py * 2.2 + Math.sin(((s.theta * Math.PI) / 180) * 0.6) * 0.6
        if (tonearm && dirty("arm", armAng, 0.03)) {
          tonearm.setAttribute("transform", `rotate(${armAng.toFixed(2)} ${PIVOT_X} ${PIVOT_Y})`)
        }

        // Stylus spark gently breathes with typing velocity & iris
        const sc = 0.92 + s.iris * 0.24 + Math.min(0.22, Math.abs(s.vel) * 0.002)
        if (spark && dirty("spark", sc, 0.004)) {
          spark.setAttribute("transform", `translate(639.6 692.6) scale(${sc.toFixed(3)}) translate(-639.6 -692.6)`)
        }

        // Outer stars drift with pointer parallax
        const ox = s.px * 26
        const oy = s.py * 20
        if (outerStars && (dirty("oX", ox, 0.04) || dirty("oY", oy, 0.04))) {
          outerStars.setAttribute("transform", `translate(${ox.toFixed(2)} ${oy.toFixed(2)})`)
        }

        const dash = (s.theta * 1.3) % 36
        if (orbitInner && dirty("dash", dash, 0.15)) {
          orbitInner.style.strokeDashoffset = dash.toFixed(1)
        }
      },
      readout: (s) => {
        const rpm = (33.3 + Math.min(12, Math.abs(s.vel) * 0.04)).toFixed(1)
        const deg = (((s.theta * 0.85) % 360) + 360) % 360
        return t("home.vinylReadout", { rpm, angle: deg.toFixed(1).padStart(5, "0") })
      },
    }
  },
}
