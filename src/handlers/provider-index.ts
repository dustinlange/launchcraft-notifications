// Builds and refreshes `provider_index`, the searchable copy of every LL2 agency.
//
// Driven by the cron in index.ts, one page per run. It shares launch-index.ts's hourly call
// budget, back-off and pause switch. Agencies rarely change, so once the whole list has been
// read it isn't read again for a week.

import { Env } from '../index'
import { LL2_BASE, getState, setState, takeBudget, recordFailure } from './launch-index'

const PAGE_SIZE = 100
const REFRESH_INTERVAL_S = 7 * 24 * 3600

interface LL2Logo {
  image_url?: string | null
  thumbnail_url?: string | null
}

interface LL2Agency {
  id: number
  name: string
  abbrev?: string | null
  type?: { name?: string | null } | null
  country?: Array<{ name?: string | null }> | null
  logo?: LL2Logo | null
  social_logo?: LL2Logo | null
  administrator?: string | null   // title and name, e.g. "CEO: Elon Musk"
}

const logoURL = (logo?: LL2Logo | null) => logo?.thumbnail_url ?? logo?.image_url ?? null

const UPSERT_SQL = `
  INSERT INTO provider_index (id, name, abbrev, type, country, logo_url, social_logo_url, administrator, indexed_at)
  VALUES (?,?,?,?,?,?,?,?, unixepoch())
  ON CONFLICT(id) DO UPDATE SET
    name=excluded.name, abbrev=excluded.abbrev, type=excluded.type, country=excluded.country,
    logo_url=excluded.logo_url, social_logo_url=excluded.social_logo_url,
    administrator=excluded.administrator, indexed_at=unixepoch()
`

export async function providerIndexStep(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const state = await getState(env)

  if (state.paused === '1' || now < Number(state.next_at ?? 0)) return
  const offset = Number(state.provider_offset ?? 0)
  // Offset 0 means no pass is under way; start one only when the last is old enough.
  if (offset === 0 && now - Number(state.provider_last_full ?? 0) < REFRESH_INTERVAL_S) return
  const budget = takeBudget(state, now)
  if (!budget.ok) return
  await setState(env, budget.updates)

  const url = `${LL2_BASE}/agencies/?mode=normal&ordering=id&limit=${PAGE_SIZE}&offset=${offset}`
  console.log(`[provider-index] LL2 GET ${url}`)
  const res = await fetch(url, { headers: { Authorization: `Token ${env.LL2_API_KEY}`, 'Content-Type': 'application/json' } })
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('Retry-After'))
    await recordFailure(env, state, now, res.status, retryAfter > 0 ? retryAfter : null)
    return
  }
  const page = await res.json<{ next?: string | null; results: LL2Agency[] }>()

  if (page.results.length > 0) {
    await env.DB.batch(page.results.map(a => env.DB.prepare(UPSERT_SQL).bind(
      a.id, a.name, a.abbrev || null, a.type?.name ?? null,
      (a.country ?? []).map(c => c.name).filter(Boolean).join(', ') || null,
      logoURL(a.logo), logoURL(a.social_logo),
      a.administrator?.replace(/\s+/g, ' ').trim() || null,
    )))
  }

  const finished = !page.next || page.results.length === 0
  await setState(env, finished
    ? { provider_offset: 0, provider_last_full: now, failures: 0, next_at: 0, last_error: null }
    : { provider_offset: offset + page.results.length, failures: 0, next_at: 0, last_error: null })
}
