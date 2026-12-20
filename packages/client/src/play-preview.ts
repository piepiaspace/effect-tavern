import type { PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import type { MessageTrace, SourceRef } from "@effect-tavern/runtime/src/trace.ts"
import { parseScopePath } from "@effect-tavern/runtime/src/state.ts"

export const scrubPlayPreview = (r: PreviewNarrateResult): PreviewNarrateResult => {
  if (r.facet === "hat") return r
  const statePath = (path: string) => {
    const parsed = parseScopePath(path)
    return parsed.namespace === "state" ? parsed.pointer : undefined
  }
  const hidden = new Set(
    r.fields
      .filter((f) => f.hidden)
      .map((f) => statePath(f.path))
      .filter(Boolean),
  )
  const secret = (s: SourceRef | undefined) =>
    hidden.size > 0 &&
    !!s?.whenDetails?.some((d) => {
      const path = statePath(d.path)
      return path !== undefined && hidden.has(path)
    })
  const scrub = <S extends SourceRef | undefined>(s: S): S => {
    if (!s || !secret(s)) return s
    const { when: _w, whenText: _t, whenResult: _r, whenDetails: _d, ...rest } = s
    return rest as S
  }

  const scrubTraces = (list: readonly MessageTrace[]): readonly MessageTrace[] => {
    if (hidden.size === 0) return list
    let tracesChanged = false
    const nextTraces = list.map((tr) => {
      const source = scrub(tr.source)
      let spansChanged = false
      const nextSpans = tr.spans.map((sp) => {
        const spSource = scrub(sp.source)
        if (spSource === sp.source) return sp
        spansChanged = true
        return { ...sp, source: spSource }
      })
      if (source === tr.source && !spansChanged) return tr
      tracesChanged = true
      return { ...tr, source, spans: spansChanged ? nextSpans : tr.spans }
    })
    return tracesChanged ? nextTraces : list
  }
  const traces = scrubTraces(r.traces)
  const wrapTraces = r.wrap && scrubTraces(r.wrap.traces)
  const omitted =
    hidden.size > 0 && r.omitted.some((o) => secret(o.source)) ? r.omitted.filter((o) => !secret(o.source)) : r.omitted

  return {
    ...r,
    ...(r.facet === "card" && { opening: { ...r.opening, state: undefined } }),
    traces,
    ...(r.wrap && wrapTraces !== r.wrap.traces && { wrap: { ...r.wrap, traces: wrapTraces! } }),
    omitted,
    resources: r.resources
      .filter((res) => res.unlockedLayer > 0)
      .map((res) => ({
        ...res,
        layers: res.layers?.filter((layer) => layer.unlocked),
        sections: res.sections.filter((s) => s.inCatalog || s.resident || s.deliveredThisTurn),
        unlockGates: [],
        offerGate: undefined,
      })),
  }
}
