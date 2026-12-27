import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
const revisionOf = (kind: "pack" | "hat" | "persona" | "provider", current: unknown) =>
  current === undefined ? {} : { rev: revisionHash(kind === "provider" ? current : normalizedAsset(kind, current)) }
export function versioned<T>(
  kind: "pack" | "hat" | "persona" | "provider",
  list: readonly { id: string }[],
  id: string,
  body: T,
) {
  return {
    ...body,
    ...revisionOf(
      kind,
      list.find((p) => p.id === id),
    ),
  }
}
export function serialWrites() {
  let last = Promise.resolve()
  let owner: string | undefined
  const settle = () => last.catch(() => {})
  return {
    run(id: string, write: () => Promise<void>) {
      owner = id
      return (last = settle().then(write))
    },
    pending: (id?: string) => (id === undefined || owner === id ? last : settle()),
    settle,
    reloaded(id: string) {
      if (owner === id) owner = undefined
    },
  }
}
export const writes = {
  card: serialWrites(),
  local: serialWrites(),
  pack: serialWrites(),
  persona: serialWrites(),
  hat: serialWrites(),
  story: serialWrites(),
  agent: serialWrites(),
  budget: serialWrites(),
}
