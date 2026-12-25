// A card's world tried by the assistant, drawn (#370): an act as what was done, what it changed, what it set off and
// where the story stands after; a storyline as its knots, each with how it stands and why, every condition beside the
// value it read. What neither drawing says is behind the raw toggle (chat-trace-body.tsx).
import type { WorldActInput, WorldActOutput, WorldStoryOutput } from "@effect-tavern/runtime/src/capabilities/world.ts"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { Changes, type Change } from "./chat-diff.tsx"
import { ConditionParts } from "./condition-parts.tsx"
import { type Key, t } from "./i18n.ts"
import { outline } from "./outline.ts"

type Knot = WorldStoryOutput["knots"][number]

const Part = (props: { label: Key; children: JSX.Element }) => (
  <div>
    <dt>{t(props.label)}</dt>
    <dd>{props.children}</dd>
  </div>
)
const Names = (props: { names: readonly string[] }) => (
  <span class="names">
    <For each={props.names}>{(name) => <span class="chip">{name}</span>}</For>
  </span>
)

/** The value a JSON pointer names, as the state stood before the act. */
const at = (state: unknown, path: string): unknown =>
  path
    .split("/")
    .slice(1)
    .reduce<unknown>(
      (v, key) =>
        v !== null && typeof v === "object"
          ? (v as Record<string, unknown>)[key.replaceAll("~1", "/").replaceAll("~0", "~")]
          : undefined,
      state,
    )

export const isAct = (v: unknown): v is WorldActOutput =>
  v !== null && typeof v === "object" && Array.isArray((v as WorldActOutput).patches) && "state" in v
export const isStory = (v: unknown): v is WorldStoryOutput =>
  v !== null && typeof v === "object" && Array.isArray((v as WorldStoryOutput).knots)

export const ActView = (props: { input: Partial<WorldActInput>; output: WorldActOutput }) => {
  const changes = (): Change[] =>
    props.output.patches.map((p) => {
      const from = at(props.input.state, p.path)
      return { path: p.path, ...(from !== undefined && { from }), ...("value" in p && { to: p.value }) }
    })
  return (
    <dl class="world" data-selectable>
      <Show when={props.input.action}>
        {(action) => (
          <Part label="trace.world.action">
            <span class="chip">{action().type}</span>
            <Show when={action().payload !== undefined}>
              <span class="aside">{outline(action().payload)}</span>
            </Show>
          </Part>
        )}
      </Show>
      <Part label="trace.world.changes">
        <Show when={changes().length} fallback={<span class="aside">{t("trace.world.unchanged")}</span>}>
          <Changes changes={changes()} />
        </Show>
      </Part>
      <Show when={props.output.events.length}>
        <Part label="trace.world.events">
          <Names names={props.output.events} />
        </Part>
      </Show>
      <Show when={props.output.narrative?.length}>
        <Part label="trace.world.told">
          <For each={props.output.narrative}>{(line) => <p>{line}</p>}</For>
        </Part>
      </Show>
      <Show when={props.output.activeKnots?.length}>
        <Part label="trace.world.knots">
          <Names names={props.output.activeKnots!} />
        </Part>
      </Show>
    </dl>
  )
}

export const StoryView = (props: { output: WorldStoryOutput }) => {
  const nameOf = (id: string) => props.output.knots.find((k) => k.id === id)?.title || id
  const reached = () => props.output.knots.filter((k) => k.standing !== "unreached")
  const rest = () => props.output.knots.filter((k) => k.standing === "unreached")
  return (
    <div class="world-story" data-selectable>
      <For each={reached()} keyed={(k) => k.id}>
        {(knot) => (
          <section data-standing={knot().standing}>
            <p class="knot">
              <strong>{knot().title || knot().id}</strong>
              <span class="chip">{t(STANDING[knot().standing])}</span>
              <Show when={knot().from?.length}>
                <span class="aside">
                  {t("trace.world.from", { from: knot().from!.map(nameOf).join(t("trace.sep")) })}
                </span>
              </Show>
            </p>
            <Show when={knot().when}>
              {(w) => (
                <>
                  <span class="aside">{t(w().whenResult ? "trace.world.read" : "trace.world.unread")}</span>
                  <ConditionParts parts={w().whenDetails} />
                </>
              )}
            </Show>
            <For each={knot().diverts}>
              {(d) => (
                <div class="divert">
                  <p>
                    <span aria-hidden="true">→ </span>
                    {nameOf(d.to)}
                    <Show when={d.fired !== undefined}>
                      <span class="aside">{t(d.fired ? "trace.world.fired" : "trace.world.held")}</span>
                    </Show>
                  </p>
                  <Show when={d.cue}>
                    <span class="aside">{d.cue}</span>
                  </Show>
                  <Show
                    when={d.whenDetails?.length}
                    fallback={
                      <Show when={d.whenText}>
                        <span class="aside">{d.whenText}</span>
                      </Show>
                    }
                  >
                    <ConditionParts parts={d.whenDetails!} />
                  </Show>
                </div>
              )}
            </For>
          </section>
        )}
      </For>
      <Show when={rest().length}>
        <p class="aside">
          {t("trace.world.unreached", {
            knots: rest()
              .map((k) => k.title || k.id)
              .join(t("trace.sep")),
          })}
        </p>
      </Show>
    </div>
  )
}
const STANDING: Record<Exclude<Knot["standing"], "unreached">, Key> & { unreached: Key } = {
  start: "trace.world.start",
  kept: "trace.world.kept",
  entered: "trace.world.entered",
  left: "trace.world.left",
  unreached: "trace.world.notYet",
}
