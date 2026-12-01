import type { ConnectionCode } from "./providers.ts"

export const connectionCodes: Record<ConnectionCode, true> = {
  "provider-missing": true,
  "provider-disabled": true,
  "provider-no-model": true,
  "provider-no-endpoint": true,
  "provider-no-key": true,
  "url-empty": true,
  "url-invalid": true,
  "url-scheme": true,
  "url-credentials": true,
  "url-fragment": true,
  "url-query": true,
  "url-operation": true,
  "url-origin": true,
}
