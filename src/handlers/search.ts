import { Context } from 'hono'
import { Env } from '../index'

// GET /search?q=&scope=all|upcoming|past&limit=&offset=&providerId=&rocketId=&year=&outcome=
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
//   outcome    failure: only failures and partial failures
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
  if (c.req.query('outcome') === 'failure') where.push('li.status_id IN (4, 7)')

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
    orderSQL = 'ORDER BY (li.t0 IS NULL), li.t0 DESC, li.id'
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


// GET /search/entities?type=provider&q=&limit=&offset=
//
// Providers from provider_index (every LL2 agency) whose name, abbreviation or country matches
// every word of q (as a word prefix). Those with the most indexed launches come first.
//   { total, limit, offset, results: [ { id, name, country, logoUrl } ] }
// `id` is the LL2 agency id, usable as providerId on GET /search.
export async function handleSearchEntities(c: Context<{ Bindings: Env }>) {
  if (c.req.query('type') !== 'provider') return c.json({ error: 'type must be provider' }, 400)
  const limit = clampInt(c.req.query('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT)
  const offset = clampInt(c.req.query('offset'), 0, 0, 100_000)

  const q = (c.req.query('q') ?? '').slice(0, MAX_QUERY_LENGTH)
  // Letters and numbers only, so a term can't contain LIKE wildcards.
  const terms = (q.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MAX_TERMS)
  if (q.trim() && terms.length === 0) return c.json({ total: 0, limit, offset, results: [] })

  const haystack = "' ' || p.name || ' ' || COALESCE(p.abbrev, '') || ' ' || COALESCE(p.country, '') || ' ' || COALESCE(p.administrator, '')"
  const whereSQL = terms.length ? `WHERE ${terms.map(() => `(${haystack}) LIKE ?`).join(' AND ')}` : ''
  const binds = terms.map(term => `% ${term}%`)

  const [countRow, page] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM provider_index p ${whereSQL}`)
      .bind(...binds).first<{ n: number }>(),
    c.env.DB.prepare(
      `SELECT p.id, p.name, p.country, p.administrator, COALESCE(p.social_logo_url, p.logo_url) AS logoUrl
         FROM provider_index p
         LEFT JOIN (SELECT provider_id, COUNT(*) AS launches FROM launch_index GROUP BY provider_id) l
           ON l.provider_id = p.id
        ${whereSQL}
        ORDER BY COALESCE(l.launches, 0) DESC, p.name ASC
        LIMIT ? OFFSET ?`
    ).bind(...binds, limit, offset)
      .all<{ id: number; name: string; country: string | null; administrator: string | null; logoUrl: string | null }>(),
  ])

  return c.json({ total: countRow?.n ?? 0, limit, offset, results: page.results })
}


// GET /search/years
//
// The span of years the index covers, for the app's "Browse by Year" pages:
//   { minYear: 1957, maxYear: 2027 }
// minYear is the year of the oldest launch indexed so far, so it keeps moving back while the
// one-off backfill (launch-index.ts) is still running. Both are null if the index is empty.
export async function handleSearchYears(c: Context<{ Bindings: Env }>) {
  const row = await c.env.DB.prepare(
    `SELECT MIN(t0) AS minT, MAX(t0) AS maxT FROM launch_index WHERE t0 IS NOT NULL AND t0 >= ?`
  ).bind(Date.UTC(1950, 0, 1) / 1000).first<{ minT: number | null; maxT: number | null }>()
  const year = (t: number | null | undefined) => (t == null ? null : new Date(t * 1000).getUTCFullYear())
  return c.json({ minYear: year(row?.minT), maxYear: year(row?.maxT) })
}


// GET /search/year-stats?year=2026&limit=5
//
// Launch counts per provider for one calendar year (UTC, default: the current year), busiest
// providers first — the data behind the Search tab's bar chart:
//   { year, providers: [ { providerId, provider, abbrev, total, success, failure } ] }
// total counts every launch in the year, including ones still scheduled; success is status 3;
// failure is status 4 (failure) or 7 (partial failure).
export async function handleSearchYearStats(c: Context<{ Bindings: Env }>) {
  const requested = Number.parseInt(c.req.query('year') ?? '', 10)
  const year = Number.isFinite(requested) && requested >= 1950 && requested <= 2100
    ? requested
    : new Date().getUTCFullYear()
  const limit = clampInt(c.req.query('limit'), 5, 1, 20)

  const { results } = await c.env.DB.prepare(
    `SELECT provider_id AS providerId,
            MAX(provider) AS provider,
            MAX(provider_abbrev) AS abbrev,
            COUNT(*) AS total,
            SUM(CASE WHEN status_id = 3 THEN 1 ELSE 0 END) AS success,
            SUM(CASE WHEN status_id IN (4, 7) THEN 1 ELSE 0 END) AS failure
       FROM launch_index
      WHERE t0 >= ? AND t0 < ? AND provider_id IS NOT NULL
      GROUP BY provider_id
      ORDER BY total DESC, provider ASC
      LIMIT ?`
  ).bind(Date.UTC(year, 0, 1) / 1000, Date.UTC(year + 1, 0, 1) / 1000, limit).all()

  return c.json({ year, providers: results })
}


// GET /search/stats?year=2025   (omit year, or year=all, for every year)
//
// Aggregates over `launch_index` for the app's Statistics screen:
//   { year, totals, timeline, providers, rockets, countries, missionTypes, orbits, locations }
// timeline is per month (period 1–12) for a single year and per calendar year for "all".
// Grouped lists are busiest first; success = status 3, failure = status 4 or 7,
// scheduled = Go / TBD / Hold / TBC. All dates are UTC.
export async function handleSearchStats(c: Context<{ Bindings: Env }>) {
  const requested = Number.parseInt(c.req.query('year') ?? '', 10)
  const year = Number.isFinite(requested) && requested >= 1950 && requested <= 2100 ? requested : null

  const from = (year === null ? Date.UTC(1950, 0, 1) : Date.UTC(year, 0, 1)) / 1000
  const to = (year === null ? Date.UTC(2101, 0, 1) : Date.UTC(year + 1, 0, 1)) / 1000
  const where = 't0 IS NOT NULL AND t0 >= ? AND t0 < ?'

  const counts = `COUNT(*) AS total,
            SUM(CASE WHEN status_id = 3 THEN 1 ELSE 0 END) AS success,
            SUM(CASE WHEN status_id IN (4, 7) THEN 1 ELSE 0 END) AS failure`

  const grouped = (column: string, abbrev: string | null, limit: number, idColumn: string | null = null) =>
    c.env.DB.prepare(
      `SELECT ${column} AS label, ${abbrev ? `MAX(${abbrev})` : 'NULL'} AS abbrev,
              ${idColumn ? `MAX(${idColumn})` : 'NULL'} AS providerId, ${counts}
         FROM launch_index
        WHERE ${where} AND ${column} IS NOT NULL AND ${column} != ''
        GROUP BY ${column}
        ORDER BY total DESC, label ASC
        LIMIT ${limit}`
    ).bind(from, to)

  const period = year === null ? "CAST(strftime('%Y', t0, 'unixepoch') AS INTEGER)" : "CAST(strftime('%m', t0, 'unixepoch') AS INTEGER)"

  const [totals, timeline, providers, rockets, countries, missionTypes, orbits, locations] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT ${counts},
              SUM(CASE WHEN status_id IN (1, 2, 5, 8) THEN 1 ELSE 0 END) AS scheduled,
              COUNT(DISTINCT provider_id) AS providers,
              COUNT(DISTINCT country) AS countries
         FROM launch_index WHERE ${where}`
    ).bind(from, to),
    c.env.DB.prepare(
      `SELECT ${period} AS period, ${counts}
         FROM launch_index WHERE ${where}
        GROUP BY period ORDER BY period`
    ).bind(from, to),
    grouped('provider', 'provider_abbrev', 8, 'provider_id'),
    grouped('rocket', null, 8),
    grouped('country', null, 8),
    grouped('mission_type', null, 8),
    grouped('orbit', null, 8),
    grouped('location', null, 8),
  ])

  return c.json({
    year,
    totals: totals.results[0],
    timeline: timeline.results,
    providers: providers.results,
    rockets: rockets.results,
    countries: countries.results,
    missionTypes: missionTypes.results,
    orbits: orbits.results,
    locations: locations.results,
  })
}
