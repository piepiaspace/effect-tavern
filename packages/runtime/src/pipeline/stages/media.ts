// A turn's media, made in the background by the companions that have the `media` work: the two that ship and a card's
// own. None of it is the turn's: a turn is over, and the next one accepted, while a slow tool draws. A run begins on its
// own only for a role the player mounted on the card or the story (layer.ts `Local.mediaAgents`), where everything it
// would use is there (an open `offstage` at the node, a model, a granted tool); where one is missing nothing is begun
// and nothing is said. One the player asks for needs no mount, and says what is missing.
import { Effect, type Schema } from "effect"
import { isCardRole, type ResolvedAgent } from "../../agents/index.ts"
import { executeMedia, type MediaAgain } from "../../capabilities/media.ts"
import { standingContextOf } from "../../capabilities/prompt.ts"
import type { ExternalTools } from "../../external-mcp.ts"
import type { NodeId } from "../../ids.ts"
import { laid } from "../../journal.ts"
import type { GeneratedMedia, MadeMedia } from "../../generated-media.ts"
import type { ExecutionPlan } from "../../plan.ts"
import { turnTranscript } from "../../projection.ts"
import { Rejected } from "../../rejected.ts"
import { sameValue } from "../../same.ts"
import type { Events, Turn } from "../../session.ts"
import { defaultAgents } from "../../story-agents.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import { emitting } from "../events.ts"
import type { Routes } from "../routes.ts"
import type { Scene } from "../scene.ts"
import { unsignalled } from "../signal.ts"
import type { StoryLog } from "../story.ts"
import { standsFor } from "./background.ts"

export interface MediaAsk {
  /** The player asked: what is missing is said, and what stands is made again. */
  readonly asked?: boolean
  /** The one item to make again, by its `itemId`; none for everything the companion makes. */
  readonly item?: string | undefined
  /** Whether the run still stands with whoever holds it. */
  readonly active?: () => boolean
  readonly onProgress?: (label: string) => void
}

/** A run begun: what it does, and whether what it stands on is still so. */
export interface MediaMaking {
  readonly events: Events
  readonly stands: () => boolean
}

const mediaOf = (illustrations: GeneratedMedia["illustrations"] = [], audio: GeneratedMedia["audio"] = []) =>
  ({ ...(illustrations.length && { illustrations }), ...(audio.length && { audio }) }) satisfies GeneratedMedia

/** What `made` leaves on the turn: it takes the place of the item it was asked for, or of all this companion made. */
const merged = (had: GeneratedMedia | undefined, made: MadeMedia, agent: string, item?: string): GeneratedMedia => {
  const into = <T extends object>(
    old: readonly (T & { readonly itemId: string; readonly agent: string })[] = [],
    fresh: readonly (T & { readonly agent: string })[] = [],
  ) =>
    item === undefined
      ? [
          ...old.filter((m) => m.agent !== agent),
          ...fresh.map((m) => ({ itemId: crypto.randomUUID().slice(0, 8), ...m })),
        ]
      : old.flatMap((m) => (m.itemId === item ? fresh.map((f) => ({ itemId: item, ...f })) : [m]))
  return mediaOf(into(had?.illustrations, made.illustrations), into(had?.audio, made.audio))
}

/** The turn without one of its items; undefined when it has none by that name. */
export const withoutItem = (t: Turn, itemId: string): Turn | undefined => {
  const { generatedMedia: had, ...rest } = t
  const left = mediaOf(
    had?.illustrations?.filter((m) => m.itemId !== itemId),
    had?.audio?.filter((m) => m.itemId !== itemId),
  )
  const count = (m: GeneratedMedia = {}) => (m.illustrations?.length ?? 0) + (m.audio?.length ?? 0)
  if (count(left) === count(had)) return undefined
  return count(left) ? { ...rest, generatedMedia: left } : rest
}

