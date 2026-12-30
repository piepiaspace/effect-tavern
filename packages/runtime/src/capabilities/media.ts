// A scene's media: one companion reads the landed scene, has the player's outside tools make pictures or sounds, and
// commits which of them the reader gets and where. The model never sees what a file is called or where it is: a tool's
// answer names each by a short handle of this run (`media:1`), the commit is checked against what those handles stand
// for while the loop can still mend it, and what leaves here names stored objects and nothing else.
import { Effect, Schema } from "effect"
import { isCompanion, type Check, type ResolvedAgent } from "../agents/index.ts"
import { blocks } from "../blocks.ts"
import { mediaTask } from "../context-engine/prompts.ts"
import type { StageView } from "../context-engine/stage-view.ts"
import type { ExternalTools, ForeignTool } from "../external-mcp.ts"
import { foreignLoopTool } from "../external-tools.ts"
import type { GeneratedMedia, MediaAsset } from "../generated-media.ts"
import { mediaAspectError } from "../media.ts"
import { runCommittedAgentStage } from "../stage-execution.ts"
import { stageTools } from "../stage-tools/index.ts"
import { openWork } from "../story-agents.ts"
import { tag } from "../request.ts"
import { ModelRouter } from "./env.ts"
import { offstageFor, type OffstageContext } from "./prompt.ts"
import { sceneOf, type EstablishedScene } from "./record.ts"

export const MediaProposal = /* @__PURE__ */ (() => {
  const made = { mediaRef: Schema.String, label: Schema.optionalKey(Schema.String) }
  return Schema.Struct({
    illustrations: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ...made, afterParagraph: Schema.Int, aspect: Schema.optionalKey(Schema.String) })),
    ),
    audio: Schema.optionalKey(Schema.Array(Schema.Struct(made))),
  })
})()
export type MediaProposal = typeof MediaProposal.Type

/** The one item a redraw replaces. */
export interface MediaAgain {
  readonly kind: MediaAsset["kind"]
  /** What it was, in a few words. */
  readonly was: string
}

/** What a companion proposes, as the records a node keeps. Every fault is one the model can mend in the loop it is in. */
export const acceptMedia = (
  proposal: MediaProposal,
  {
    agent,
    paragraphs,
    resolve,
    again,
  }: {
    readonly agent: string
    readonly paragraphs: number
    readonly resolve: (mediaRef: string) => MediaAsset | undefined
    readonly again?: MediaAgain | undefined
  },
): Check<GeneratedMedia> => {
  const problems: string[] = []
  const placed = new Set<string>()
  const take = (kind: MediaAsset["kind"], { mediaRef, label }: { mediaRef: string; label?: string }) => {
    const asset = resolve(mediaRef)
    if (!asset) {
      problems.push(`${mediaRef}: no tool returned this here. Give a mediaRef exactly as a result named it.`)
      return
    }
    if (asset.kind !== kind) {
      problems.push(`${mediaRef} is ${asset.kind}: it goes in ${asset.kind === "image" ? "illustrations" : "audio"}.`)
      return
    }
    if (placed.has(asset.hash)) problems.push(`${mediaRef} is given twice.`)
    placed.add(asset.hash)
    const { hash, ext, mime } = asset
    return { agent, hash, ext, mime, ...(label?.trim() && { label: label.trim() }) }
  }
  const illustrations = (proposal.illustrations ?? []).flatMap(({ afterParagraph, aspect, ...item }) => {
    if (afterParagraph < 1 || afterParagraph > paragraphs)
      problems.push(`${item.mediaRef}: afterParagraph is ${afterParagraph}, and the scene has 1 to ${paragraphs}.`)
    const wrong = aspect !== undefined && mediaAspectError(aspect)
    if (wrong) problems.push(`${item.mediaRef}: ${wrong}.`)
    const made = take("image", item)
    return made ? [{ ...made, afterParagraph, ...(aspect !== undefined && { aspect }) }] : []
  })
  const audio = (proposal.audio ?? []).flatMap((item) => take("audio", item) ?? [])
  if (again) {
    const [right, other] = again.kind === "image" ? [illustrations, audio] : [audio, illustrations]
    if (!problems.length && (right.length !== 1 || other.length))
      problems.push(`Give the one new ${again.kind === "image" ? "picture" : "sound"} and nothing else.`)
  }
  if (problems.length) return { ok: false, message: problems.join("\n") }
  return {
    ok: true,
    value: { ...(illustrations.length && { illustrations }), ...(audio.length && { audio }) },
  }
}

export interface MediaRun {
  readonly role: ResolvedAgent
  /** The scene as its turn settled it. */
  readonly scene: EstablishedScene
  readonly visibleState?: Schema.Json | undefined
  readonly standingContext: OffstageContext
  /** What the story lets the role read. */
  readonly view: (companion: boolean) => StageView
  readonly external: ExternalTools
  /** The tools as they were offered when the run began. */
  readonly tools: readonly ForeignTool[]
  /** The run's own: its handles mean nothing in another. */
  readonly lease: string
  readonly again?: MediaAgain | undefined
  /** What it is waiting for, in a few words, as it changes. */
  readonly onProgress?: ((label: string) => void) | undefined
}

/** Pictures come back as handles, not bytes, but a loop that draws reasons about each at length. */
const MEDIA_BUDGET = { maxTotalOutputTokens: 24_576 }

export const executeMedia = (run: MediaRun) =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const { role, external, lease, again, onProgress } = run
    const { prose, input } = sceneOf(run.scene)
    const paragraphs = blocks(prose)
    const about = { task: "media" as const }
    const { invocation, about: ran } = yield* openWork(router, "media", {
      slot: "direct",
      execution: "agent",
      role,
      about,
    })
    const state = run.visibleState === undefined ? undefined : JSON.stringify(run.visibleState)
    const document = offstageFor({ ...run.standingContext, input })({
      stage: "direct",
      sleep: "media",
      agent: true,
      reference: state && state !== "{}" ? [tag("state", state)] : [],
      prose: paragraphs.map((text, i) => `[${i + 1}] ${text}`).join("\n\n"),
      task: mediaTask(paragraphs.length, again),
    })
    const heard = (f: ForeignTool): ForeignTool => ({
      ...f,
      call: (args, id, onUpdate) =>
        Effect.suspend(() => {
          onProgress?.(f.tool.title ?? f.tool.name)
          return f.call(args, id, onUpdate)
        }),
    })
    return yield* runCommittedAgentStage({
      slot: "direct",
      invocation,
      messages: document,
      about: { ...ran, ...about },
      defaults: MEDIA_BUDGET,
      commitSchema: MediaProposal,
      tools: {
        ...stageTools("theater", run.view(isCompanion(role)), invocation.capabilities),
        ...(invocation.capabilities.has("external") &&
          Object.fromEntries(run.tools.map((f) => [f.wire, foreignLoopTool(heard(f), lease)]))),
      },
      validateCommit: (proposal) =>
        acceptMedia(proposal, {
          agent: role.definition.id,
          paragraphs: paragraphs.length,
          resolve: (mediaRef) => external.resolve(lease, mediaRef),
          again,
        }),
    })
  })
