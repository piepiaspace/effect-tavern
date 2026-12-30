import { Cause } from "effect"
import { isFaultCode, mask, readFault, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import { UrlError } from "@effect-tavern/provider/src/url.ts"
import { Rejected } from "@effect-tavern/runtime/src/session.ts"
import { PackPaletteError } from "@effect-tavern/runtime/src/layer.ts"
import { PackTransferError } from "@effect-tavern/runtime/src/pack-assets.ts"
import { AssetValidationError } from "@effect-tavern/runtime/src/lore.ts"
import { IncompleteStream } from "@effect-tavern/runtime/src/sse.ts"
import { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { Busy, RunOver } from "@effect-tavern/runtime/src/run-gate.ts"
import { StaleRevision } from "@effect-tavern/runtime/src/revision.ts"
import * as Host from "./errors.ts"
import { isServerCode, type Facts } from "./term/codes.ts"

const domains = [
  ConnectionError,
  NoModel,
  UrlError,
  Rejected,
  PackPaletteError,
  PackTransferError,
  AssetValidationError,
  IncompleteStream,
  CapabilityError,
  Busy,
  RunOver,
  StaleRevision,
  ProtocolConflict,
  ...Object.values(Host),
]
type Domain = InstanceType<(typeof domains)[number]>
const isDomain = (e: unknown): e is Domain => domains.some((C) => e instanceof C)

interface Diagnosis {
  facts: Facts
  httpStatus: number
  publicCode?: string
  detail?: object
}

function domain(error: Domain, routeStatus: number): Diagnosis {
  const message = mask(error.message)
  const rejected: Facts = { code: "rejected", message }
  switch (error._tag) {
    case "tavern/NoModel": {
      const whose = { ...(error.agent && { agent: error.agent }), ...(error.work && { work: error.work }) }
      return {
        facts: { code: error.code, message, ...whose },
        httpStatus: 400,
        ...(error.work && { detail: whose }),
      }
    }
    case "tavern/ConnectionError":
    case "tavern/UrlError":
      return { facts: { code: error.code, message }, httpStatus: 400 }
    case "tavern/Busy":
      return { facts: { code: error.code, message }, httpStatus: 409 }
    case "tavern/StaleRevision": // nothing ran; the revision is where the story stands, for the caller to read again
      return {
        facts: { code: error.code, message, revision: error.revision },
        httpStatus: 409,
        detail: { revision: error.revision },
      }
    case "tavern/ProtocolConflict": // refused before anything was written: every conflict, as the check found it
      return {
        facts: { code: error.code, message },
        httpStatus: 409,
        detail: { conflicts: error.conflicts },
      }
    case "tavern/NoStory":
    case "tavern/NoChat":
      return { facts: { code: error.code, message }, httpStatus: 404 }
    case "tavern/Refused": {
      const detail = {
        ...(error.diagnostics && { diagnostics: error.diagnostics }),
        ...(error.limit !== undefined && { limit: error.limit }),
      }
      return {
        facts: { code: error.code, message },
        httpStatus: error.status ?? routeStatus,
        ...(Object.keys(detail).length > 0 && { detail }),
      }
    }
    case "tavern/PackTransferError": {
      const { reason, section, index } = error
      return {
        facts: rejected,
        publicCode: error.code,
        httpStatus: reason === "missing-pack" ? 404 : 400,
        detail: { reason, section, index },
      }
    }
    case "tavern/CheckpointRefused":
      return {
        facts: rejected,
        publicCode: error.detail.code,
        httpStatus: error.detail.code === "no-checkpoint" ? 404 : 409,
        detail: error.detail,
      }
    case "tavern/PreviewError":
      return { facts: rejected, publicCode: error.code, httpStatus: error.status }
    case "tavern/PackPaletteError":
      return { facts: rejected, publicCode: error.code, httpStatus: 400 }
    case "tavern/RunOver": // POST / answers it 204 itself (serve.ts); anywhere else, a conflict
      return { facts: rejected, publicCode: "run-over", httpStatus: 409 }
    case "tavern/MissingPack":
      return { facts: rejected, httpStatus: routeStatus, publicCode: "missing-pack" }
    case "tavern/InvalidRequest":
      if (message === "card-changed" || message === "asset-changed")
        return { facts: { code: message, message }, httpStatus: 409 }
      return { facts: rejected, httpStatus: routeStatus }
    case "tavern/AssetValidationError":
    case "tavern/Rejected":
      return { facts: rejected, httpStatus: routeStatus }
    case "tavern/LibraryHeld":
    case "tavern/HostSilent":
      return { facts: { code: error.code, message, pid: error.pid, file: error.file }, httpStatus: 409 }
    case "tavern/LibraryNewer":
      return {
        facts: { code: error.code, message, version: error.version, supported: error.supported },
        httpStatus: 409,
      }
    case "tavern/LibraryOlder":
      return {
        facts: { code: error.code, message, version: error.version, supported: error.supported, file: error.file },
        httpStatus: 409,
      }
    case "tavern/HostNotScripted":
      return { facts: { code: error.code, message, host: error.url }, httpStatus: 409 }
    case "tavern/Unreachable":
      return { facts: { code: error.code, message, host: error.url, errno: systemCode(error.cause) }, httpStatus: 502 }
    case "tavern/Answered":
      return {
        facts: {
          code: isServerCode(error.code) || isFaultCode(error.code) ? error.code : "rejected",
          message,
          status: error.status,
          ...(error.host !== undefined && { host: error.host }),
          ...(error.revision !== undefined && { revision: error.revision }),
        },
        publicCode: error.code,
        httpStatus: error.status,
      }
    case "tavern/Failed":
      return { facts: error, httpStatus: routeStatus }
    case "tavern/IncompleteStream":
      return { facts: { code: "upstream", message }, httpStatus: 502 }
    case "tavern/CapabilityError":
      return capability(error, message)
  }
}

/** A capability called alone: its own code on the wire with the capability it names; a model's fault is worded as any
 *  model call's (its facts the provider's), a missing model as `no-model`, the rest as the refusal it is. */
function capability(error: CapabilityError, message: string): Diagnosis {
  const detail = { capability: error.capability }
  switch (error.code) {
    case "no-model": {
      // the role and the work, when it was one of those that had none (env.ts `asCapabilityError`)
      const { agent, work } = (error.fault ?? {}) as { agent?: string; work?: string }
      const whose = { ...(agent && { agent }), ...(work && { work }) }
      return { facts: { code: "no-model", message, ...whose }, httpStatus: 400, detail: { ...detail, ...whose } }
    }
    case "protocol-conflict":
      return {
        facts: { code: error.code, message },
        httpStatus: 409,
        detail: { ...detail, conflicts: (error.fault as Fault)?.conflicts },
      }
    case "model-fault": {
      const fault = error.fault as Fault | undefined // asCapabilityError keeps the provider's facts (fault.ts readFault)
      return {
        facts: fault ? { ...fault, message: mask(fault.message) } : { code: "upstream", message },
        publicCode: error.code,
        httpStatus: 502,
        detail: { ...detail, ...(fault && { fault: fault.code }) },
      }
    }
    case "policy-conflict":
    case "conflict":
      return { facts: { code: "rejected", message }, publicCode: error.code, httpStatus: 409, detail }
    default:
      return { facts: { code: "rejected", message }, publicCode: error.code, httpStatus: 400, detail }
  }
}

const systemCode = (e: unknown) =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined

export const diagnose = (cause: unknown, routeStatus = 400): Diagnosis => {
  const e = Cause.isCause(cause) ? Cause.squash(cause) : cause
  if (isDomain(e)) return domain(e, routeStatus)
  if (e instanceof Error && "code" in e) {
    if (e.code === "EADDRINUSE") {
      const port =
        "port" in e && typeof e.port === "number"
          ? e.port
          : Number(/\bport (\d+)/i.exec(e.message)?.[1] ?? /:(\d+)\s*$/.exec(e.message)?.[1] ?? NaN)
      return {
        facts: {
          code: "port-in-use",
          message: e.message,
          errno: e.code,
          ...(Number.isFinite(port) && { port }),
          ...("address" in e && typeof e.address === "string" && { host: e.address }),
        },
        httpStatus: 409,
      }
    }
    if (e.code === "ENOENT" && "path" in e && typeof e.path === "string")
      return { facts: { code: "no-file", message: e.message, errno: e.code, file: e.path }, httpStatus: 404 }
  }
  const facts = readFault(e)
  if (facts.code === "protocol-conflict") return { facts, httpStatus: 409, detail: { conflicts: facts.conflicts } }
  return { facts, httpStatus: facts.code === "internal" ? 500 : 502 }
}

/** Only these fields leave the host. Internal details stay in the server diagnostics. */
export const publicFailure = ({ facts, publicCode, detail }: Diagnosis) => ({
  code: publicCode ?? facts.code,
  message: facts.code === "internal" ? "" : facts.message,
  ...(facts.code === "upstream" && { status: facts.status, body: facts.body, requestId: facts.requestId }),
  ...detail,
})
export const factsOf = (cause: unknown) => diagnose(cause).facts
