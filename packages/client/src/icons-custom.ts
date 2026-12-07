// Domain-specific Effect Tavern line icons authored against the kubai-line 24-grid geometry & spring motion spec.
// Layer geometry lives in icons-custom.json in the exact KubaiIconData shape consumed by `kubai-icons/runtime`.
import { type KubaiIconData, lineIconMarkup } from "kubai-icons/runtime"
import custom from "./icons-custom.json"

type LineDef = NonNullable<KubaiIconData["line"]>

const customLine = (name: string, line: LineDef): KubaiIconData => {
  const data: KubaiIconData = { name, viewBox: "0 0 24 24", style: "line", line, markup: "", tap: false }
  return { ...data, markup: lineIconMarkup(data, { strokeWidth: 2, variant: "outline" }) }
}

export const tavernCard: KubaiIconData = /* @__PURE__ */ customLine("tavern-card", custom["tavern-card"])
export const storyFork: KubaiIconData = /* @__PURE__ */ customLine("story-fork", custom["story-fork"])
export const turnSwipe: KubaiIconData = /* @__PURE__ */ customLine("turn-swipe", custom["turn-swipe"])
export const promptProbe: KubaiIconData = /* @__PURE__ */ customLine("prompt-probe", custom["prompt-probe"])
export const githubMark: KubaiIconData = /* @__PURE__ */ customLine("github", custom["github"])
