import { Context } from 'hono'
import { Env } from '../index'

// Free-tier metering for launch search. Free users may open FREE_VIEW_LIMIT distinct
// results from search in total; Pro users are unlimited. Searching and browsing the
// result list is never metered — only opening a result is.
//
//   GET  /search/views?userId=         → { isPro, limit, used, remaining }   (read-only; spends nothing)
//   POST /search/view  { userId, launchId } → { allowed, isPro, limit, used, remaining }
//
// POST is idempotent per launch: a launch the user already opened is always allowed and
// never counted twice. When the limit is reached it returns allowed=false (HTTP 200) so the
// app can show the paywall without treating it as an error.

export const FREE_VIEW_LIMIT = 5
const MAX_ID_LENGTH = 64

interface ViewStatus {
  isPro: boolean
  limit: number
  used: number
  remaining: number | null   // null = unlimited (Pro)
}

async function isProUser(env: Env, userId: string): Promise<boolean> {
  // pro_active is synced by POST /pro-status and covers every device on the same Apple Account.
  const row = await env.DB.prepare('SELECT pro_active FROM user_devices WHERE user_id = ?')
    .bind(userId).first<{ pro_active: number }>()
  return row?.pro_active === 1
}

async function viewStatus(env: Env, userId: string, isPro: boolean): Promise<ViewStatus> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM search_views WHERE user_id = ?')
    .bind(userId).first<{ n: number }>()
  const used = row?.n ?? 0
  return {
    isPro,
    limit: FREE_VIEW_LIMIT,
    used,
    remaining: isPro ? null : Math.max(0, FREE_VIEW_LIMIT - used),
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
}

export async function handleGetSearchViews(c: Context<{ Bindings: Env }>) {
  const userId = c.req.query('userId')
  if (!validId(userId)) return c.json({ error: 'missing userId' }, 400)
  return c.json(await viewStatus(c.env, userId, await isProUser(c.env, userId)))
}

export async function handleRecordSearchView(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ userId?: unknown; launchId?: unknown }>().catch(() => ({} as { userId?: unknown; launchId?: unknown }))
  if (!validId(body.userId) || !validId(body.launchId)) {
    return c.json({ error: 'missing userId or launchId' }, 400)
  }
  const { userId, launchId } = body

  // Only launches that exist in the index can be opened from search; this stops junk ids
  // from burning a user's free views.
  const exists = await c.env.DB.prepare('SELECT 1 AS x FROM launch_index WHERE id = ?').bind(launchId).first()
  if (!exists) return c.json({ error: 'unknown launch' }, 404)

  const isPro = await isProUser(c.env, userId)
  if (isPro) {
    return c.json({ allowed: true, ...(await viewStatus(c.env, userId, true)) })
  }

  // Already opened → always allowed, never counted twice.
  const seen = await c.env.DB.prepare('SELECT 1 AS x FROM search_views WHERE user_id = ? AND launch_id = ?')
    .bind(userId, launchId).first()
  if (seen) {
    return c.json({ allowed: true, ...(await viewStatus(c.env, userId, false)) })
  }

  // Check-and-insert in ONE statement so two simultaneous requests can't both slip under the
  // limit: the row is inserted only if the user's current count is below it.
  const res = await c.env.DB.prepare(
    `INSERT INTO search_views (user_id, launch_id)
     SELECT ?, ? WHERE (SELECT COUNT(*) FROM search_views WHERE user_id = ?) < ?`
  ).bind(userId, launchId, userId, FREE_VIEW_LIMIT).run()

  const allowed = (res.meta.changes ?? 0) > 0
  return c.json({ allowed, ...(await viewStatus(c.env, userId, false)) })
}
