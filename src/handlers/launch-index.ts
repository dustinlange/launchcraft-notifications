// Builds and maintains `launch_index`, the searchable copy of every LL2 launch.
//
// Two jobs, both driven by the cron in index.ts:
//   1. backfillStep      — walks the whole LL2 launch history newest → oldest, one page per call.
//   2. incrementalSync   — once the backfill is done, pulls launches LL2 changed since the last sync.
//
// Production safety: this shares the LL2 API key (500 requests/hour) with the
// live poller, so every call here is rationed:
//   - at most ONE LL2 request per cron run for the backfill,
//   - a hard cap of MAX_CALLS_PER_HOUR across both jobs,
//   - exponential back-off on 429 / errors (15 min → 2 h),
//   - an admin pause switch (POST /admin/launch-index { action: "pause" }).

import { Context } from 'hono'
import { Env } from '../index'
import { mapT0 } from '../ll2'

export const LL2_BASE = 'https://ll.thespacedevs.com/2.3.0'
const PAGE_SIZE = 100
const MAX_CALLS_PER_HOUR = 40       // ~8% of the 500/hour key budget
const INCREMENTAL_INTERVAL_S = 1800 // 30 min between incremental syncs
const INCREMENTAL_MAX_PAGES = 3
const BACKOFF_BASE_S = 900          // 15 min
const BACKOFF_MAX_S = 7200          // 2 h

// ─── LL2 shape (normal mode) ─────────────────────────────────────────────────

interface LL2IndexLaunch {
  id: string
  name: string
  slug?: string | null
  net: string | null
  last_updated?: string | null
  status?: { id: number; abbrev?: string | null } | null
  image?: { image_url?: string | null } | null
  launch_service_provider?: {
    id: number
    name: string
    abbrev?: string | null
    type?: { name?: string | null } | null
  } | null
  rocket?: {
    configuration?: {
      id: number
      name?: string | null
      full_name?: string | null
      families?: Array<{ name?: string | null }> | null
    } | null
  } | null
  mission?: {
    name?: string | null
    type?: string | null
    orbit?: { name?: string | null; abbrev?: string | null } | null
  } | null
  pad?: {
    name?: string | null
    country?: { name?: string | null } | null
    location?: { id: number; name?: string | null } | null
  } | null
}

// ─── Mapping ─────────────────────────────────────────────────────────────────

export interface IndexRow {
  id: string
  name: string
  slug: string | null
  mission_name: string | null
  mission_type: string | null
  orbit: string | null
  orbit_abbrev: string | null
  rocket: string | null
  rocket_config_id: number | null
  rocket_family: string | null
  provider: string | null
  provider_abbrev: string | null
  provider_id: number | null
  provider_type: string | null
  pad: string | null
  location: string | null
  location_id: number | null
  country: string | null
  t0: number | null
  status_id: number
  status_abbrev: string | null
  image_url: string | null
  ll2_last_updated: number | null
}

export function toIndexRow(l: LL2IndexLaunch): IndexRow {
  const cfg = l.rocket?.configuration
  return {
    id: l.id,
    name: l.name,
    slug: l.slug ?? null,
    mission_name: l.mission?.name ?? null,
    mission_type: l.mission?.type ?? null,
    orbit: l.mission?.orbit?.name ?? null,
    orbit_abbrev: l.mission?.orbit?.abbrev ?? null,
    rocket: cfg?.full_name || cfg?.name || null,
    rocket_config_id: cfg?.id ?? null,
    rocket_family: cfg?.families?.[0]?.name ?? null,
    provider: l.launch_service_provider?.name ?? null,
    provider_abbrev: l.launch_service_provider?.abbrev ?? null,
    provider_id: l.launch_service_provider?.id ?? null,
    provider_type: l.launch_service_provider?.type?.name ?? null,
    pad: l.pad?.name ?? null,
    location: l.pad?.location?.name ?? null,
    location_id: l.pad?.location?.id ?? null,
    country: l.pad?.country?.name ?? null,
    t0: mapT0(l.net),
    status_id: l.status?.id ?? 1,
    status_abbrev: l.status?.abbrev ?? null,
    image_url: l.image?.image_url ?? null,
    ll2_last_updated: mapT0(l.last_updated ?? null),
  }
}

const UPSERT_SQL = `
  INSERT INTO launch_index (
    id, name, slug, mission_name, mission_type, orbit, orbit_abbrev, rocket, rocket_config_id, rocket_family,
    provider, provider_abbrev, provider_id, provider_type, pad, location, location_id, country,
    t0, status_id, status_abbrev, image_url, ll2_last_updated, indexed_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, unixepoch())
  ON CONFLICT(id) DO UPDATE SET
    name=excluded.name, slug=excluded.slug, mission_name=excluded.mission_name, mission_type=excluded.mission_type,
    orbit=excluded.orbit, orbit_abbrev=excluded.orbit_abbrev, rocket=excluded.rocket,
    rocket_config_id=excluded.rocket_config_id, rocket_family=excluded.rocket_family,
    provider=excluded.provider, provider_abbrev=excluded.provider_abbrev, provider_id=excluded.provider_id,
    provider_type=excluded.provider_type, pad=excluded.pad, location=excluded.location,
    location_id=excluded.location_id, country=excluded.country, t0=excluded.t0,
    status_id=excluded.status_id, status_abbrev=excluded.status_abbrev, image_url=excluded.image_url,
    ll2_last_updated=excluded.ll2_last_updated, indexed_at=unixepoch()
`

