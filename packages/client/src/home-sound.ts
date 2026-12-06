// Steady-state Web Audio soundscape engine for Home (home-mechanism.tsx & home.tsx).
// Three-layer architecture: continuous ambient bed (~70%), lookahead-scheduled micro-events (~30%),
// and a unified warm room master bus (dry/wet 1.65s procedural ConvolverNode -> Lowpass -> WaveShaper ->
// safety DynamicsCompressor). Slew-limited `setEnergy`/`setWarmth` modulation never interrupts rhythm.
// Zero external assets; 0% CPU when muted, paused, or hidden. On small phone/tablet speakers (`SMALL_SPEAKER`),
// the bus high-passes below 260 Hz (24 dB/oct) and applies makeup gain into the compressor.

export type SoundEngine = "gears" | "aperture" | "projector" | "eclipse" | "chime" | "vinyl"

export interface SoundProfile {
  readonly engine: SoundEngine
  readonly filter: { readonly baseHz: number; readonly rangeHz: number }
  readonly room: { readonly wet: number }
}

export const DEFAULT_SOUND_PROFILE: SoundProfile = {
  engine: "gears",
  filter: { baseHz: 4600, rangeHz: 750 },
  room: { wet: 0.38 },
}

export interface MechanicalSound {
  enabled(): boolean
  state(): AudioContextState | "uninitialized"
  setEnabled(on: boolean): void
  setProfile(profile: SoundProfile): void
  setEnergy(energy: number): void
  setWarmth(x: number): void
  iris(opening: boolean): void
  detent(kind: "hover" | "click" | "engage"): void
  suspend(): void
  resume(): void
  dispose(): void
}

const MIN_GAIN = 0.0001
const NOISE_SEC = 4
const ROOM_IR_SEC = 1.65
const MASTER_GAIN = 0.68
const SMALL_SPEAKER = { highpassHz: 260, makeup: 5 } as const
const GESTURES = ["pointerup", "touchend", "click", "keydown"] as const

const smallSpeaker = () =>
  typeof window !== "undefined" && !!window.matchMedia?.("(hover: none) and (pointer: coarse)").matches
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : lo))
const clampFreq = (c: AudioContext, hz: number) => clamp(hz, 20, (c.sampleRate || 44100) * 0.45)
const safeTime = (t: number) => Math.max(0, Number.isFinite(t) ? t : 0)
const jitter = (lo = 0.9, span = 0.2) => lo + Math.random() * span

const fillStereo = (c: AudioContext, sec: number, fill: (d: Float32Array, len: number) => void): AudioBuffer => {
  const sr = c.sampleRate || 44100
  const len = Math.max(1, Math.floor(sr * sec))
  const buf = c.createBuffer(2, len, sr)
  for (let ch = 0; ch < 2; ch++) fill(buf.getChannelData(ch), len)
  return buf
}

const createNoiseBuffers = (c: AudioContext) => ({
  brown: fillStereo(c, NOISE_SEC, (d, len) => {
    let last = 0
    for (let i = 0; i < len; i++) {
      last = (last + 0.025 * (Math.random() * 2 - 1)) / 1.025
      d[i] = clamp(last * 3.2, -1, 1)
    }
  }),
  pink: fillStereo(c, NOISE_SEC, (d, len) => {
    let b0 = 0
    let b1 = 0
    let b2 = 0
    let b3 = 0
    let b4 = 0
    let b5 = 0
    let b6 = 0
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1
      b0 = 0.99886 * b0 + w * 0.0555179
      b1 = 0.99332 * b1 + w * 0.0750759
      b2 = 0.969 * b2 + w * 0.153852
      b3 = 0.8665 * b3 + w * 0.3104856
      b4 = 0.55 * b4 + w * 0.5329522
      b5 = -0.7616 * b5 - w * 0.016898
      d[i] = clamp((b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.055, -1, 1)
      b6 = w * 0.115926
    }
  }),
})

