// Pure geometry, precomputed SVG ticks, and 9-fold symmetric blade path math for SHUTTER-02 (#183).
export const BLADE_COUNT = 9
export const BLADE_STEP_DEG = 360 / BLADE_COUNT
const IRIS_R_OUT = 76
const PORT_COUNT = 12
const PORT_R = 110.5
const ARC_R = 168
export const RAIL_R = 153
export const ANG_L_OPEN = 8
export const ANG_L_CLOSED = 78
export const ANG_C_MIN = -172
export const ANG_C_MAX = -102
export const DT = 1 / 120

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
export const mod = (a: number, n: number) => ((a % n) + n) % n
const deg2rad = (d: number) => (d * Math.PI) / 180
export const shortestDelta = (from: number, to: number) => mod(to - from + 180, 360) - 180
export const polar = (r: number, deg: number): [number, number] => {
  const a = deg2rad(deg)
  return [r * Math.cos(a), r * Math.sin(a)]
}

export const KNURLS = Array.from({ length: 72 }, (_, i) => {
  const a = deg2rad(i * 5 - 90)
  return {
    x1: (123.5 * Math.cos(a)).toFixed(2),
    y1: (123.5 * Math.sin(a)).toFixed(2),
    x2: (126.5 * Math.cos(a)).toFixed(2),
    y2: (126.5 * Math.sin(a)).toFixed(2),
  }
})

export const VERNIERS = Array.from({ length: 96 }, (_, i) => i)
  .filter((i) => i % 24 !== 0)
  .map((i) => {
    const a = deg2rad(i * (360 / 96) - 90)
    const major = i % 6 === 0
    const r1 = major ? 85.5 : 87.2
    return {
      x1: (r1 * Math.cos(a)).toFixed(2),
      y1: (r1 * Math.sin(a)).toFixed(2),
      x2: (92 * Math.cos(a)).toFixed(2),
      y2: (92 * Math.sin(a)).toFixed(2),
      w: major ? 1.55 : 0.95,
      op: major ? 0.9 : 0.62,
    }
  })

export const PORTS = Array.from({ length: PORT_COUNT }, (_, i) => {
  const hue = i * (360 / PORT_COUNT)
  const a = deg2rad(hue - 90)
  return { hue, x: (PORT_R * Math.cos(a)).toFixed(2), y: (PORT_R * Math.sin(a)).toFixed(2) }
})

const arcPath = (r: number, a1: number, a2: number) => {
  const [x1, y1] = polar(r, a1)
  const [x2, y2] = polar(r, a2)
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
}
const arcTicks = (a1: number, a2: number) =>
  Array.from({ length: 25 }, (_, i) => {
    const ang = a1 + ((a2 - a1) * i) / 24
    const major = i % 4 === 0
    const [x1, y1] = polar(ARC_R - (major ? 7 : 3.8), ang)
    const [x2, y2] = polar(ARC_R, ang)
    return {
      x1: x1.toFixed(2),
      y1: y1.toFixed(2),
      x2: x2.toFixed(2),
      y2: y2.toFixed(2),
      w: major ? 1.35 : 0.8,
      op: major ? 0.88 : 0.45,
    }
  })

export const LIGHT_SCALE_D = arcPath(ARC_R, ANG_L_OPEN, ANG_L_CLOSED)
export const LIGHT_RAIL_D = arcPath(RAIL_R, ANG_L_OPEN, ANG_L_CLOSED)
export const LIGHT_TICKS = arcTicks(ANG_L_OPEN, ANG_L_CLOSED)
export const [LIGHT_OPEN_X, LIGHT_OPEN_Y] = polar(ARC_R + 11, ANG_L_OPEN)
export const [LIGHT_CLOSED_X, LIGHT_CLOSED_Y] = polar(ARC_R + 11, ANG_L_CLOSED)

export const CHROMA_SCALE_D = arcPath(ARC_R, ANG_C_MIN, ANG_C_MAX)
export const CHROMA_RAIL_D = arcPath(RAIL_R, ANG_C_MIN, ANG_C_MAX)
export const CHROMA_TICKS = arcTicks(ANG_C_MIN, ANG_C_MAX)
export const [CHROMA_MIN_X, CHROMA_MIN_Y] = polar(ARC_R + 11, ANG_C_MIN)
export const [CHROMA_MAX_X, CHROMA_MAX_Y] = polar(ARC_R + 11, ANG_C_MAX)

export const computeIrisFrame = (irisT: number) => {
  const t = clamp(irisT, 0, 1)
  const rIn = 54 - t * 46
  const twist = 28 + t * 52
  const rotOffset = -18 + t * 34
  const rCtrl = rIn * 0.42 + IRIS_R_OUT * 0.58
  const aCtrl = twist * 0.44
  const [p0x, p0y] = polar(rIn, 0)
  const [c0x, c0y] = polar(rCtrl, aCtrl)
  const [q0x, q0y] = polar(IRIS_R_OUT, twist)
  const [p1x, p1y] = polar(rIn, BLADE_STEP_DEG)
  const [c1x, c1y] = polar(rCtrl, aCtrl + BLADE_STEP_DEG)
  const [q1x, q1y] = polar(IRIS_R_OUT, twist + BLADE_STEP_DEG)
  const bodyD = `M ${p0x.toFixed(2)} ${p0y.toFixed(2)} Q ${c0x.toFixed(2)} ${c0y.toFixed(2)} ${q0x.toFixed(2)} ${q0y.toFixed(2)} A ${IRIS_R_OUT} ${IRIS_R_OUT} 0 0 1 ${q1x.toFixed(2)} ${q1y.toFixed(2)} Q ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${p1x.toFixed(2)} ${p1y.toFixed(2)} L ${p0x.toFixed(2)} ${p0y.toFixed(2)} Z`
  const edgeD = `M ${p0x.toFixed(2)} ${p0y.toFixed(2)} Q ${c0x.toFixed(2)} ${c0y.toFixed(2)} ${q0x.toFixed(2)} ${q0y.toFixed(2)}`
  const [ch0x, ch0y] = polar(rIn + 3.5, 5.5)
  const [chCx, chCy] = polar(rCtrl + 1.5, aCtrl + 5.5)
  const [ch1x, ch1y] = polar(IRIS_R_OUT - 3.5, twist + 4.5)
  const chamferD = `M ${ch0x.toFixed(2)} ${ch0y.toFixed(2)} Q ${chCx.toFixed(2)} ${chCy.toFixed(2)} ${ch1x.toFixed(2)} ${ch1y.toFixed(2)}`
  const [pinX, pinY] = polar(64.5, twist + 17)
  return { rotOffset, bodyD, edgeD, chamferD, pinX: pinX.toFixed(2), pinY: pinY.toFixed(2) }
}
