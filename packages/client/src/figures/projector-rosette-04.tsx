// Projector Rosette 04 figure definition: a vertical three-reel mechanical projector with coupled upper/lower
// five-spoke wheels, four-spoke center reel, engraved eight-blade iris, and film-transport tangent hairlines.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import artworkRaw from "./projector-rosette-04.svg?raw"

// Coupled gear ratios derived from physical wheel radii (center 151.5, upper 115, lower 126)
const UPPER_RATIO = -151.5 / 115
const LOWER_RATIO = -151.5 / 126

// 01 Mechanical Gears: oiled brass bearing brown-noise bed + warm brass/wood escapement tick-tock
const SOUND: SoundProfile = {
  engine: "gears",
  filter: { baseHz: 4600, rangeHz: 750 },
  room: { wet: 0.36 },
}

const ExtraHairline = () => (
  <>
    {/* Coupled film-transport tangent hairlines connecting upper, center, and lower reels */}
    <path
      class="hl-belt hl-belt-left"
      d="M236 142 C112 246 43 356 43 482 C43 614 112 742 225 846"
      stroke-dasharray="4 8"
    />
    <path
      class="hl-belt hl-belt-right"
      d="M450 142 C574 246 643 356 643 482 C643 614 574 742 461 846"
      stroke-dasharray="4 8"
    />
    {/* Side callout dimension lines */}
    <g class="hl-callout pr-detail-fine">
      <path d="M474 122H594" />
      <circle cx="598" cy="122" r="3" />
      <path d="M656 482H736" />
      <circle cx="740" cy="482" r="3" />
      <path d="M484 875H594" />
      <circle cx="598" cy="875" r="3" />
      <path d="M92 482H18" />
      <circle cx="14" cy="482" r="3" />
    </g>
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const projectorRosette04: HomeFigure = {
  id: "projector-rosette-04",
  shape: "tall",
  idleSpeed: 5.4,
  detentDeg: 7.5,
  sound: SOUND,
  frame: {
    viewBox: "-210 -24 1106 1072",
    cx: 343,
    cy: 482,
    r: 356,
    outerR: 416,
    cornerX: 478,
    cornerY: 448,
    axisX: [405, 471],
    axisY: [464, 492],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const upperWheel = svg.querySelector<SVGGElement>("#upper-five-spoke-wheel")
    const centerReel = svg.querySelector<SVGGElement>("#four-spoke-center-reel")
    const lowerWheel = svg.querySelector<SVGGElement>("#lower-five-spoke-wheel")
    const dialMarks = svg.querySelector<SVGGElement>("#dial-division-marks")
    const brandDial = svg.querySelector<SVGGElement>("#pr4-brand-dial")
    const brandCenterHub = svg.querySelector<SVGGElement>("#pr4-brand-center-hub")
    const irisBlades = svg.querySelector<SVGGElement>("#engraved-iris-blades")
    const filmLeft = hairline.querySelector<SVGPathElement>(".hl-belt-left")
    const filmRight = hairline.querySelector<SVGPathElement>(".hl-belt-right")

    return {
      apply: (s, dirty) => {
        if (upperWheel) upperWheel.setAttribute("transform", `rotate(${(s.theta * UPPER_RATIO).toFixed(2)} 343 122)`)
        if (centerReel) centerReel.setAttribute("transform", `rotate(${s.theta.toFixed(2)} 343 482)`)
        if (brandCenterHub) brandCenterHub.setAttribute("transform", `rotate(${s.theta.toFixed(2)} 343 482)`)
        if (lowerWheel) lowerWheel.setAttribute("transform", `rotate(${(s.theta * LOWER_RATIO).toFixed(2)} 343 875)`)

        if (dirty("dial", s.dial, 0.03)) {
          const rot = `rotate(${s.dial.toFixed(2)} 343 482)`
          if (dialMarks) dialMarks.setAttribute("transform", rot)
          if (brandDial) brandDial.setAttribute("transform", rot)
        }
        const aperture = s.iris + Math.hypot(s.px, s.py) * 0.35
        if (irisBlades && dirty("iris", aperture, 0.002)) {
          const sc = 1 + aperture * 0.032
          const rot = aperture * 11 + s.py * 6
          irisBlades.setAttribute(
            "transform",
            `translate(343 482) rotate(${rot.toFixed(2)}) scale(${sc.toFixed(4)}) translate(-343 -482)`,
          )
        }
        const dash = (s.theta * 2.2) % 36
        if (dirty("dash", dash, 0.15)) {
          if (filmLeft) filmLeft.style.strokeDashoffset = dash.toFixed(1)
          if (filmRight) filmRight.style.strokeDashoffset = (-dash).toFixed(1)
        }
      },
    }
  },
}
