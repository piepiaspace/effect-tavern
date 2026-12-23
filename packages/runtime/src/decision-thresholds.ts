// ponytail: a first calibration from decision-probe readings (clean 0.02–0.08, violated 0.95+); re-read against the
// probe before moving either.
export const LO = 0.25

export const HI = 0.75

/** Lookup's own lower bound. A miss here costs one unread entry, and unrelated entries crowd 0.25 to 0.40 in a long
 *  catalog, so its band is narrower than the shared one. Calibrated on gemini-decision-2 (#364). */
export const LOOKUP_LO = 0.4

/** Legacy Inspector fallback for lookup trace rows without their recorded probability band. */
export const LOOKUP = 0.5
