import type { PaletteTag } from "./layer.ts"

export const PALETTE_TAGS = ["perspective", "echo", "agency", "length"] as const

export const PALETTE_LIMIT = { perspective: 4, echo: 2, agency: 2, length: 3 } as const satisfies Record<
  PaletteTag,
  number
>
