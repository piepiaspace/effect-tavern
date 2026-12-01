import { Schema } from "effect"
const storedId = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())
export const ProviderId = storedId.pipe(Schema.brand("ProviderId"))
export type ProviderId = typeof ProviderId.Type
export const SecretId = storedId.pipe(Schema.brand("SecretId"))
export type SecretId = typeof SecretId.Type
export const ModelId = Schema.String.pipe(Schema.brand("ModelId"))
export type ModelId = typeof ModelId.Type
