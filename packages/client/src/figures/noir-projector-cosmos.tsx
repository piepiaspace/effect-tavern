// Cosmic Noir 01 — Projector Cosmos: a vintage silhouette projector casting a diagonal cosmic beam
// holding a half-lit ringed planet, an eclipsed vermilion companion moon, and plumb-line stars.
// Base vector generated via Rikyū (QuiverAI), decomposed into Anatomy sub-assemblies and rigged to HomeMechanism.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import { t } from "../i18n.ts"
import artworkRaw from "./noir-projector-cosmos.svg?raw"

const CX = 512
const CY = 512
const REEL_TOP_CX = 159.2
const REEL_TOP_CY = 570.7
const REEL_BOT_CX = 98.4
const REEL_BOT_CY = 687.5
const PLANET_CX = 691
const PLANET_CY = 529

// 03 16mm Film Projector: 58Hz warm motor hum + gate air hiss + steady 14.5fps celluloid shutter pulse
const SOUND: SoundProfile = {
  engine: "projector",
  filter: { baseHz: 4200, rangeHz: 800 },
  room: { wet: 0.36 },
}

const ExtraHairline = () => (
  <>
    <circle cx={PLANET_CX} cy={PLANET_CY} r="360" class="hl-belt hl-orbit-inner" stroke-dasharray="4 14" />
    <g class="hl-callout pr-detail-fine">
      <path d="M322 652L975 57 M336 664L975 808" opacity="0.35" />
    </g>
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const noirProjectorCosmos: HomeFigure = {
  id: "noir-projector-cosmos",
  shape: "square",
  idleSpeed: 6.5,
  detentDeg: 15.0,
  sound: SOUND,
  frame: {
    viewBox: "-140 -140 1304 1304",
    cx: CX,
    cy: CY,
    r: 545,
    outerR: 600,
    cornerX: 590,
    cornerY: 590,
    axisX: [570, 636],
    axisY: [570, 636],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const reelTop = svg.querySelector<SVGGElement>("#npc-reel-top")
    const reelBot = svg.querySelector<SVGGElement>("#npc-reel-bot")
    const lensGlow = svg.querySelector<SVGGElement>("#npc-lens-glow")
    const planet = svg.querySelector<SVGGElement>("#npc-planet")
    const moon = svg.querySelector<SVGGElement>("#npc-moon")
    const stars = svg.querySelector<SVGGElement>("#npc-stars")
    const plumbL = svg.querySelector<SVGGElement>("#npc-plumb-left")
    const plumbR = svg.querySelector<SVGGElement>("#npc-plumb-right")
    const orbitInner = hairline.querySelector<SVGCircleElement>(".hl-orbit-inner")

    return {
      apply: (s, dirty) => {
        const topAng = s.theta * 1.6
        if (reelTop && dirty("reelTop", topAng, 0.05)) {
          reelTop.setAttribute("transform", `rotate(${topAng.toFixed(2)} ${REEL_TOP_CX} ${REEL_TOP_CY})`)
        }

        const botAng = s.theta * 2.15
        if (reelBot && dirty("reelBot", botAng, 0.05)) {
          reelBot.setAttribute("transform", `rotate(${botAng.toFixed(2)} ${REEL_BOT_CX} ${REEL_BOT_CY})`)
        }

        const rad = (s.theta * Math.PI) / 180
        const px = s.px * 22
        const py = s.py * 16
        const pRock = Math.sin(rad * 0.7) * 2.2 + s.dial * 0.35
        if (planet && (dirty("pX", px, 0.04) || dirty("pY", py, 0.04) || dirty("pR", pRock, 0.03))) {
          planet.setAttribute(
            "transform",
            `translate(${px.toFixed(2)} ${py.toFixed(2)}) rotate(${pRock.toFixed(2)} ${PLANET_CX} ${PLANET_CY})`,
          )
        }

        const mx = s.px * 32 + Math.cos(rad * 0.9) * 8
        const my = s.py * 24 + Math.sin(rad * 0.9) * 6
        if (moon && (dirty("mX", mx, 0.04) || dirty("mY", my, 0.04))) {
          moon.setAttribute("transform", `translate(${mx.toFixed(2)} ${my.toFixed(2)})`)
        }

        const sx = s.px * 12
        const sy = s.py * 9
        if (stars && (dirty("sX", sx, 0.04) || dirty("sY", sy, 0.04))) {
          stars.setAttribute("transform", `translate(${sx.toFixed(2)} ${sy.toFixed(2)})`)
        }

        const swayL = Math.sin(rad * 0.8 + 0.6) * 2.4 + s.px * 6.5
        if (plumbL && dirty("plumbL", swayL, 0.03)) {
          plumbL.setAttribute("transform", `rotate(${swayL.toFixed(2)} 528 352)`)
        }

        const swayR = Math.sin(rad * 0.65 + 2.1) * 1.6 + s.px * 4.5
        if (plumbR && dirty("plumbR", swayR, 0.03)) {
          plumbR.setAttribute("transform", `rotate(${swayR.toFixed(2)} 920 93)`)
        }

        if (lensGlow && dirty("iris", s.iris, 0.005)) {
          lensGlow.style.opacity = (0.82 + s.iris * 0.18).toFixed(3)
        }

        const dash = (s.theta * 1.4) % 36
        if (orbitInner && dirty("dash", dash, 0.15)) {
          orbitInner.style.strokeDashoffset = dash.toFixed(1)
        }
      },
      readout: (s) => {
        const deg = (((Math.round(s.theta) % 360) + 360) % 360).toString().padStart(3, "0")
        return t("home.reelReadout", { angle: deg, scale: (1 + s.iris * 0.4).toFixed(2) })
      },
    }
  },
}
