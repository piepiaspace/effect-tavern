// The inspector's detail of one step of a tool stage: the thinking, the text, and each call with its answer.
import { For, Show } from "solid-js"
import { ExternalMedia } from "./external-media.tsx"
import { resultMedia } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Change, Model, Warning } from "./icons.tsx"
import { callTitle, Part, PTEXT } from "./inspect-part.tsx"
import { type Line, reasoning, runCodeDetail, said, shownResult, shownValue } from "./inspect.ts"
import { Marked } from "./request-view.tsx"

/** One step of a tool stage: only what it added, the thinking, the text and each call with its answer. What a tool made
 *  shows while the turn still has it (`kept`, by address): the host lets go of the rest, and the call's own result says
 *  what it was. */
export const StepDetail = (props: {
  step: Extract<Line["of"], { kind: "step" }>["step"]
  kept: ReadonlySet<string>
  q: string
}) => (
  <>
    <Show when={reasoning(props.step)}>
      {(text) => (
        <Part icon={Model} title={t("inspector.reasoning")}>
          <p class={[PTEXT, "text-ink-2"]}>
            <Marked text={text()} q={props.q} />
          </p>
        </Part>
      )}
    </Show>
    <Show when={said(props.step)}>
      {(text) => (
        <p class={PTEXT}>
          <Marked text={text()} q={props.q} />
        </p>
      )}
    </Show>
    <For each={props.step.calls} keyed={(c) => c.toolCallId}>
      {(c) => {
        const rc = () => runCodeDetail(c())
        return (
          <Show
            when={rc()}
            fallback={
              <Part icon={c().result.ok ? Change : Warning} title={callTitle(c().name)}>
                <pre>
                  <Marked text={shownValue(c().input)} q={props.q} />
                </pre>
                <Show when={shownResult(c())}>
                  {(text) => (
                    <pre class={{ back: true, "text-danger": !c().result.ok }}>
                      <Marked text={text()} q={props.q} />
                    </pre>
                  )}
                </Show>
                <ExternalMedia
                  tool={c().name}
                  media={resultMedia(c().result)}
                  output={[c().result]}
                  kept={props.kept}
                />
              </Part>
            }
          >
            {(detail) => (
              <Part icon={c().result.ok ? Change : Warning} title={callTitle(c().name, detail().kind)}>
                <Show when={detail().code}>
                  {(code) => (
                    <pre>
                      <Marked text={code()} q={props.q} />
                    </pre>
                  )}
                </Show>
                <Show when={detail().calls.length > 0}>
                  <div class="flex flex-col gap-1 py-1 text-caption text-ink-2">
                    <span class="text-ink-3">{t("inspector.hostCalls")}</span>
                    <For each={detail().calls} keyed={false}>
                      {(hc) => (
                        <div class="flex items-center justify-between gap-2">
                          <code class={{ truncate: true, "text-danger": hc().status !== "ok" }}>
                            {`host.${hc().name}`}
                          </code>
                          <span class="shrink-0 text-ink-3">
                            {`${
                              hc().status === "error"
                                ? `${t("inspector.failed")} · `
                                : hc().status === "cancelled"
                                  ? `${t("common.stopped")} · `
                                  : ""
                            }${Math.round(hc().ms)}ms`}
                          </span>
                        </div>
                      )}
                    </For>
                    <Show when={detail().decideUsage}>
                      {(du) => (
                        <div class="flex items-center justify-between gap-2 text-ink-3">
                          <span>{t("inspector.decideUsage")}</span>
                          <span>
                            ↑{du().input} ↓{du().output}
                          </span>
                        </div>
                      )}
                    </Show>
                  </div>
                </Show>
                <Show when={detail().console.length > 0}>
                  <div class="flex flex-col gap-0.5 py-1">
                    <span class="text-caption text-ink-3">{t("inspector.console")}</span>
                    <pre class="text-caption text-ink-2">
                      <Marked text={detail().console.join("\n")} q={props.q} />
                    </pre>
                  </div>
                </Show>
                <Show when={detail().error}>
                  {(err) => (
                    <pre class="back text-danger">
                      <Marked text={err()} q={props.q} />
                    </pre>
                  )}
                </Show>
                <Show when={detail().error === undefined && detail().value !== undefined}>
                  <pre class="back">
                    <Marked text={shownValue(detail().value)} q={props.q} />
                  </pre>
                </Show>
              </Part>
            )}
          </Show>
        )
      }}
    </For>
  </>
)
