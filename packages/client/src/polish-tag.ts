// How a polish tag is named and toned wherever a call's targets show.
import { t, type Key } from "./i18n.ts"

const POLISH_TAG: Record<string, { key: Key; tone: string }> = {
  cliche: { key: "polish.tagCliche", tone: "warn" },
  filler: { key: "polish.tagFiller", tone: "bad" },
  density: { key: "polish.tagDensity", tone: "density" },
  tone: { key: "polish.tagTone", tone: "tone" },
  echo: { key: "polish.tagEcho", tone: "ok" },
}
export const polishTagDisplay = (tag: string): { label: string; tone: string } | undefined => {
  const entry = POLISH_TAG[tag]
  return entry ? { label: t(entry.key), tone: entry.tone } : undefined
}