const createWarmRoomIR = (c: AudioContext) =>
  fillStereo(c, ROOM_IR_SEC, (d, len) => {
    let lp = 0
    for (let i = 0; i < len; i++) {
      const t = i / len
      const coeff = 0.18 + 0.55 * t
      lp = lp * coeff + (Math.random() * 2 - 1) * Math.pow(1 - t, 2.7) * (1 - coeff)
      d[i] = lp * 0.65
    }
  })

const makeWarmSaturationCurve = () => {
  const n = 512
  const curve = new Float32Array(n)
  const norm = Math.tanh(1.35)
  for (let i = 0; i < n; i++) curve[i] = Math.tanh(((i * 2) / n - 1) * 1.35) / norm
  return curve
}

/** iOS (WebKit's `navigator.audioSession`): `playback` sounds through the ring/silent switch; `ambient` gives way. */
const session = (type: "playback" | "ambient") => {
  if (typeof navigator === "undefined") return
  const { audioSession } = navigator as Navigator & { audioSession?: { type: string } }
  try {
    if (audioSession && audioSession.type !== type) audioSession.type = type
  } catch {}
}

// Composable Web Audio node & voice helpers
const wire = (...nodes: AudioNode[]) => {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1])
}

const makeGain = (c: AudioContext, value: number, dest?: AudioNode): GainNode => {
  const g = c.createGain()
  g.gain.value = value
  if (dest) g.connect(dest)
  return g
}

const makeFilter = (c: AudioContext, type: BiquadFilterType, freq?: number, q?: number, dest?: AudioNode) => {
  const f = c.createBiquadFilter()
  f.type = type
  if (freq !== undefined) f.frequency.value = clampFreq(c, freq)
  if (q !== undefined) f.Q.value = q
  if (dest) f.connect(dest)
  return f
}

const envGain = (c: AudioContext, t: number, peak: number, atk: number, dec: number, dest: AudioNode) => {
  const g = c.createGain()
  g.gain.setValueAtTime(MIN_GAIN, t)
  g.gain.linearRampToValueAtTime(peak, t + atk)
  g.gain.exponentialRampToValueAtTime(MIN_GAIN, t + dec)
  g.connect(dest)
  return g
}

type NoiseSpec = readonly [freq: number, q: number, peak: number, atk: number, dec: number, dur: number, offMax: number]
type OscSpec = readonly [type: OscillatorType, freq: number, peak: number, atk: number, dec: number]
type OscExtra = { endFreq?: number; endAt?: number; stopAt?: number; lpf?: number }

const playNoise = (ag: AudioGraph, buf: "brown" | "pink", t: number, s: NoiseSpec) => {
  const src = ag.ctx.createBufferSource()
  src.buffer = ag[buf]
  wire(src, makeFilter(ag.ctx, "bandpass", s[0], s[1]), envGain(ag.ctx, t, s[2], s[3], s[4], ag.sceneBus))
  src.start(t, Math.random() * s[6], s[5])
}

const playOsc = (c: AudioContext, t: number, dest: AudioNode, s: OscSpec, extra?: OscExtra) => {
  const osc = c.createOscillator()
  osc.type = s[0]
  osc.frequency.setValueAtTime(clampFreq(c, s[1]), t)
  if (extra?.endFreq !== undefined && extra.endAt !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(clampFreq(c, extra.endFreq), t + extra.endAt)
  }
  const g = envGain(c, t, s[2], s[3], s[4], dest)
  if (extra?.lpf !== undefined) wire(osc, makeFilter(c, "lowpass", extra.lpf), g)
  else osc.connect(g)
  osc.start(t)
  osc.stop(t + (extra?.stopAt ?? s[4] + 0.05))
}

