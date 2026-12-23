// A launch counts as imminent if its old T-0 is within 24 hours of now, in either
// direction: slips are often published shortly after the old T-0 has passed.
const WINDOW_SECONDS = 24 * 60 * 60

// Returns how long an imminent launch has slipped, e.g. "45 minutes", "2h 15m"
// or "1d 3h". Null when it isn't a delay or the launch wasn't imminent.
export function imminentDelay(prevT0: number | null, t0: number | null): string | null {
  if (prevT0 == null || t0 == null) return null
  const delaySeconds = t0 - prevT0
  const secondsUntilPrevT0 = prevT0 - Date.now() / 1000
  if (delaySeconds <= 60 || Math.abs(secondsUntilPrevT0) > WINDOW_SECONDS) return null
  return formatDelay(delaySeconds)
}

function formatDelay(seconds: number): string {
  const totalMinutes = Math.round(seconds / 60)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  const parts = ([[days, 'd', 'day'], [hours, 'h', 'hour'], [minutes, 'm', 'minute']] as const)
    .filter(([value]) => value > 0)
  // A single unit is spelled out; mixed units are abbreviated to keep titles short.
  if (parts.length === 1) {
    const [value, , word] = parts[0]
    return `${value} ${word}${value !== 1 ? 's' : ''}`
  }
  return parts.map(([value, short]) => `${value}${short}`).join(' ')
}
