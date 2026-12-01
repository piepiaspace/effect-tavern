// ponytail: a first calibration from decision-probe readings (clean 0.02–0.08, violated 0.95+); re-read against the
// probe before moving either.
export const LO = 0.25

export const HI = 0.75

// ponytail: decision-lookup.ts readings (#168): should-read 0.84–0.98, should-not 0.03–0.33, unrelated inputs nothing
// over 0.5, related ones 14–31 over it; re-read against the instrument before moving either.
export const LOOKUP = 0.5