// Musical palettes & scene modulation tables
const BELLS = {
  pendant: {
    notes: [293.66, 440.0, 587.33, 659.25, 739.99, 880.0],
    partials: [
      [0.5, 0.032, 3.1],
      [1.0, 0.068, 2.8],
      [2.0, 0.018, 1.3],
      [2.756, 0.008, 0.65],
    ],
    atk: 0.024,
    lpf: 2200,
    max: 3,
    hold: 1500,
  },
  chime: {
    notes: [523.25, 587.33, 659.25, 783.99, 880.0, 987.77, 1174.66],
    partials: [
      [1.0, 0.09, 2.7],
      [2.756, 0.02, 0.92],
      [5.404, 0.005, 0.34],
    ],
    atk: 0.018,
    lpf: 2900,
    max: 4,
    hold: 1200,
  },
} as const

const JAZZ_CHORDS = [
  { bass: 73.42, notes: [261.63, 329.63, 349.23, 440.0] }, // Dm9
  { bass: 98.0, notes: [246.94, 329.63, 349.23, 440.0] }, // G13
  { bass: 65.41, notes: [246.94, 293.66, 329.63, 392.0] }, // Cmaj9
  { bass: 110.0, notes: [220.0, 277.18, 311.13, 392.0] }, // A7b13
] as const

const BED_MOD: Record<SoundEngine, readonly [base: number, energy: number, warmth: number]> = {
  gears: [185, 210, 35],
  aperture: [360, 380, 80],
  projector: [780, 520, 120],
  eclipse: [340, 880, 160],
  chime: [440, 460, 90],
  vinyl: [1550, 850, 220],
}

interface AudioGraph {
  ctx: AudioContext
  sceneBus: GainNode
  wetGain: GainNode
  masterLPF: BiquadFilterNode
  masterGain: GainNode
  brown: AudioBuffer
  pink: AudioBuffer
}

interface ActiveBed {
  engine: SoundEngine
  gain: GainNode
  filter: BiquadFilterNode | null
  filter2: BiquadFilterNode | null
  nodes: AudioNode[]
  timer: ReturnType<typeof setInterval> | null
}

