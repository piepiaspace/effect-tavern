import type { JSX } from "@solidjs/web"
import { createEffect, createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js"
import {
  createDialogController,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/solid/dialog"
import { Button } from "@ui-sdk/solid/button"
import { Close, Eye, EyeOff } from "./icons.tsx"
import { t } from "./i18n.ts"
import { mediaScheduler, observeNearViewport } from "./media-scheduler.ts"

export type MediaStatus = "loading" | "ready" | "error"
type FrameState = MediaStatus | "masked"

export interface LightboxPayload {
  readonly src: string
  readonly label: string
}

const viewer = createDialogController<LightboxPayload>()
export const lightboxController = viewer

// Tracks URLs that have decoded cleanly in this document so re-mounting cached images (e.g. Lightbox open,
// Gallery `showAll` toggle, or branch switch) resolves `"ready"` in one pure pass with zero `[EFFECT_RELAY_TEAR]`.
const decodedUrls = new Set<string>()

// Bounded LRU pin of decoded Image instances so the browser's decoded-bitmap cache stays warm across page switches.
const MAX_PINNED_IMAGES = 24
const pinnedImages = new Map<string, HTMLImageElement>()
const pinDecodedImage = (u: string): void => {
  if (typeof Image === "undefined") return
  const existing = pinnedImages.get(u)
  if (existing) {
    pinnedImages.delete(u)
    pinnedImages.set(u, existing)
    return
  }
  const img = new Image()
  img.decoding = "async"
  img.src = u
  pinnedImages.set(u, img)
  if (pinnedImages.size > MAX_PINNED_IMAGES) {
    const oldest = pinnedImages.keys().next().value
    if (oldest !== undefined) pinnedImages.delete(oldest)
  }
}

// Short-lived negative cache so unreachable/404 URLs resolve `"error"` immediately across repeated toggles
// instead of hanging on DNS/network timeouts every time; cleared automatically if connectivity returns.
const FAILURE_TTL_MS = 30_000
const failedUrls = new Map<string, number>()
if (typeof window !== "undefined") {
  window.addEventListener("online", () => failedUrls.clear())
}
const isFailedUrl = (u: string): boolean => {
  const at = failedUrls.get(u)
  if (at === undefined) return false
  if (Date.now() - at < FAILURE_TTL_MS) return true
  failedUrls.delete(u)
  return false
}

// Declarative dot-lattice placeholder (`image-gen-placeholder` aesthetic): uses CSS `currentColor`
// (bound to `--media-dot` in `lightbox.css`, which follows light/dark themes via `light-dark()`)
// and a soft radial mask pocket behind the centered eye icon when masked.
const DOT_PATTERN_BG =
  "radial-gradient(circle, currentColor 0.75px, transparent 0.75px), radial-gradient(circle, color-mix(in oklab, currentColor 55%, transparent) 0.65px, transparent 0.65px)"
const EYE_POCKET_MASK = "radial-gradient(circle at center, rgb(0 0 0 / 0.06) 13px, #000 28px)"

export const openLightbox = (item: LightboxPayload): void => {
  void viewer.open({ payload: item })
}

export const closeLightbox = (): void => {
  viewer.close()
}

export interface MediaFrameProps {
  readonly src?: string
  readonly url?: string
  readonly label: string
  readonly fallbackText?: string
  readonly triggerLabel?: string
  readonly lightboxLabel?: string
  readonly lightbox?: boolean
  readonly onActivate?: () => void
  readonly masked?: boolean
  readonly maskedLabel?: string
  readonly onUnmask?: () => void
  readonly focus?: readonly [number, number] | undefined
  readonly aspect?: string | undefined
  readonly fit?: "cover" | "contain" | "natural"
  readonly lazy?: boolean
  readonly as?: "figure" | "div" | "span"
  readonly id?: string
  readonly class?: JSX.ClassValue
  readonly style?: JSX.CSSProperties | string
  readonly onStatusChange?: (status: MediaStatus) => void
  readonly children?: JSX.Element
}

const FIELD_UNMOUNT_MS = 420 // covers `--media-reveal-dur` blur cross-fade before unmounting the placeholder

const DotField = (props: { readonly state: FrameState; readonly hasEye: boolean }) => {
  const pocket = () => (props.state === "masked" && props.hasEye ? EYE_POCKET_MASK : undefined)
  return (
    <span
      class="media-field"
      data-loading={props.state === "loading" ? "" : undefined}
      aria-hidden="true"
      style={{
        "background-image": DOT_PATTERN_BG,
        "background-size": "5px 5px, 10px 10px",
        "background-position": "center, calc(50% + 2.5px) calc(50% + 2.5px)",
        "mask-image": pocket(),
        "-webkit-mask-image": pocket(),
      }}
    />
  )
}

export const MediaFrame = (props: MediaFrameProps) => {
  const frameStyle = () => {
    if (props.fit !== "natural" || !props.aspect) return props.style
    return typeof props.style === "string"
      ? props.style + ";aspect-ratio:" + props.aspect
      : { ...props.style, "aspect-ratio": props.aspect }
  }
  const rawSrc = () => (props.masked ? undefined : (props.src ?? props.url))
  // Never fetch while masked before first reveal; once decoded, keep `<img>` alive across re-masking so both surfaces
  // cross-fade through the shared blur in 0ms without re-fetching or re-decoding.
  const imgSrc = createMemo<string | undefined>((prev) => {
    const next = rawSrc()
    if (next) return next
    return props.masked && prev && decodedUrls.has(prev) ? prev : undefined
  })
  const [status, setStatus] = createSignal<MediaStatus>(() => {
    const u = imgSrc()
    if (!u) return "error"
    if (decodedUrls.has(u)) return "ready"
    if (isFailedUrl(u)) return "error"
    return "loading"
  })

  createEffect(
    () => (props.onStatusChange ? ([status(), props.onStatusChange] as const) : null),
    (pair) => {
      pair?.[1](pair[0])
    },
  )

  const stateAttr = (): FrameState => (props.masked ? "masked" : status())
  const [near, setNear] = createSignal(false)
  const isNear = () => !props.lazy || near()
  const [grantedUrl, setGrantedUrl] = createSignal<string | undefined>(undefined)
  let hostEl: HTMLElement | undefined
  let activeStartCancel: (() => void) | undefined
  let activeCommitCancel: (() => void) | undefined

  onSettled(() => {
    if (!props.lazy || !hostEl) return
    return observeNearViewport(hostEl, setNear)
  })

  // Frame-budgeted decode slot: only request a load slot when near the viewport and not yet cached/failed;
  // scrolling out of range before the slot starts cancels the queued ticket immediately.
  // Never writes signals synchronously inside the effect (avoids `[EFFECT_RELAY_TEAR]`).
  createEffect(
    () => {
      const u = imgSrc()
      const st = status()
      if (!u || st === "error" || st === "ready" || decodedUrls.has(u) || !isNear()) return null
      return u
    },
    (u) => {
      if (activeCommitCancel) {
        activeCommitCancel()
        activeCommitCancel = undefined
      }
      if (activeStartCancel) {
        activeStartCancel()
        activeStartCancel = undefined
      }
      if (!u) return
      const cancel = mediaScheduler.requestStart(() => {
        if (activeStartCancel === cancel) setGrantedUrl(u)
      })
      activeStartCancel = cancel
      return () => {
        if (activeCommitCancel) {
          activeCommitCancel()
          activeCommitCancel = undefined
        }
        if (activeStartCancel === cancel) activeStartCancel = undefined
        cancel()
      }
    },
  )

  // Mount the stochastic dot-field `<canvas>` only while visible and loading/masked; keep it alive purely via
  // `fieldGen` / `retiredGen` during the 420ms blur cross-fade on `ready`/`error` (zero synchronous effect writes),
  // then unmount to release its GPU backing store.
  const wantsField = createMemo(() => isNear() && (stateAttr() === "loading" || stateAttr() === "masked"))
  const fieldGen = createMemo<number>((prev = 0) => (wantsField() ? prev + 1 : prev))
  const [retiredGen, setRetiredGen] = createSignal(0)
  const showField = () =>
    wantsField() ||
    (fieldGen() > 0 && retiredGen() < fieldGen() && (stateAttr() === "ready" || stateAttr() === "error"))
  createEffect(
    () => (!wantsField() && fieldGen() > 0 && (stateAttr() === "ready" || stateAttr() === "error") ? fieldGen() : 0),
    (gen) => {
      if (!gen) return
      const timer = setTimeout(() => setRetiredGen(gen), FIELD_UNMOUNT_MS)
      return () => clearTimeout(timer)
    },
  )

  const showImg = () => {
    const u = imgSrc()
    if (!u || status() === "error") return false
    if (decodedUrls.has(u) || status() === "ready") return true
    return isNear() && grantedUrl() === u
  }

  const interactive = () => !props.masked && Boolean(props.lightbox || props.onActivate)
  const activate = () => {
    if (props.onActivate) {
      props.onActivate()
      return
    }
    const s = rawSrc()
    if (props.lightbox && s) openLightbox({ src: s, label: props.lightboxLabel ?? props.label })
  }

  const bindHost = (el: HTMLElement) => {
    hostEl = el
  }

  const inner = () => (
    <>
      <Show when={showField()}>
        <DotField state={stateAttr()} hasEye={props.masked !== undefined} />
      </Show>
      <Show when={showImg()}>
        <img
          class="media-img"
          aria-hidden={props.masked ? "true" : undefined}
          src={imgSrc()}
          alt={props.masked ? "" : props.label}
          style={{ "object-position": props.focus && props.focus.map((n) => String(n * 100) + "%").join(" ") }}
          decoding="async"
          draggable="false"
          onLoad={(e) => {
            const el = e.currentTarget
            const u = imgSrc()
            if (!u || el.getAttribute("src") !== u) return
            const token = activeStartCancel
            const commit = () => {
              if (!el.isConnected || el.getAttribute("src") !== u) return
              failedUrls.delete(u)
              decodedUrls.add(u)
              pinDecodedImage(u)
              setStatus("ready")
            }
            if (decodedUrls.has(u)) {
              if (token) mediaScheduler.finishStart(token)
              commit()
              return
            }
            const decoded = typeof el.decode === "function" ? el.decode().catch(() => {}) : Promise.resolve()
            void decoded.then(() => {
              if (!el.isConnected || el.getAttribute("src") !== u) {
                if (token) mediaScheduler.finishStart(token)
                return
              }
              if (token) mediaScheduler.finishStart(token)
              activeCommitCancel = mediaScheduler.requestCommit(() => {
                activeCommitCancel = undefined
                commit()
              })
            })
          }}
          onError={(e) => {
            const el = e.currentTarget
            const u = imgSrc()
            if (activeStartCancel) mediaScheduler.finishStart(activeStartCancel)
            if (u && el.getAttribute("src") === u) {
              decodedUrls.delete(u)
              pinnedImages.delete(u)
              failedUrls.set(u, Date.now())
              setStatus("error")
            }
          }}
        />
      </Show>
      <Show when={interactive() && status() === "ready"}>
        <Button type="button" class="media-hit" aria-label={props.triggerLabel ?? props.label} onClick={activate} />
      </Show>
      <Show when={props.masked && Boolean(props.onUnmask)}>
        <Button
          type="button"
          class="media-peek"
          aria-label={props.maskedLabel ?? props.label}
          onClick={() => props.onUnmask?.()}
        />
      </Show>
      <Show when={props.masked !== undefined}>
        <span class="media-mask" aria-hidden="true">
          <EyeOff class="eye-closed" />
          <Eye class="eye-open" />
        </span>
      </Show>
      <Show when={!props.masked && status() === "error"}>
        <span class="media-fallback" role="img" aria-label={props.label}>
          <span class="media-alt">{props.fallbackText ?? props.label}</span>
        </span>
      </Show>
      {props.children}
    </>
  )

  return (
    <Switch
      fallback={
        <div
          ref={bindHost}
          id={props.id}
          class={["media-frame", props.class]}
          style={frameStyle()}
          data-aspect={props.aspect}
          data-state={stateAttr()}
          data-fit={props.fit ?? "cover"}
        >
          {inner()}
        </div>
      }
    >
      <Match when={props.as === "figure"}>
        <figure
          ref={bindHost}
          id={props.id}
          class={["media-frame", props.class]}
          style={frameStyle()}
          data-aspect={props.aspect}
          data-state={stateAttr()}
          data-fit={props.fit ?? "cover"}
        >
          {inner()}
        </figure>
      </Match>
      <Match when={props.as === "span"}>
        <span
          ref={bindHost}
          id={props.id}
          class={["media-frame", props.class]}
          style={frameStyle()}
          data-aspect={props.aspect}
          data-state={stateAttr()}
          data-fit={props.fit ?? "cover"}
        >
          {inner()}
        </span>
      </Match>
    </Switch>
  )
}

export const MediaImage = MediaFrame

const LightboxBody = (props: { readonly payload: LightboxPayload | undefined }) => {
  const src = () => props.payload?.src || undefined
  const label = () => props.payload?.label ?? ""
  const [status, setStatus] = createSignal<MediaStatus>(() => {
    const u = src()
    if (!u) return "error"
    if (decodedUrls.has(u)) return "ready"
    if (isFailedUrl(u)) return "error"
    return "loading"
  })

  return (
    <>
      <div class="lightbox-stage" data-state={status()}>
        <Show
          when={Boolean(src()) && status() !== "error"}
          fallback={
            <div class="lightbox-fallback" role="img" aria-label={label()}>
              <span class="media-alt">{label()}</span>
            </div>
          }
        >
          <img
            class="lightbox-img"
            data-state={status()}
            src={src()}
            alt={label()}
            decoding="async"
            draggable="false"
            onLoad={(e) => {
              const el = e.currentTarget
              const u = src()
              if (u && el.getAttribute("src") === u) {
                failedUrls.delete(u)
                decodedUrls.add(u)
                pinDecodedImage(u)
                setStatus("ready")
              }
            }}
            onError={(e) => {
              const el = e.currentTarget
              const u = src()
              if (u && el.getAttribute("src") === u) {
                decodedUrls.delete(u)
                pinnedImages.delete(u)
                failedUrls.set(u, Date.now())
                setStatus("error")
              }
            }}
          />
        </Show>
      </div>
      <div class="lightbox-bar">
        <DialogTitle class="lightbox-title">{label()}</DialogTitle>
        <DialogClose class="icon lightbox-close" aria-label={t("common.close")}>
          <Close aria-hidden="true" />
        </DialogClose>
      </div>
    </>
  )
}

export const Lightbox = () => (
  <Dialog controller={viewer} presentation="dialog">
    <DialogBackdrop class="lightbox-scrim" />
    <DialogContent<LightboxPayload> class="lightbox" initialFocus="content">
      {(state) => <LightboxBody payload={state.payload} />}
    </DialogContent>
  </Dialog>
)
