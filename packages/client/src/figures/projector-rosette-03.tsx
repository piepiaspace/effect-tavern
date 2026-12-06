// Projector Rosette 03 figure definition: an expressive linocut kinetic wheel with six sweeping outer tread blades,
// eccentrically offset engraved five-aperture wheel face, graduated minute-mark mask, and concentric central hub.
import { svgArtwork, type HomeFigure } from "../home-figure.tsx"
import type { SoundProfile } from "../home-sound.ts"
import artworkRaw from "./projector-rosette-03.svg?raw"

// 02 Mechanical Aperture: dual-band oiled lens-barrel friction whisper + calm damped shutter settle
const SOUND: SoundProfile = {
  engine: "aperture",
  filter: { baseHz: 4400, rangeHz: 850 },
  room: { wet: 0.34 },
}

const ExtraHairline = () => (
  <>
    {/* Eccentric kinetic orbit ring around the inner wheel hub (577, 483) */}
    <circle cx="577" cy="483" r="362" class="hl-belt pr3-wheel-orbit" stroke-dasharray="5 9" />
    {/* Eccentricity callout marking the offset between outer tread center (512, 508) and wheel center (577, 483) */}
    <g class="hl-callout pr-detail-fine">
      <path d="M512 508L577 483 M882 292L970 240 M158 758L74 808" />
      <circle cx="512" cy="508" r="3.2" />
      <circle cx="577" cy="483" r="3.2" />
      <circle cx="973" cy="238" r="3" />
      <circle cx="71" cy="810" r="3" />
    </g>
  </>
)

const Artwork = svgArtwork(artworkRaw)

export const projectorRosette03: HomeFigure = {
  id: "projector-rosette-03",
  shape: "square",
  idleSpeed: 6.2,
  detentDeg: 8,
  sound: SOUND,
  frame: {
    viewBox: "-190 -162 1400 1348",
    cx: 512,
    cy: 508,
    r: 522,
    outerR: 578,
    cornerX: 590,
    cornerY: 570,
    axisX: [548, 622],
    axisY: [548, 618],
  },
  ExtraHairline,
  Artwork,
  createRig: (svg, hairline) => {
    const wheel = svg.querySelector<SVGGElement>("#wheel-and-hub")
    const tread = svg.querySelector<SVGGElement>("#swept-tire-tread")
    const dialMarks = svg.querySelector<SVGGElement>("#pr3-dial-marks")
    const hubRings = svg.querySelector<SVGGElement>("#pr3-hub-rings")
    const wheelOrbit = hairline.querySelector<SVGCircleElement>(".pr3-wheel-orbit")

    return {
      apply: (s, dirty) => {
        if (wheel) wheel.setAttribute("transform", `rotate(${s.theta.toFixed(2)} 577 483)`)

        if (dialMarks && dirty("dial", s.dial, 0.03)) {
          dialMarks.setAttribute("transform", `rotate(${(-s.dial * 0.9).toFixed(2)} 577 483)`)
        }

        const treadFlex = s.iris + s.vel * 0.008 + s.py * 0.45
        if (tread && dirty("tread", treadFlex, 0.002)) {
          const rot = -treadFlex * 7.5
          const sc = 1 + (s.iris + Math.hypot(s.px, s.py) * 0.25) * 0.026
          tread.setAttribute(
            "transform",
            `translate(512 508) rotate(${rot.toFixed(2)}) scale(${sc.toFixed(4)}) translate(-512 -508)`,
          )
        }

        const hubOpen = s.iris + Math.hypot(s.px, s.py) * 0.3
        if (hubRings && dirty("iris", hubOpen, 0.002)) {
          const sc = 1 + hubOpen * 0.032
          hubRings.setAttribute("transform", `translate(576 487) scale(${sc.toFixed(4)}) translate(-576 -487)`)
        }

        const dash = (s.theta * 2.1) % 42
        if (wheelOrbit && dirty("dash", dash, 0.15)) {
          wheelOrbit.style.strokeDashoffset = (-dash).toFixed(1)
        }
      },
    }
  },
}
