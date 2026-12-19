import { FLOOR } from "../polish.ts"

/** Shared echo/motif gate for both sleep-time motif extraction and polish consumption. */
export const echoEnabled = (echo: boolean | undefined): boolean => echo !== false

export const polishEchoEnabled = (echo: boolean | undefined, proseLength: number, floor = FLOOR): boolean =>
  echoEnabled(echo) && proseLength >= floor
