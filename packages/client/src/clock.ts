// A moment as the settings and checkpoints write it: the time alone today, the date before it on any other day.
const pad2 = (n: number) => String(n).padStart(2, "0")

/** `timestamp` in seconds or milliseconds. */
export const formatTime = (timestamp: number): string => {
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp
  const d = new Date(ms)
  const now = new Date()
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return time
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`
}
