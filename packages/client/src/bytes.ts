/** A byte count as a person reads it. */
export const formatBytes = (n: number): string => {
  if (!Number.isFinite(n) || n <= 0) return "0 B"
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