export const createMechanicalSound = (initial: SoundProfile = DEFAULT_SOUND_PROFILE): MechanicalSound => {
  let g: AudioGraph | null = null
  let bed: ActiveBed | null = null
  let stopTimeout: ReturnType<typeof setTimeout> | null = null
  let bellVoices = 0
  let on = false
  let held = false
  let listening = false
  const small = smallSpeaker()
  let profile: SoundProfile = initial
  let warmthX = 0
  let energy = 0
  let lastClick = -Infinity

  const wanted = () => on && !held
  const claim = () => {
    if (wanted() || g) session(wanted() ? "playback" : "ambient")
  }
  const ready = (): AudioGraph | null => (wanted() && !document.hidden && g && g.ctx.state === "running" ? g : null)
  const fadeMaster = (ag: AudioGraph, audible: boolean) =>
    ag.masterGain.gain.setTargetAtTime(
      audible ? MASTER_GAIN : MIN_GAIN,
      safeTime(ag.ctx.currentTime),
      audible ? 0.12 : 0.05,
    )

  const wake = () => {
    const ag = g
    if (!ag || !wanted() || ag.ctx.state === "closed" || document.hidden) return
    const boot = () => {
      if (!wanted() || g !== ag) return
      fadeMaster(ag, true)
      startBed(ag)
    }
    if (ag.ctx.state === "running") boot()
    else
      void ag.ctx
        .resume()
        .then(boot)
        .catch(() => {})
  }

  const heal = () => {
    if (g && g.ctx.state !== "running") wake()
  }

  const listen = (yes: boolean) => {
    if (yes === listening || typeof window === "undefined") return
    listening = yes
    for (const type of GESTURES)
      if (yes) window.addEventListener(type, heal, { capture: true, passive: true })
      else window.removeEventListener(type, heal, { capture: true })
  }

  const applyMasterMod = (ag: AudioGraph, smooth: boolean) => {
    const now = safeTime(ag.ctx.currentTime)
    const cutoff = clampFreq(
      ag.ctx,
      Math.max(1200, profile.filter.baseHz + warmthX * profile.filter.rangeHz + energy * 600),
    )
    const wet = clamp(profile.room.wet, 0, 0.6)
    if (smooth) {
      ag.masterLPF.frequency.setTargetAtTime(cutoff, now, 0.22)
      ag.wetGain.gain.setTargetAtTime(wet, now, 0.22)
    } else {
      ag.masterLPF.frequency.setValueAtTime(cutoff, now)
      ag.wetGain.gain.setValueAtTime(wet, now)
    }
    if (bed?.filter) {
      const [base, eScale, wScale] = BED_MOD[profile.engine]
      bed.filter.frequency.setTargetAtTime(clampFreq(ag.ctx, base + energy * eScale + warmthX * wScale), now, 0.25)
    }
    if (bed?.filter2 && profile.engine === "aperture") {
      bed.filter2.frequency.setTargetAtTime(clampFreq(ag.ctx, 1150 + energy * 620 + warmthX * 140), now, 0.25)
    }
  }

  const ensureGraph = (): AudioGraph | null => {
    if (typeof window === "undefined") return null
    const Ctor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return null
    if (!g) {
      const ctx = new Ctor()
      const { brown, pink } = createNoiseBuffers(ctx)
      const sceneBus = makeGain(ctx, 1.0)
      const wetGain = makeGain(ctx, clamp(profile.room.wet, 0, 0.6))
      const masterLPF = makeFilter(ctx, "lowpass", undefined, 0.65)
      const masterGain = makeGain(ctx, MIN_GAIN)

      wire(sceneBus, makeGain(ctx, 0.78), masterLPF)
      if (typeof ctx.createConvolver === "function") {
        const convolver = ctx.createConvolver()
        convolver.buffer = createWarmRoomIR(ctx)
        wire(sceneBus, convolver, wetGain, masterLPF)
      }

      const stages: AudioNode[] = [masterLPF]
      if (typeof ctx.createWaveShaper === "function") {
        const shaper = ctx.createWaveShaper()
        shaper.curve = makeWarmSaturationCurve()
        shaper.oversample = "2x"
        stages.push(shaper)
      }
      if (small) {
        const flatQ = 20 * Math.log10(Math.SQRT1_2) // dB on a Web Audio high-pass: flat, no bump over the cut
        stages.push(
          makeFilter(ctx, "highpass", SMALL_SPEAKER.highpassHz, flatQ),
          makeFilter(ctx, "highpass", SMALL_SPEAKER.highpassHz, flatQ),
          makeGain(ctx, SMALL_SPEAKER.makeup),
        )
      }
      if (typeof ctx.createDynamicsCompressor === "function") {
        const comp = ctx.createDynamicsCompressor()
        comp.threshold.value = -16
        comp.knee.value = 18
        comp.ratio.value = 6
        comp.attack.value = 0.008
        comp.release.value = 0.18
        stages.push(comp)
      }
      wire(...stages, masterGain, ctx.destination)
      g = { ctx, sceneBus, wetGain, masterLPF, masterGain, brown, pink }
      applyMasterMod(g, false)
    }
    return g
  }

  // ---- Individual Scene Voices ----

  const triggerGearTick = (ag: AudioGraph, t: number, primary: boolean) => {
    const j = jitter(0.92, 0.16)
    playOsc(ag.ctx, t, ag.sceneBus, ["triangle", (primary ? 192 : 162) * j, 0.15 * j, 0.004, 0.065], {
      endFreq: primary ? 78 : 68,
      endAt: 0.026,
      stopAt: 0.08,
      lpf: 480 + energy * 340,
    })
    playNoise(ag, "pink", t, [(primary ? 1350 : 1120) + energy * 450, 2.4, 0.06 * j, 0.002, 0.014, 0.02, 2])
  }

  const triggerBell = (ag: AudioGraph, t: number, kind: keyof typeof BELLS) => {
    const spec = BELLS[kind]
    if (bellVoices >= spec.max) return
    const freq = spec.notes[Math.floor(Math.random() * spec.notes.length)]
    bellVoices++
    const lpf = makeFilter(ag.ctx, "lowpass", spec.lpf + energy * 1100, undefined, ag.sceneBus)
    for (const [ratio, amp, decay] of spec.partials)
      playOsc(ag.ctx, t, lpf, ["sine", freq * ratio, amp, spec.atk, decay])
    setTimeout(() => {
      bellVoices = Math.max(0, bellVoices - 1)
    }, spec.hold)
  }

  const triggerJazzChord = (ag: AudioGraph, t: number, chord: (typeof JAZZ_CHORDS)[number], withBass: boolean) => {
    const wow = 1 + Math.sin(t * 2.1) * 0.0018 * (1 + energy * 1.4)
    const lpf = makeFilter(ag.ctx, "lowpass", undefined, 0.7, ag.sceneBus)
    lpf.frequency.setValueAtTime(clampFreq(ag.ctx, 1150 + energy * 1400), t)
    const vol = withBass ? 1.0 : 0.55
    const decay = withBass ? 2.35 : 1.35
    chord.notes.forEach((f, i) => {
      const st = t + i * 0.022
      playOsc(ag.ctx, st, lpf, ["sine", f * wow, 0.055 * vol, 0.016, decay])
      playOsc(ag.ctx, st, lpf, ["sine", f * 2 * wow, 0.012 * vol, 0.008, 0.25], { stopAt: 0.3 })
    })
    if (withBass)
      playOsc(ag.ctx, t, ag.sceneBus, ["triangle", chord.bass * wow, 0.14, 0.02, 1.45], { stopAt: 1.5, lpf: 210 })
  }

  const triggerCrackle = (ag: AudioGraph, t: number) =>
    playNoise(ag, "pink", t, [2600 + Math.random() * 1600, 2.0, 0.028 + Math.random() * 0.032, 0.001, 0.007, 0.01, 3])

  // ---- Bed & Lookahead Scheduler Lifecycle ----

  const stopBed = (immediate = false) => {
    if (stopTimeout) {
      clearTimeout(stopTimeout)
      stopTimeout = null
    }
    const prev = bed
    bed = null
    if (!prev) return
    if (prev.timer) clearInterval(prev.timer)
    if (g) {
      const now = safeTime(g.ctx.currentTime)
      try {
        prev.gain.gain.cancelScheduledValues?.(now)
        prev.gain.gain.setTargetAtTime(MIN_GAIN, now, immediate ? 0.01 : 0.06)
      } catch {}
    }
    const cleanup = () => {
      for (const n of prev.nodes) {
        try {
          if ("stop" in n && typeof (n as AudioScheduledSourceNode).stop === "function")
            (n as AudioScheduledSourceNode).stop()
        } catch {}
        try {
          n.disconnect?.()
        } catch {}
      }
    }
    if (immediate) cleanup()
    else if (prev.nodes.length > 0) stopTimeout = setTimeout(cleanup, 220)
  }

  const startBed = (ag: AudioGraph) => {
    if (bed?.engine === profile.engine) return
    stopBed(false)

    const { ctx: c, sceneBus } = ag
    const now = safeTime(c.currentTime)
    const engine = profile.engine
    const gain = c.createGain()
    gain.gain.setValueAtTime(MIN_GAIN, now)
    gain.connect(sceneBus)
    const cur: ActiveBed = { engine, gain, filter: null, filter2: null, nodes: [gain], timer: null }
    bed = cur

    const loopNoise = (
      buf: "brown" | "pink",
      bands: readonly (readonly [BiquadFilterType, number, number | undefined, number])[],
    ) => {
      const src = c.createBufferSource()
      src.buffer = ag[buf]
      src.loop = true
      cur.nodes.push(src)
      const filters = bands.map(([type, freq, q, gn]) => {
        const f = makeFilter(c, type, freq, q)
        const gNode = makeGain(c, gn, gain)
        wire(src, f, gNode)
        cur.nodes.push(f, gNode)
        return f
      })
      src.start(now)
      return filters
    }

    const droneOsc = (type: OscillatorType, freq: number, gn: number, dest: AudioNode = gain, lpfHz?: number) => {
      const o = c.createOscillator()
      o.type = type
      o.frequency.value = freq
      const gNode = makeGain(c, gn, dest)
      if (lpfHz !== undefined) {
        const f = makeFilter(c, "lowpass", lpfHz)
        wire(o, f, gNode)
        cur.nodes.push(f)
      } else o.connect(gNode)
      o.start(now)
      cur.nodes.push(o, gNode)
    }

    const schedule = (
      ms: number,
      fadeTc: number,
      offset: number,
      fn: (a: AudioGraph, step: { t: number; n: number }) => void,
    ) => {
      gain.gain.setTargetAtTime(1.0, now, fadeTc)
      const step = { t: now + offset, n: 0 }
      cur.timer = setInterval(() => {
        const a = ready()
        if (a && profile.engine === engine) fn(a, step)
      }, ms)
    }

    if (engine === "gears") {
      ;[cur.filter] = loopNoise("brown", [["bandpass", 200, 1.25, 0.22]])
      schedule(30, 0.14, 0.06, (a, s) => {
        while (s.t < a.ctx.currentTime + 0.12) {
          triggerGearTick(a, s.t, s.n++ % 2 === 0)
          s.t += 0.41 / (1 + energy * 0.42)
        }
      })
    } else if (engine === "aperture") {
      ;[cur.filter, cur.filter2] = loopNoise("pink", [
        ["bandpass", 360, 2.4, 0.12],
        ["bandpass", 1150, 3.2, 0.06],
      ])
      schedule(40, 0.16, 0.12, (a, s) => {
        while (s.t < a.ctx.currentTime + 0.12) {
          playNoise(a, "pink", s.t, [920 + energy * 480, 2.8, 0.075 * jitter(), 0.012, 0.055, 0.07, 2.5])
          s.t += 0.68 / (1 + energy * 0.35)
        }
      })
    } else if (engine === "projector") {
      droneOsc("triangle", 58, 0.085, gain, 160)
      ;[cur.filter] = loopNoise("pink", [["bandpass", 820, 0.85, 0.09]])
      schedule(25, 0.14, 0.05, (a, s) => {
        while (s.t < a.ctx.currentTime + 0.1) {
          playNoise(a, "brown", s.t, [520 + energy * 420, 1.6, 0.11 * jitter(), 0.006, 0.032, 0.04, 2.5])
          s.t += 1 / (14.2 + energy * 3.8)
        }
      })
    } else if (engine === "eclipse") {
      const lpf = makeFilter(c, "lowpass", 420, 1.1, gain)
      cur.filter = lpf
      for (const [f, amp] of [
        [146.83, 0.042],
        [220.0, 0.028],
        [293.66, 0.016],
      ] as const)
        droneOsc("sine", f, amp, lpf)
      const air = c.createBufferSource()
      air.buffer = ag.pink
      air.loop = true
      const airG = makeGain(c, 0.045, gain)
      air.connect(lpf)
      air.connect(airG)
      air.start(now)
      cur.nodes.push(air, airG, lpf)
      schedule(80, 0.22, 0.35, (a, s) => {
        if (a.ctx.currentTime >= s.t) {
          if (Math.random() < 0.42 + energy * 0.35) triggerBell(a, a.ctx.currentTime + 0.02, "pendant")
          s.t = a.ctx.currentTime + Math.max(1.1, 1.9 - energy * 0.6 + Math.random() * 0.9)
        }
      })
    } else if (engine === "chime") {
      ;[cur.filter] = loopNoise("pink", [["bandpass", 460, 1.3, 0.11]])
      for (const f of [130.81, 196.0]) droneOsc("sine", f, 0.022)
      schedule(60, 0.18, 0.15, (a, s) => {
        if (a.ctx.currentTime >= s.t) {
          if (Math.random() < 0.38 + energy * 0.45) triggerBell(a, a.ctx.currentTime + 0.02, "chime")
          s.t = a.ctx.currentTime + Math.max(0.38, 0.85 - energy * 0.38 + Math.random() * 0.55)
        }
      })
    } else if (engine === "vinyl") {
      ;[cur.filter] = loopNoise("pink", [["bandpass", 1650, 0.7, 0.08]])
      loopNoise("brown", [["lowpass", 120, undefined, 0.12]])
      const beatDur = 60 / 74 // 74 BPM late-night groove
      schedule(40, 0.14, 0.08, (a, s) => {
        if (Math.random() < 0.16) triggerCrackle(a, a.ctx.currentTime + Math.random() * 0.05)
        while (s.t < a.ctx.currentTime + 0.14) {
          const beat = s.n % 4
          const chord = JAZZ_CHORDS[Math.floor(s.n / 4) % JAZZ_CHORDS.length]
          if (beat === 0) triggerJazzChord(a, s.t, chord, true)
          else if (beat === 2 && Math.random() < 0.72) triggerJazzChord(a, s.t + beatDur * 0.5, chord, false)
          s.t += beatDur
          s.n++
        }
      })
    }
  }

  const silence = (immediate: boolean) => {
    stopBed(immediate)
    if (g) {
      fadeMaster(g, false)
      if (g.ctx.state === "running") void g.ctx.suspend().catch(() => {})
    }
  }

  return {
    enabled: () => on,
    state: () => g?.ctx.state ?? "uninitialized",
    setEnabled: (next: boolean) => {
      on = next
      claim()
      listen(next)
      if (!next) return silence(false)
      const ag = ensureGraph()
      if (!ag) return
      if (held) {
        claim()
        stopBed(true)
        if (ag.ctx.state === "running") void ag.ctx.suspend().catch(() => {})
      } else wake()
    },
    setProfile: (next: SoundProfile) => {
      if (next === profile) return
      profile = next
      if (g) {
        applyMasterMod(g, true)
        if (ready()) startBed(g)
      }
    },
    setEnergy: (e: number) => {
      energy = clamp(e, 0, 1)
      const ag = ready()
      if (ag) applyMasterMod(ag, true)
    },
    setWarmth: (x: number) => {
      warmthX = clamp(x, -1, 1)
      const ag = ready()
      if (ag) applyMasterMod(ag, true)
    },
    iris: (opening: boolean) => {
      const ag = ready()
      if (!ag) return
      energy = clamp(opening ? Math.max(energy, 0.35) : energy * 0.5, 0, 1)
      applyMasterMod(ag, true)
    },
    detent: (kind) => {
      const ag = ready()
      if (!ag) return
      if (kind === "engage") return startBed(ag)
      if (kind !== "click") return
      const now = performance.now()
      if (now - lastClick < 90) return
      lastClick = now
      const t0 = safeTime(ag.ctx.currentTime)
      if (profile.engine === "chime") triggerBell(ag, t0, "chime")
      else if (profile.engine === "eclipse") triggerBell(ag, t0, "pendant")
      else if (profile.engine === "vinyl") triggerCrackle(ag, t0)
      else triggerGearTick(ag, t0, true)
    },
    suspend: () => {
      held = true
      claim()
      silence(true)
    },
    resume: () => {
      held = false
      claim()
      wake()
    },
    dispose: () => {
      on = false
      claim()
      listen(false)
      stopBed(true)
      if (g) {
        const c = g.ctx
        g = null
        void c.close().catch(() => {})
      }
    },
  }
}
