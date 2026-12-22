// Coalesce consecutive text/reasoning SSE frames into at most one state write per animation frame so high-frequency
// token bursts never trigger redundant reactive passes; structural frames flush pending deltas first to preserve order.
import type { ChatFrame } from "@effect-tavern/runtime/src/chat-protocol.ts"

export type ChatDeltaFrame = Extract<ChatFrame, { kind: "text" | "reasoning" }>

export interface DeltaQueue {
  readonly enqueue: (frame: ChatDeltaFrame, gen: number) => void
  readonly flush: () => void
  readonly cancel: () => void
}

export const createDeltaQueue = (
  isCurrent: (gen: number) => boolean,
  applyBatch: (batch: readonly ChatDeltaFrame[]) => void,
): DeltaQueue => {
  let pending: ChatDeltaFrame[] = []
  let frameId: number | null = null
  let deltaGen = 0

  const cancel = (): void => {
    if (frameId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameId)
    frameId = null
    pending = []
  }

  const flush = (): void => {
    if (frameId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameId)
    frameId = null
    if (!pending.length) return
    const batch = pending
    pending = []
    if (!isCurrent(deltaGen)) return
    applyBatch(batch)
  }

  const enqueue = (frame: ChatDeltaFrame, gen: number): void => {
    if (typeof requestAnimationFrame !== "function") {
      applyBatch([frame])
      return
    }
    deltaGen = gen
    const last = pending[pending.length - 1]
    if (
      last &&
      last.kind === frame.kind &&
      last.node === frame.node &&
      last.step === frame.step &&
      last.part === frame.part
    ) {
      pending[pending.length - 1] =
        frame.kind === "reasoning" && last.kind === "reasoning"
          ? {
              ...last,
              text: last.text + frame.text,
              ...(frame.providerOptions
                ? { providerOptions: frame.providerOptions }
                : last.providerOptions
                  ? { providerOptions: last.providerOptions }
                  : {}),
            }
          : { ...last, text: last.text + frame.text }
    } else {
      pending.push(frame)
    }
    if (frameId === null) {
      frameId = requestAnimationFrame(() => {
        frameId = null
        flush()
      })
    }
  }

  return { enqueue, flush, cancel }
}
