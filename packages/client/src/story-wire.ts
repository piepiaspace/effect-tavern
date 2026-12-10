import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { StageNotebook } from "@effect-tavern/runtime/src/journal.ts"
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import type { Action } from "@effect-tavern/runtime/src/session.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse-stream.ts"
import { t } from "./i18n.ts"
import { responseError, responseValue } from "./response.ts"
import { registry, stories } from "./store.ts"

export const callStory = (
  url: string,
  init: RequestInit = {},
  id = registry.get(stories)?.current,
): Promise<Response> => {
  if (id == null) return fetch(url, init)
  const headers = new Headers(init.headers)
  headers.set("x-tavern-story", String(id))
  return fetch(url, { ...init, headers })
}

export const readNodeDetail = async (node: NodeId, story?: StoryId): Promise<TurnDetail> =>
  responseValue(await callStory(`/api/nodes/${node}/detail`, {}, story))

export const saveNotebook = async (story: StoryId, node: NodeId, notebook: StageNotebook): Promise<void> => {
  const action: Action = { kind: "setNotebook", node, notebook }
  const res = await callStory("/api", { method: "POST", body: JSON.stringify(action) }, story)
  if (!res.ok) throw await responseError(res)
  if (!res.body) throw new Error(t("common.saveFailed"))
  let committed = false
  const ended = await readTurnEvents(res.body, (e) => {
    if (e.kind === "error") throw new Error(e.message)
    if (e.kind === "change" && e.node?.id === node) committed = true
  })
  if (!ended || !committed) throw new Error(t("common.saveFailed"))
}