async function upsertRows(env: Env, rows: IndexRow[]): Promise<void> {
  if (rows.length === 0) return
  const stmts = rows.map(r =>
    env.DB.prepare(UPSERT_SQL).bind(
      r.id, r.name, r.slug, r.mission_name, r.mission_type, r.orbit, r.orbit_abbrev, r.rocket, r.rocket_config_id,
      r.rocket_family, r.provider, r.provider_abbrev, r.provider_id, r.provider_type, r.pad, r.location,
      r.location_id, r.country, r.t0, r.status_id, r.status_abbrev, r.image_url, r.ll2_last_updated,
    )
  )
  await env.DB.batch(stmts)
}

// ─── State helpers ───────────────────────────────────────────────────────────

export async function getState(env: Env): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare('SELECT key, value FROM launch_index_state').all<{ key: string; value: string | null }>()
  const out: Record<string, string> = {}
  for (const r of results) if (r.value != null) out[r.key] = r.value
  return out
}

export async function setState(env: Env, values: Record<string, string | number | null>): Promise<void> {
  const stmts = Object.entries(values).map(([k, v]) =>
    env.DB.prepare(
      `INSERT INTO launch_index_state (key, value, updated_at) VALUES (?, ?, unixepoch())
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=unixepoch()`
    ).bind(k, v == null ? null : String(v))
  )
  await env.DB.batch(stmts)
}

/** Counts one LL2 call against the hourly cap. Returns false if the cap is reached. */
export function takeBudget(state: Record<string, string>, now: number): { ok: boolean; updates: Record<string, number> } {
  let windowStart = Number(state.window_start ?? 0)
  let count = Number(state.window_count ?? 0)
  if (now - windowStart >= 3600) { windowStart = now; count = 0 }
  if (count >= MAX_CALLS_PER_HOUR) return { ok: false, updates: { window_start: windowStart, window_count: count } }
  return { ok: true, updates: { window_start: windowStart, window_count: count + 1 } }
}

async function fetchPage(env: Env, query: string): Promise<{ status: number; retryAfter: number | null; data: { count?: number; next?: string | null; results: LL2IndexLaunch[] } | null }> {
  const url = `${LL2_BASE}/launches/?${query}`
  console.log(`[launch-index] LL2 GET ${url}`)
  const res = await fetch(url, { headers: { Authorization: `Token ${env.LL2_API_KEY}`, 'Content-Type': 'application/json' } })
  const retryAfterHeader = Number(res.headers.get('Retry-After'))
  const retryAfter = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : null
  if (!res.ok) return { status: res.status, retryAfter, data: null }
  return { status: res.status, retryAfter, data: await res.json() }
}

export async function recordFailure(env: Env, state: Record<string, string>, now: number, status: number, retryAfter: number | null) {
  const failures = Number(state.failures ?? 0) + 1
  const backoff = Math.min(BACKOFF_MAX_S, Math.max(retryAfter ?? 0, BACKOFF_BASE_S * 2 ** (failures - 1)))
  console.error(`[launch-index] LL2 returned ${status}; backing off ${backoff}s (failure #${failures})`)
  await setState(env, { failures, next_at: now + backoff, last_error: `HTTP ${status} at ${new Date(now * 1000).toISOString()}` })
}

// ─── Backfill ────────────────────────────────────────────────────────────────

/**
 * Fetches ONE page of history (newest → oldest) and upserts it. Cheap to call
 * every cron tick: it returns immediately when paused, done, backing off or
 * over the hourly cap.
 */
