// A command's own failure: a code the terminal words (term/codes.ts), the thrower's sentence, and the facts the words
// and the facts line read (term/explain.ts `factsOf`).

export { Failed } from "../errors.ts"

/** The errno of a failed system call or fetch, when it has one. */
export const errno = (e: unknown): string | undefined => {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : undefined
}
