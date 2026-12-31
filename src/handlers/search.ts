import { Context } from 'hono'
import { Env } from '../index'

// GET /search?q=&scope=all|upcoming|past&limit=&offset=&providerId=&rocketId=&year=
//
// Searches `launch_index` (every LL2 launch, past and upcoming — see launch-index.ts).
// Reads only from D1, so it never spends LL2 API budget.
//
//   q          free text; every word must match (as a prefix) somewhere in the launch's
//              name, mission, rocket, provider, pad, location or country. Empty q lists
//              launches (newest first, or soonest first for scope=upcoming).
//   scope      all (default) | upcoming | past
//   limit      1–50, default 20
//   offset     for paging
//   providerId LL2 agency id        rocketId  LL2 launcher configuration id
//   year       calendar year (UTC) of the NET
//
// Response: { total, limit, offset, results: [ { id, name, ... } ] }
// `id` is the LL2 launch UUID, the same id the app uses to open launch detail.

const MAX_LIMIT = 50
const DEFAULT_LIMIT = 20
const MAX_TERMS = 8
const MAX_QUERY_LENGTH = 100

// LL2 status ids: 1 Go, 2 TBD, 3 Success, 4 Failure, 5 Hold, 6 In Flight, 7 Partial Failure, 8 TBC
const UPCOMING_STATUSES = [1, 2, 5, 6, 8]
const PAST_STATUSES = [3, 4, 7]

// Matches LL2's own timestamp format (no fractional seconds) — the iOS client's
// ISO8601 parser rejects the ".SSS" suffix Date.toISOString() adds.
function toLL2ISOString(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Turns free text into a safe FTS5 MATCH expression.
 * "falcon 9 vandenb"  →  "falcon"* AND "9"* AND "vandenb"*
 * Anything that isn't a letter or number is dropped, so user input can never
 * inject FTS operators (", *, :, NEAR, OR, parentheses...).
 */
export function toMatchExpression(q: string): string | null {
  const terms = (q.slice(0, MAX_QUERY_LENGTH).match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MAX_TERMS)
  if (terms.length === 0) return null
  return terms.map(t => `"${t}"*`).join(' AND ')
}

function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(value ?? '', 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

interface Row {
  id: string
  name: string
  mission_name: string | null
  mission_type: string | null
  rocket: string | null
  rocket_config_id: number | null
  provider: string | null
  provider_id: number | null
  pad: string | null
  location: string | null
  country: string | null
  t0: number | null
  status_id: number
  status_abbrev: string | null
  image_url: string | null
}

export async function handleSearch(c: Context<{ Bindings: Env }>) {
  const q = (c.req.query('q') ?? '').trim()
  const scope = c.req.query('scope') ?? 'all'
  if (!['all', 'upcoming', 'past'].includes(scope)) {
    return c.json({ error: 'scope must be all, upcoming or past' }, 400)
  }
  const limit = clampInt(c.req.query('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT)
  const offset = clampInt(c.req.query('offset'), 0, 0, 100_000)

  const match = q ? toMatchExpression(q) : null
  if (q && !match) {
    // Text was entered but contains no searchable characters (e.g. "!!!").
    return c.json({ total: 0, limit, offset, results: [] })
  }

  // Build the WHERE clause from optional filters. Everything is bound, never interpolated.
  const where: string[] = []
  const binds: (string | number)[] = []

  if (match) { where.push('launch_index_fts MATCH ?'); binds.push(match) }
  if (scope === 'upcoming') where.push(`li.status_id IN (${UPCOMING_STATUSES.join(',')})`)
  if (scope === 'past') where.push(`li.status_id IN (${PAST_STATUSES.join(',')})`)

  const providerId = Number.parseInt(c.req.query('providerId') ?? '', 10)
  if (Number.isFinite(providerId)) { where.push('li.provider_id = ?'); binds.push(providerId) }
  const rocketId = Number.parseInt(c.req.query('rocketId') ?? '', 10)
  if (Number.isFinite(rocketId)) { where.push('li.rocket_config_id = ?'); binds.push(rocketId) }
  const year = Number.parseInt(c.req.query('year') ?? '', 10)
  if (Number.isFinite(year) && year >= 1950 && year <= 2100) {
    where.push('li.t0 >= ? AND li.t0 < ?')
    binds.push(Date.UTC(year, 0, 1) / 1000, Date.UTC(year + 1, 0, 1) / 1000)
  }

  const from = match
    ? 'FROM launch_index_fts JOIN launch_index li ON li.rowid = launch_index_fts.rowid'
    : 'FROM launch_index li'
  const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : ''

  // Ordering: text searches rank by relevance (name matches weigh most), then newest first.
  // Browsing/upcoming lists are purely chronological. NULL NETs always sort last.
  let orderSQL: string
  if (match) {
    // bm25 weights follow the FTS column order: name, mission_name, mission_type, orbit, rocket,
    // rocket_family, provider, provider_abbrev, pad, location, country.
    orderSQL = 'ORDER BY bm25(launch_index_fts, 10, 6, 1, 1, 4, 2, 3, 3, 1, 1, 1), (li.t0 IS NULL), li.t0 DESC'
  } else if (scope === 'upcoming') {
    orderSQL = 'ORDER BY (li.t0 IS NULL), li.t0 ASC'
  } else {
    orderSQL = 'ORDER BY (li.t0 IS NULL), li.t0 DESC'
  }

  const [countRow, page] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS n ${from} ${whereSQL}`).bind(...binds).first<{ n: number }>(),
    c.env.DB.prepare(
      `SELECT li.id, li.name, li.mission_name, li.mission_type, li.rocket, li.rocket_config_id, li.provider,
              li.provider_id, li.pad, li.location, li.country, li.t0, li.status_id, li.status_abbrev, li.image_url
       ${from} ${whereSQL} ${orderSQL} LIMIT ? OFFSET ?`
    ).bind(...binds, limit, offset).all<Row>(),
  ])

  return c.json({
    total: countRow?.n ?? 0,
    limit,
    offset,
    results: page.results.map(r => ({
      id: r.id,
      name: r.name,
      missionName: r.mission_name,
      missionType: r.mission_type,
      rocket: r.rocket,
      rocketId: r.rocket_config_id,
      provider: r.provider,
      providerId: r.provider_id,
      pad: r.pad,
      location: r.location,
      country: r.country,
      net: r.t0 != null ? toLL2ISOString(r.t0) : null,
      statusId: r.status_id,
      status: r.status_abbrev,
      imageUrl: r.image_url,
    })),
  })
}
