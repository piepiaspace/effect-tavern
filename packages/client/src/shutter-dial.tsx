// Presentational SVG dial for SHUTTER-02 Classic Radial (#183), separated from physics/primitive wiring to stay compact.
import {
  THEME_CHROMA_MAX,
  THEME_L_RANGE,
  type OklchSeed,
  type ThemeMode,
  type ThemeRole,
} from "@effect-tavern/runtime/src/theme.ts"
import { type JSX } from "@solidjs/web"
import { For } from "solid-js"
import {
  CHROMA_MAX_X,
  CHROMA_MAX_Y,
  CHROMA_MIN_X,
  CHROMA_MIN_Y,
  CHROMA_RAIL_D,
  CHROMA_SCALE_D,
  CHROMA_TICKS,
  clamp,
  KNURLS,
  LIGHT_CLOSED_X,
  LIGHT_CLOSED_Y,
  LIGHT_OPEN_X,
  LIGHT_OPEN_Y,
  LIGHT_RAIL_D,
  LIGHT_SCALE_D,
  LIGHT_TICKS,
  PORTS,
  shortestDelta,
  VERNIERS,
} from "./shutter-geometry.ts"
import { seedToHex } from "./theme-engine.ts"

export interface BladeRef {
  g: SVGGElement | undefined
  body: SVGPathElement | undefined
  chamfer: SVGPathElement | undefined
  edge: SVGPathElement | undefined
  pin: SVGCircleElement | undefined
}

const CORNERS: readonly [number, number][] = [
  [-174, -174],
  [174, -174],
  [-174, 174],
  [174, 174],
]

export const ShutterThumb = (props: { stroke: string; centerStroke: string }) => (
  <g filter="url(#shutter-thumb-shadow)">
    <rect
      class="shutter-thumb-body"
      x="-7"
      y="-13.5"
      width="14"
      height="27"
      rx="7"
      fill="var(--surface-2)"
      stroke={props.stroke}
      stroke-width="1.6"
    />
    <line x1="-3.2" y1="-3.5" x2="3.2" y2="-3.5" stroke="var(--ink-3)" stroke-width="1.15" stroke-linecap="round" />
    <line x1="-3.8" y1="0" x2="3.8" y2="0" stroke={props.centerStroke} stroke-width="1.45" stroke-linecap="round" />
    <line x1="-3.2" y1="3.5" x2="3.2" y2="3.5" stroke="var(--ink-3)" stroke-width="1.15" stroke-linecap="round" />
  </g>
)

