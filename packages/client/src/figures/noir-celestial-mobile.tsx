// Cosmic Noir 03 — Celestial Mobile: a Calder-inspired kinetic astronomical sculpture with
// hierarchical coupled-pendulum physics (main balance arm → crescent/Saturn/vermilion sub-branches).
// Base vector generated via Rikyū (QuiverAI), decomposed into Anatomy sub-assemblies and rigged to HomeMechanism.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import { t } from "../i18n.ts"
import artworkRaw from "./noir-celestial-mobile.svg?raw"

const CX = 512
const CY = 490
const ARM_PX = 513.4
const ARM_PY = 156.0

// 05 Celestial Mobile: soft breeze + ethereal C3/G3 pad + polyphony-capped Cmaj9 modal wind chimes
const SOUND: SoundProfile = {
  engine: "chime",
  filter: { baseHz: 5000, rangeHz: 950 },
  room: { wet: 0.46 },
}

const ExtraHairline = () => (
  <>
    <circle cx={CX} cy={CY} r="506" class="hl-belt hl-orbit-inner" stroke-dasharray="2 16" />
    <g class="hl-callout pr-detail-fine">
      <path d="M513.4 -40V0" opacity="0.55" />
    </g>
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const noirCelestialMobile: HomeFigure = {
  id: "noir-celestial-mobile",
  shape: "square",
  idleSpeed: 5.0,
  detentDeg: 18.0,
  sound: SOUND,
  frame: {
    viewBox: "-140 -120 1304 1264",
    cx: CX,
    cy: CY,
    r: 540,
    outerR: 596,
    cornerX: 592,
    cornerY: 576,
    axisX: [568, 636],
    axisY: [556, 620],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const mainArm = svg.querySelector<SVGGElement>("#ncm-main-arm")
    const leftBranch = svg.querySelector<SVGGElement>("#ncm-left-branch")
    const centerBranch = svg.querySelector<SVGGElement>("#ncm-center-branch")
    const saturnRing = svg.querySelector<SVGGElement>("#ncm-saturn-ring")
    const centerStar = svg.querySelector<SVGGElement>("#ncm-center-star")
    const rightBranch = svg.querySelector<SVGGElement>("#ncm-right-branch")
    const rightSub = svg.querySelector<SVGGElement>("#ncm-right-sub")
    const orbitInner = hairline.querySelector<SVGCircleElement>(".hl-orbit-inner")

    return {
      apply: (s, dirty) => {
        const rad = (s.theta * Math.PI) / 180
        const breeze = Math.min(4.5, Math.abs(s.vel) * 0.03)

        // Primary Calder balance beam tilt
        const mainTilt = Math.sin(rad * 0.7) * 3.0 + s.px * 9.5 + Math.sin(rad * 1.9) * breeze
        if (mainArm && dirty("main", mainTilt, 0.03)) {
          mainArm.setAttribute("transform", `rotate(${mainTilt.toFixed(2)} ${ARM_PX} ${ARM_PY})`)
        }

        // Coupled gravity-restoring counter-sway on each suspended branch
        const leftSway = -mainTilt * 0.72 + Math.sin(rad * 0.9 + 1.1) * 3.6 + s.py * 4.5
        if (leftBranch && dirty("left", leftSway, 0.03)) {
          leftBranch.setAttribute("transform", `rotate(${leftSway.toFixed(2)} 181.3 171.2)`)
        }

        const centerSway = -mainTilt * 0.52 + Math.sin(rad * 0.65 + 2.3) * 2.1
        if (centerBranch && dirty("center", centerSway, 0.03)) {
          centerBranch.setAttribute("transform", `rotate(${centerSway.toFixed(2)} 513.4 156.4)`)
        }

        const ringTilt = s.py * 8.5 + Math.sin(rad * 1.1) * 1.8
        if (saturnRing && dirty("ring", ringTilt, 0.03)) {
          saturnRing.setAttribute("transform", `rotate(${ringTilt.toFixed(2)} 513 475)`)
        }

        const starSway = Math.sin(rad * 1.15 + 0.5) * 4.2 - s.px * 6.5
        if (centerStar && dirty("star", starSway, 0.03)) {
          centerStar.setAttribute("transform", `rotate(${starSway.toFixed(2)} 513 629.9)`)
        }

        const rightSway = -mainTilt * 0.68 + Math.sin(rad * 0.8 + 0.4) * 3.2
        if (rightBranch && dirty("right", rightSway, 0.03)) {
          rightBranch.setAttribute("transform", `rotate(${rightSway.toFixed(2)} 776.2 220.5)`)
        }

        const subSway = Math.sin(rad * 1.2 + 1.7) * 5.0 + s.px * 7.5 + s.py * 4.2
        if (rightSub && dirty("sub", subSway, 0.03)) {
          rightSub.setAttribute("transform", `rotate(${subSway.toFixed(2)} 776.3 484.2)`)
        }

        const dash = (s.theta * 0.9) % 36
        if (orbitInner && dirty("dash", dash, 0.15)) {
          orbitInner.style.strokeDashoffset = dash.toFixed(1)
        }
      },
      readout: (s) => {
        const tilt = (Math.sin(((s.theta * Math.PI) / 180) * 0.7) * 3.0 + s.px * 9.5).toFixed(1)
        return t("home.tiltReadout", {
          angle: tilt.startsWith("-") ? tilt : `+${tilt}`,
          scale: (1 + s.iris * 0.3).toFixed(2),
        })
      },
    }
  },
}
