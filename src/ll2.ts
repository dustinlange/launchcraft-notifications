// Launch Library 2 API client
// Docs: https://ll.thespacedevs.com/docs/

const LL2_BASE = 'https://ll.thespacedevs.com/2.3.0'

// Subset of the LL2 launch object we care about
export interface LL2Launch {
  id: string
  name: string
  net: string | null           // ISO8601 datetime; can be null if NET unknown
  window_start: string | null
  window_end: string | null
  status: { id: number; abbrev: string }
  image: { image_url: string } | null
  rocket: {
    configuration: { name: string; image: { image_url: string } | null }
    launcher_stage: Array<{
      landing: {
        success: boolean | null
        landing_location: { abbrev: string } | null
        type: { id: number } | null
      } | null
    }> | null
  }
  pad: { name: string; location: { id: number; name: string } }
  launch_service_provider: {
    id: number
    name: string
    logo_url: string | null   // deprecated in LL2 v2.3.0 — usually null; use logo.image_url as fallback
    logo: { id: number; name: string; image_url: string } | null
    social_logo: { id: number; name: string; image_url: string } | null  // square icon for Live Activity
  } | null
  mission: { name: string; description: string; is_crewed: boolean } | null
  mission_patches: Array<{ priority: number; image_url: string }> | null
  timeline: LL2TimelineEvent[] | null
  webcast_live: boolean | null
}

export interface LL2TimelineEvent {
  type: { abbrev: string }
  relative_time: string  // ISO 8601 duration e.g. "-PT38M" or "PT1M20S"
}

export function mapT0(net: string | null): number | null {
  if (!net) return null
  const ts = Date.parse(net)
  return isNaN(ts) ? null : Math.floor(ts / 1000)
}

// Parse ISO 8601 duration e.g. "-PT38M", "PT1M20S", "-PT1H2M30S" → signed seconds
export function parseRelativeTime(rel: string): number {
  const neg = rel.startsWith('-')
  const s = rel.replace(/^-/, '')
  const h = Number(s.match(/(\d+)H/)?.[1] ?? 0)
  const m = Number(s.match(/(\d+)M/)?.[1] ?? 0)
  const sec = Number(s.match(/(\d+)S/)?.[1] ?? 0)
  const total = h * 3600 + m * 60 + sec
  return neg ? -total : total
}

export interface LL2Event {
  id: number
  name: string
  type: { id: number; name: string } | null
  description: string | null
  location: string | null
  date: string | null       // ISO8601 datetime
  feature_image: string | null  // full-size image URL from LL2
}

export interface LL2Astronaut {
  id: number
  name: string
  status: { id: number; name: string } | null
  agency: { id: number; name: string } | null
  flights_count: number | null
  in_space: boolean
  image: { image_url: string; thumbnail_url: string } | null
}

/// Where an astronaut in space is. Same raw values as the iOS app's
/// `AstronautLocation`, which sends them as a feed subscription's location.
export type AstronautLocation = 'iss' | 'tiangong' | 'free_flying'

export const ASTRONAUT_LOCATIONS: readonly AstronautLocation[] = ['iss', 'tiangong', 'free_flying']

export interface LL2AstronautFlight {
  net: string | null
  program: { name: string | null }[] | null
}

/// The location of the flight an astronaut is on (or just returned from):
/// their latest launch that has already happened. A station program wins;
/// any other flight is free-flying. null when there's no such flight.
/// Keep in sync with the iOS app's `Astronaut.currentLocation`.
export function astronautLocationFromFlights(flights: LL2AstronautFlight[], now = Date.now()): AstronautLocation | null {
  let latest: { flight: LL2AstronautFlight; time: number } | null = null
  for (const flight of flights) {
    const time = flight.net ? Date.parse(flight.net) : NaN
    if (Number.isNaN(time) || time > now) continue
    if (!latest || time > latest.time) latest = { flight, time }
  }
  if (!latest) return null
  const programs = (latest.flight.program ?? []).map(p => (p.name ?? '').toLowerCase())
  if (programs.some(n => n.includes('international space station'))) return 'iss'
  if (programs.some(n => n.includes('tiangong'))) return 'tiangong'
  return 'free_flying'
}

export interface LL2Client {
  getUpcomingLaunches(limit?: number): Promise<LL2Launch[]>
  getLaunch(id: string): Promise<LL2Launch | null>
  getLaunchesByIds(ids: string[]): Promise<LL2Launch[]>
  getUpcomingEvents(limit?: number): Promise<LL2Event[]>
  getAstronauts(limit?: number): Promise<LL2Astronaut[]>
  getAstronautFlights(id: number): Promise<LL2AstronautFlight[]>
}

