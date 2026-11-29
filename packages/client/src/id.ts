// Editable asset IDs must also work on phones connected over plain HTTP.
let made = 0
export const newId = (kind: string) => `${kind}-${Date.now().toString(36)}${(made++).toString(36)}`