export const mediaFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  planAt: (id: NodeId) => ExecutionPlan["stages"],
  routes: Routes,
  /** The outside tools the player granted a companion; none from a host that has none to grant. */
  toolsOf: (agent: string) => ExternalTools | undefined = () => undefined,
  /** The roles the player has make media by themselves after a turn of this story. */
  mounts: () => readonly string[] = () => [],
) => {
  const agents = calls.agents ?? defaultAgents
  const mediaAgents = () =>
    Object.values(agents())
      .filter((r) => Object.hasOwn(r.definition.works, "media"))
      .map((r) => r.definition.id)
  const mediaMounted = () => {
    const mounted = mounts()
    return mediaAgents().filter((id) => mounted.includes(id))
  }

  /** Everything a run is shown of the scene, by value: the prose and the player's line as the turn reads, the state it
   *  settled as a reader sees it, the standing material that state opens, and the branch as its probes read it. A run
   *  lands only while this reads the same. The rest of the log is not in it: a theater, another companion's picture, a
   *  dream or the turns after it cost nobody the picture they are waiting for, and a change on an earlier turn does. */
  const sceneRead = (nodeId: NodeId, role: ResolvedAgent) => {
    const node = story.turnOf(nodeId)
    const { view, context } = scene.theaterWork("postState", nodeId)
    const { compiledState } = scene
    return {
      scene: scene.established(node),
      ...(!compiledState.isEmpty && { visibleState: compiledState.visibleState(context.state as Schema.Json) }),
      ...(!isCardRole(role) && { derived: context.derived }),
      standingContext: standingContextOf(scene.layer, context),
      branch: [...view, node].map((t) => [t.id, t.facts, turnTranscript(t)]),
    }
  }

  const itemsOf = (t: Turn, agent: string) => {
    const { illustrations = [], audio = [] } = t.generatedMedia ?? {}
    return [
      ...illustrations.map((m) => ({ ...m, kind: "image" as const })),
      ...audio.map((m) => ({ ...m, kind: "audio" as const })),
    ].filter((m) => m.agent === agent)
  }

  const prepareMedia = (
    nodeId: NodeId,
    agent: string,
    { asked = false, item, active = () => true, onProgress }: MediaAsk = {},
  ): MediaMaking | undefined => {
    const node = story.turnOf(nodeId)
    const refuse = (message: string) => {
      if (asked) throw new Rejected({ message })
      return undefined
    }
    const roles = agents()
    const role = Object.hasOwn(roles, agent) ? roles[agent] : undefined
    if (!role || !Object.hasOwn(role.definition.works, "media")) return refuse(`${agent} makes no media`)
    if (!standsFor.motifs(node)) return refuse(`node ${nodeId}: no prose to make media for`)
    if (!asked) {
      // an authored opening is as its card laid it out; what the companion already made here stands until asked again
      if (!mounts().includes(agent) || laid(node) || !planAt(nodeId).offstage || itemsOf(node, agent).length) return
      if (!routes.bound("media", agent) || !routes.takesTools("media", agent)) return
    }
    const external = toolsOf(agent)
    const tools = external?.offer() ?? []
    if (!external || !tools.length)
      return refuse(`${role.definition.name} has no outside tool to make media with. Grant it one in Settings → Agent.`)
    const old = item === undefined ? undefined : itemsOf(node, agent).find((m) => m.itemId === item)
    if (item !== undefined && !old) return refuse(`node ${nodeId}: ${agent} made no such item`)
    const again: MediaAgain | undefined = old && {
      kind: old.kind,
      was: old.label ?? ("afterParagraph" in old ? `the one after paragraph ${old.afterParagraph}` : "the one it had"),
    }
    const { view, context } = scene.theaterWork("postState", nodeId)
    const read = sceneRead(nodeId, role)
    const stands = () => {
      const cur = story.held.log.nodes.get(nodeId)
      return (
        active() &&
        !!cur &&
        (asked || (planAt(nodeId).offstage && mounts().includes(agent))) &&
        (item === undefined || itemsOf(cur, agent).some((m) => m.itemId === item)) &&
        sameValue(sceneRead(nodeId, role), read)
      )
    }
    const lease = crypto.randomUUID()
    const events = emitting(
      (emit) => {
        // the commit takes what this run staged under its lease (server sqlite-media.ts); the rest is let go of below
        emit.mediaLease = lease
        return Effect.gen(function* () {
          const made = yield* executeMedia({
            role,
            scene: read.scene!,
            visibleState: read.visibleState,
            standingContext: read.standingContext,
            view: (companion) => scene.observation(view, context.state as Schema.Json, node, companion),
            external,
            tools,
            lease,
            again,
            onProgress,
          }).pipe(bound(calls, emit, unsignalled()))
          if ((!made.illustrations && !made.audio) || !stands()) return
          const change = scene.amend(
            nodeId,
            (cur) => ({
              node: { ...cur, generatedMedia: merged(cur.generatedMedia, made, agent, item) },
              fold: false,
              quiet: true,
            }),
            emit,
          )!
          yield* emit({ kind: "change", ...change })
        }).pipe(Effect.ensuring(Effect.sync(() => external.release(lease))))
      },
      (left) => {
        if (left.length) story.file(nodeId, left)
      },
    )
    return { events, stands }
  }
  /** Whom the player's ask is for: the companion it names, the one that made the item it names, else every one with a
   *  model and a tool. Never none: an ask nobody can take is refused. */
  const mediaAsked = (nodeId: NodeId, agent?: string, item?: string): readonly string[] => {
    if (agent !== undefined) return [agent]
    const able = mediaAgents().filter((id) =>
      item === undefined
        ? routes.bound("media", id) && routes.takesTools("media", id) && !!toolsOf(id)?.offer().length
        : itemsOf(story.turnOf(nodeId), id).some((m) => m.itemId === item),
    )
    if (able.length) return able
    throw new Rejected({
      message:
        item === undefined
          ? "No companion has both a model and an outside tool to make media with. Set one up in Settings → Agent."
          : `node ${nodeId}: no companion made such an item`,
    })
  }

  return { mediaAgents, mediaMounted, mediaAsked, prepareMedia }
}