export async function backfillStep(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const state = await getState(env)

  if (state.paused === '1' || state.backfill_done === '1') return
  if (now < Number(state.next_at ?? 0)) return
  const budget = takeBudget(state, now)
  if (!budget.ok) return

  // Cursor = oldest NET processed so far, plus how many rows at exactly that NET are already done.
  // LL2 has many launches with identical placeholder dates (year-end NETs, date-only history), so a
  // bare timestamp cursor would either loop on or skip tied rows. `id` is a stable tie-breaker.
  const cursor = state.backfill_cursor ?? null
  const tieOffset = Number(state.backfill_tie_offset ?? 0)
  const params = new URLSearchParams({ ordering: '-net,id', limit: String(PAGE_SIZE) })
  if (cursor) {
    params.set('net__lte', cursor)
    if (tieOffset > 0) params.set('offset', String(tieOffset))
  }

  await setState(env, budget.updates)
  const page = await fetchPage(env, params.toString())
  if (!page.data) { await recordFailure(env, state, now, page.status, page.retryAfter); return }

  const launches = page.data.results
  await upsertRows(env, launches.map(toIndexRow))

  const total = Number(state.backfill_total ?? 0)
  const processed = Number(state.backfill_processed ?? 0) + launches.length
  const finished = launches.length < PAGE_SIZE || !page.data.next

  const updates: Record<string, string | number | null> = {
    failures: 0, next_at: 0, last_error: null,
    // LL2's count shrinks as the cursor advances, so keep the grand total from the first page only.
    backfill_total: cursor ? total : (page.data.count ?? total),
    backfill_processed: processed,
  }
  if (finished) {
    updates.backfill_done = 1
    updates.last_sync = now  // incremental sync takes over from here
    console.log(`[launch-index] backfill complete (${processed} fetched)`)
  } else {
    const lastNet = launches[launches.length - 1]?.net ?? null
    if (lastNet) {
      const tiedAtEnd = launches.filter(l => l.net === lastNet).length
      // Whole page tied at the old cursor → keep going through that tie; otherwise restart the tie count.
      updates.backfill_tie_offset = lastNet === cursor ? tieOffset + launches.length : tiedAtEnd
      updates.backfill_cursor = lastNet
    }
  }
  await setState(env, updates)
}

// ─── Incremental sync ────────────────────────────────────────────────────────

/** After the backfill, picks up launches LL2 changed (new, rescheduled, status changes). */
export async function incrementalSync(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const state = await getState(env)

  if (state.paused === '1' || state.backfill_done !== '1') return
  if (now < Number(state.next_at ?? 0)) return
  if (now - Number(state.last_sync ?? 0) < INCREMENTAL_INTERVAL_S) return

  // Overlap by 5 minutes so a launch updated mid-sync is never missed.
  const since = new Date((Number(state.last_sync ?? now) - 300) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  let working = state
  let offset = 0

  for (let pageNo = 0; pageNo < INCREMENTAL_MAX_PAGES; pageNo++) {
    const budget = takeBudget(working, now)
    if (!budget.ok) return
    working = { ...working, ...Object.fromEntries(Object.entries(budget.updates).map(([k, v]) => [k, String(v)])) }
    await setState(env, budget.updates)

    const params = new URLSearchParams({
      ordering: '-last_updated', limit: String(PAGE_SIZE), last_updated__gte: since, offset: String(offset),
    })
    const page = await fetchPage(env, params.toString())
    if (!page.data) { await recordFailure(env, state, now, page.status, page.retryAfter); return }

    await upsertRows(env, page.data.results.map(toIndexRow))
    offset += page.data.results.length
    if (page.data.results.length < PAGE_SIZE || !page.data.next) break
  }
  await setState(env, { last_sync: now, failures: 0, next_at: 0, last_error: null })
}

// ─── Admin: status / pause / resume / reset ──────────────────────────────────

export async function handleLaunchIndexStatus(c: Context<{ Bindings: Env }>) {
  const state = await getState(c.env)
  const row = await c.env.DB.prepare(
    'SELECT COUNT(*) AS n, MIN(t0) AS oldest, MAX(t0) AS newest FROM launch_index'
  ).first<{ n: number; oldest: number | null; newest: number | null }>()
  return c.json({
    indexed: row?.n ?? 0,
    oldest_t0: row?.oldest ?? null,
    newest_t0: row?.newest ?? null,
    backfill_done: state.backfill_done === '1',
    backfill_total: Number(state.backfill_total ?? 0) || null,
    backfill_processed: Number(state.backfill_processed ?? 0),
    paused: state.paused === '1',
    failures: Number(state.failures ?? 0),
    next_attempt_at: Number(state.next_at ?? 0) || null,
    last_error: state.last_error ?? null,
    last_sync: Number(state.last_sync ?? 0) || null,
    calls_this_hour: Number(state.window_count ?? 0),
    max_calls_per_hour: MAX_CALLS_PER_HOUR,
  })
}

export async function handleLaunchIndexControl(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ action?: string }>().catch(() => ({} as { action?: string }))
  switch (body.action) {
    case 'pause':
      await setState(c.env, { paused: 1 })
      break
    case 'resume':
      await setState(c.env, { paused: 0, failures: 0, next_at: 0 })
      break
    case 'reset':  // start the backfill over (rows already indexed are kept and simply re-upserted)
      await setState(c.env, {
        backfill_done: 0, backfill_cursor: null, backfill_tie_offset: 0, backfill_processed: 0,
        backfill_total: 0, failures: 0, next_at: 0, last_error: null,
      })
      break
    default:
      return c.json({ error: 'action must be pause, resume or reset' }, 400)
  }
  return handleLaunchIndexStatus(c)
}