export const ShutterDial = (props: {
  seed: OklchSeed
  mode: ThemeMode
  role: ThemeRole
  bladeRefs: BladeRef[]
  svgRef: (el: SVGSVGElement) => void
  irisRef: (el: SVGGElement) => void
  onPickPort: (e: PointerEvent, hue: number) => void
  onArcDown: (e: PointerEvent, kind: "light" | "chroma") => void
  renderHue: (body: JSX.Element) => JSX.Element
  renderLightThumb: () => JSX.Element
  renderChromaThumb: () => JSX.Element
}) => {
  const hex = () => seedToHex(props.seed)
  const vividHex = () =>
    seedToHex({ l: clamp(props.seed.l, 0.35, 0.78), c: THEME_CHROMA_MAX[props.role], h: props.seed.h })
  const neutralHex = () => seedToHex({ l: clamp(props.seed.l, 0.35, 0.78), c: 0, h: props.seed.h })
  const lightHiHex = () => seedToHex({ l: THEME_L_RANGE[props.mode][props.role][1], c: props.seed.c, h: props.seed.h })
  const lightLoHex = () => seedToHex({ l: THEME_L_RANGE[props.mode][props.role][0], c: props.seed.c, h: props.seed.h })

  return (
    <svg ref={props.svgRef} class="shutter-svg" viewBox="-215 -215 430 430">
      <defs>
        <clipPath id="shutter-iris-clip">
          <circle cx="0" cy="0" r="75" />
        </clipPath>
        <radialGradient id="shutter-core-velvet" cx="38%" cy="34%" r="72%">
          <stop offset="0%" stop-color="var(--surface-3)" stop-opacity="0.18" />
          <stop offset="68%" stop-color="var(--ink)" stop-opacity="0" />
          <stop offset="100%" stop-color="var(--ink)" stop-opacity="0.22" />
        </radialGradient>
        <filter id="shutter-thumb-shadow" x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow dx="0" dy="1.8" stdDeviation="2.2" flood-color="var(--ink)" flood-opacity="0.24" />
        </filter>
        <linearGradient id="shutter-chroma-grad" gradientUnits="userSpaceOnUse" x1="-151" y1="-21" x2="-32" y2="-150">
          <stop offset="0%" stop-color={neutralHex()} />
          <stop offset="100%" stop-color={vividHex()} />
        </linearGradient>
        <linearGradient id="shutter-light-grad" gradientUnits="userSpaceOnUse" x1="151" y1="21" x2="32" y2="150">
          <stop offset="0%" stop-color={lightHiHex()} />
          <stop offset="100%" stop-color={lightLoHex()} />
        </linearGradient>
      </defs>

      <g class="shutter-blueprint" fill="none" pointer-events="none">
        <For each={CORNERS}>
          {(pt) => (
            <g stroke="var(--brand)" stroke-width="1" transform={`translate(${pt[0]} ${pt[1]})`}>
              <line x1="-16" y1="0" x2="-5" y2="0" />
              <line x1="5" y1="0" x2="16" y2="0" />
              <line x1="0" y1="-16" x2="0" y2="-5" />
              <line x1="0" y1="5" x2="0" y2="16" />
              <circle cx="0" cy="0" r="2.2" fill="var(--brand)" stroke="none" />
            </g>
          )}
        </For>
        <path d="M 16 -170 A 171 171 0 0 1 170 -16" stroke="var(--brand)" stroke-width="1" stroke-dasharray="2.5 4" />
        <path d="M -16 170 A 171 171 0 0 1 -170 16" stroke="var(--brand)" stroke-width="1" stroke-dasharray="2.5 4" />
        <g stroke="var(--brand)" stroke-width="0.9" stroke-dasharray="2.5 3.5">
          <line x1="99" y1="-99" x2="131" y2="-131" />
          <line x1="-99" y1="99" x2="-131" y2="131" />
        </g>
        <g fill="var(--brand)">
          <path d="M 131 -139 Q 131 -131 139 -131 Q 131 -131 131 -123 Q 131 -131 123 -131 Q 131 -131 131 -139 Z" />
          <path d="M -131 123 Q -131 131 -123 131 Q -131 131 -131 139 Q -131 131 -139 131 Q -131 131 -131 123 Z" />
          <path d="M 0 -173 Q 0 -161 10 -161 Q 0 -161 0 -149 Q 0 -161 -10 -161 Q 0 -161 0 -173 Z" />
          <path d="M 0 149 Q 0 161 10 161 Q 0 161 0 173 Q 0 161 -10 161 Q 0 161 0 149 Z" />
          <path d="M -173 0 Q -161 0 -161 -10 Q -161 0 -149 0 Q -161 0 -161 10 Q -161 0 -173 0 Z" />
          <path d="M 149 0 Q 161 0 161 -10 Q 161 0 173 0 Q 161 0 161 10 Q 161 0 149 0 Z" />
        </g>
        <g stroke="var(--brand)" stroke-width="1">
          <line x1="0" y1="-182" x2="0" y2="-194" />
          <line x1="0" y1="182" x2="0" y2="194" />
          <line x1="-182" y1="0" x2="-194" y2="0" />
          <line x1="182" y1="0" x2="194" y2="0" />
        </g>
      </g>

      <g pointer-events="none">
        <circle cx="0" cy="0" r="133" fill="var(--surface-1)" />
        <g fill="none" stroke="var(--ink)" stroke-width="7.2">
          <path d="M 6 -134.5 A 134.5 134.5 0 0 1 134.5 -6" />
          <path d="M 134.5 6 A 134.5 134.5 0 0 1 6 134.5" />
          <path d="M -6 134.5 A 134.5 134.5 0 0 1 -134.5 6" />
          <path d="M -134.5 -6 A 134.5 134.5 0 0 1 -6 -134.5" />
        </g>
        <g fill="var(--ink)">
          <rect x="-2.2" y="-138" width="4.4" height="7.5" />
          <rect x="-2.2" y="130.5" width="4.4" height="7.5" />
          <rect x="-138" y="-2.2" width="7.5" height="4.4" />
          <rect x="130.5" y="-2.2" width="7.5" height="4.4" />
        </g>
        <circle cx="0" cy="0" r="127" fill="none" stroke="var(--ink)" stroke-width="1.4" />
      </g>

      {props.renderHue(
        <>
          <circle cx="0" cy="0" r="110" fill="none" stroke="transparent" stroke-width="34" />
          <g stroke="var(--ink)" opacity="0.28">
            <For each={KNURLS}>{(k) => <line x1={k.x1} y1={k.y1} x2={k.x2} y2={k.y2} stroke-width="1" />}</For>
          </g>
          <For each={PORTS}>
            {(port) => {
              const activePort = () => Math.abs(shortestDelta(props.seed.h, port.hue)) < 15
              const fill = () =>
                seedToHex({
                  l: props.seed.l,
                  c: props.role === "brand" ? Math.max(props.seed.c, 0.1) : Math.max(props.seed.c, 0.028),
                  h: port.hue,
                })
              return (
                <g
                  class="shutter-port"
                  transform={`translate(${port.x} ${port.y})`}
                  onPointerDown={(e) => props.onPickPort(e, port.hue)}
                >
                  <circle
                    class="shutter-port-ring"
                    r="12"
                    fill="var(--surface-1)"
                    stroke={activePort() ? "var(--brand)" : "var(--ink)"}
                    stroke-width={activePort() ? "2.1" : "1.35"}
                  />
                  <circle r="8.5" fill={fill()} stroke="var(--ink)" stroke-width="1.25" />
                </g>
              )
            }}
          </For>
          <g transform="translate(0 -127)" filter="url(#shutter-thumb-shadow)">
            <rect
              class="shutter-lug"
              x="-10"
              y="-4.5"
              width="20"
              height="9"
              rx="4.5"
              fill="var(--surface-2)"
              stroke="var(--ink)"
              stroke-width="1.4"
            />
            <line x1="-4" y1="-2" x2="-4" y2="2" stroke="var(--ink-3)" stroke-width="1.1" stroke-linecap="round" />
            <line x1="0" y1="-2.4" x2="0" y2="2.4" stroke="var(--brand)" stroke-width="1.2" stroke-linecap="round" />
            <line x1="4" y1="-2" x2="4" y2="2" stroke="var(--ink-3)" stroke-width="1.1" stroke-linecap="round" />
          </g>
        </>,
      )}
      <polygon points="0,-138.5 -4,-145 4,-145" fill="var(--brand)" pointer-events="none" />

      <g pointer-events="none">
        <circle cx="0" cy="0" r="95" fill="none" stroke="var(--ink)" stroke-width="2.6" />
        <g stroke="var(--ink)">
          <For each={VERNIERS}>
            {(v) => <line x1={v.x1} y1={v.y1} x2={v.x2} y2={v.y2} stroke-width={v.w} opacity={v.op} />}
          </For>
        </g>
        <g fill="var(--ink)">
          <rect x="-2.1" y="-92.5" width="4.2" height="7.5" />
          <rect x="-2.1" y="85" width="4.2" height="7.5" />
          <rect x="-92.5" y="-2.1" width="7.5" height="4.2" />
          <rect x="85" y="-2.1" width="7.5" height="4.2" />
        </g>
      </g>

      <g clip-path="url(#shutter-iris-clip)" pointer-events="none">
        <circle cx="0" cy="0" r="75" fill={hex()} />
        <circle cx="0" cy="0" r="75" fill="url(#shutter-core-velvet)" />
        <g stroke="var(--surface-2)" stroke-opacity="0.24" stroke-width="0.7" fill="none">
          <circle cx="0" cy="0" r="22" stroke-dasharray="2 3" />
          <line x1="-6" y1="0" x2="6" y2="0" />
          <line x1="0" y1="-6" x2="0" y2="6" />
        </g>
        <g ref={props.irisRef}>
          <For each={props.bladeRefs}>
            {(b) => (
              <g ref={(el) => (b.g = el)}>
                <path ref={(el) => (b.body = el)} class="shutter-blade-body" />
                <path ref={(el) => (b.chamfer = el)} class="shutter-blade-chamfer" fill="none" />
                <path
                  ref={(el) => (b.edge = el)}
                  fill="none"
                  stroke="var(--brand)"
                  stroke-width="1.65"
                  stroke-linecap="round"
                />
                <circle ref={(el) => (b.pin = el)} r="2.3" class="shutter-blade-pin" />
              </g>
            )}
          </For>
        </g>
      </g>
      <circle cx="0" cy="0" r="76" fill="none" stroke="var(--brand)" stroke-width="2.4" pointer-events="none" />

      <g>
        <g pointer-events="none">
          <path d={LIGHT_SCALE_D} fill="none" stroke="var(--brand)" stroke-width="1.05" opacity="0.72" />
          <For each={LIGHT_TICKS}>
            {(tk) => (
              <line
                x1={tk.x1}
                y1={tk.y1}
                x2={tk.x2}
                y2={tk.y2}
                stroke="var(--brand)"
                stroke-width={tk.w}
                opacity={tk.op}
              />
            )}
          </For>
          <circle cx={LIGHT_OPEN_X} cy={LIGHT_OPEN_Y} r="3.6" fill="none" stroke="var(--brand)" stroke-width="1.35" />
          <circle cx={LIGHT_CLOSED_X} cy={LIGHT_CLOSED_Y} r="3.6" fill="var(--brand)" />
        </g>
        <path d={LIGHT_RAIL_D} fill="none" stroke="var(--alpha-2)" stroke-width="6.5" stroke-linecap="round" />
        <path d={LIGHT_RAIL_D} fill="none" stroke="url(#shutter-light-grad)" stroke-width="4" stroke-linecap="round" />
        <path
          class="shutter-lever"
          data-swipe="own"
          d={LIGHT_RAIL_D}
          fill="none"
          stroke="transparent"
          stroke-width="34"
          stroke-linecap="round"
          onPointerDown={(e) => props.onArcDown(e, "light")}
        />
        {props.renderLightThumb()}
      </g>

      <g>
        <g pointer-events="none">
          <path d={CHROMA_SCALE_D} fill="none" stroke="var(--ink-3)" stroke-width="1.05" opacity="0.72" />
          <For each={CHROMA_TICKS}>
            {(tk) => (
              <line
                x1={tk.x1}
                y1={tk.y1}
                x2={tk.x2}
                y2={tk.y2}
                stroke="var(--ink-3)"
                stroke-width={tk.w}
                opacity={tk.op}
              />
            )}
          </For>
          <circle cx={CHROMA_MIN_X} cy={CHROMA_MIN_Y} r="3.4" fill="none" stroke="var(--ink-3)" stroke-width="1.3" />
          <circle cx={CHROMA_MAX_X} cy={CHROMA_MAX_Y} r="4.1" fill={vividHex()} />
        </g>
        <path d={CHROMA_RAIL_D} fill="none" stroke="var(--alpha-2)" stroke-width="6.5" stroke-linecap="round" />
        <path
          d={CHROMA_RAIL_D}
          fill="none"
          stroke="url(#shutter-chroma-grad)"
          stroke-width="4"
          stroke-linecap="round"
        />
        <path
          class="shutter-lever"
          data-swipe="own"
          d={CHROMA_RAIL_D}
          fill="none"
          stroke="transparent"
          stroke-width="34"
          stroke-linecap="round"
          onPointerDown={(e) => props.onArcDown(e, "chroma")}
        />
        {props.renderChromaThumb()}
      </g>
    </svg>
  )
}