// LL2's list endpoint doesn't support id__in/ids, but the plain `id` filter
// quietly accepts a comma-separated list (undocumented, verified against the
// live API) — one request in, one page of matches out, in whatever order LL2
// returns them (not necessarily the order requested).
// Chunked defensively so a very long subscribed-launch backlog can't produce
// an unreasonably long query string.
const ID_BATCH_SIZE = 50

export function createLL2Client(apiKey: string): LL2Client {
  const headers = {
    'Authorization': `Token ${apiKey}`,
    'Content-Type': 'application/json',
  }

  return {
    async getUpcomingLaunches(limit = 50): Promise<LL2Launch[]> {
      // status=1 (Go), 2 (TBD), 3 (TBC), 8 (Hold), 5 (In Flight)
      const url = `${LL2_BASE}/launches/upcoming/?limit=${limit}&ordering=net&status__ids=1,2,3,5,8&mode=detailed`
      console.log(`LL2 GET ${url}`)
      const res = await fetch(url, { headers })
      console.log(`LL2 upcoming response: ${res.status}`)
      if (!res.ok) throw new Error(`LL2 upcoming fetch failed: ${res.status}`)
      const data = await res.json<{ results: LL2Launch[] }>()
      return data.results
    },

    async getLaunch(id: string): Promise<LL2Launch | null> {
      const url = `${LL2_BASE}/launches/${id}/?mode=detailed`
      console.log(`LL2 GET ${url}`)
      const res = await fetch(url, { headers })
      console.log(`LL2 launch/${id} response: ${res.status}`)
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`LL2 launch fetch failed: ${res.status}`)
      return res.json<LL2Launch>()
    },

    async getLaunchesByIds(ids: string[]): Promise<LL2Launch[]> {
      if (ids.length === 0) return []
      const results: LL2Launch[] = []
      for (let i = 0; i < ids.length; i += ID_BATCH_SIZE) {
        const batch = ids.slice(i, i + ID_BATCH_SIZE)
        const url = `${LL2_BASE}/launches/?id=${batch.join(',')}&mode=detailed&limit=${batch.length}`
        console.log(`LL2 GET ${url}`)
        const res = await fetch(url, { headers })
        console.log(`LL2 launches-by-ids response: ${res.status}`)
        if (!res.ok) throw new Error(`LL2 launches-by-ids fetch failed: ${res.status}`)
        const data = await res.json<{ results: LL2Launch[] }>()
        results.push(...data.results)
      }
      return results
    },

    async getUpcomingEvents(limit = 100): Promise<LL2Event[]> {
      const url = `${LL2_BASE}/events/upcoming/?limit=${limit}&ordering=date`
      console.log(`LL2 GET ${url}`)
      const res = await fetch(url, { headers })
      console.log(`LL2 events response: ${res.status}`)
      if (!res.ok) throw new Error(`LL2 events fetch failed: ${res.status}`)
      const data = await res.json<{ results: LL2Event[] }>()
      return data.results
    },

    async getAstronauts(limit = 200): Promise<LL2Astronaut[]> {
      // status_ids=1 filters to Active astronauts only (~160 people), excluding retired/deceased.
      // Correct LL2 parameter name is status_ids (no double-underscore), same pattern as launch status_ids.
      const url = `${LL2_BASE}/astronauts/?limit=${limit}&status_ids=1&ordering=id`
      console.log(`LL2 GET ${url}`)
      const res = await fetch(url, { headers })
      console.log(`LL2 astronauts response: ${res.status}`)
      if (!res.ok) throw new Error(`LL2 astronauts fetch failed: ${res.status}`)
      const data = await res.json<{ results: LL2Astronaut[] }>()
      return data.results
    },

    async getAstronautFlights(id: number): Promise<LL2AstronautFlight[]> {
      // The detail endpoint includes each flight with its programs, which
      // tell which station (if any) the flight went to.
      const url = `${LL2_BASE}/astronauts/${id}/?mode=detailed`
      console.log(`LL2 GET ${url}`)
      const res = await fetch(url, { headers })
      console.log(`LL2 astronaut detail response: ${res.status}`)
      if (!res.ok) throw new Error(`LL2 astronaut detail fetch failed: ${res.status}`)
      const data = await res.json<{ flights?: LL2AstronautFlight[] }>()
      return data.flights ?? []
    },
  }
}
