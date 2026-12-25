// The story's next line (composition.ts `queued`): written while a turn is in flight, it goes the moment that turn has
// landed whole. A turn that failed, was stopped or cut, or a lost stream parks it: then only the player sends it.
import { registry } from "./atom.ts"
import { parkNext, queued } from "./composition.ts"
import { error, log, lost, working } from "./turn-state.ts"
import { opening, turn } from "./turn.ts"

export const sendNext = (): void => {
  const next = registry.get(queued)
  if (!next || registry.get(working) || registry.get(opening)) return
  registry.set(queued, null)
  turn.act(next.line)
}
const landed = (): boolean => {
  if (registry.get(error) || registry.get(lost)) return false
  const { head, nodes } = registry.get(log)
  const node = head === null ? undefined : nodes.get(head)
  const status = node?.proseStatus
  return (
    (status === "generated" || status === "supplied" || status === "omitted") &&
    !Object.values(node?.stages ?? {}).some((stage) => stage?.status === "failed")
  )
}
// after the flush that ended the run: what it landed is read whole, and a send is a write of its own
registry.subscribe(working, (on) => {
  if (on) return
  queueMicrotask(() => {
    if (registry.get(working) || registry.get(opening) || !registry.get(queued) || registry.get(queued)!.parked) return
    if (landed()) sendNext()
    else parkNext()
  })
})
