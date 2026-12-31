import { Context } from 'hono'
import { Env } from '../index'

const ASC_BASE = 'https://api.appstoreconnect.apple.com'
const ASC_JWT_TTL_S = 18 * 60   // tokens expire at 20 min; refresh before that
const CACHE_KEY = 'app_store_metrics'
const CACHE_TTL_S = 25 * 3600   // 25h — reports lag by ~1 day anyway

export interface SubscriptionBreakdown {
  name: string
  duration: string
  active: number
  trials: number
  price: number
  currency: string
}

export interface AppStoreMetrics {
  rating: { average: number | null; count: number }
  reviews: { total: number; recent30d: number }
  subscriptions: { active: number; trials: number; mrr: number; breakdown: SubscriptionBreakdown[] }
  proceeds: { yesterday: number; last7d: number; daily7d: number[] }
  downloads: { yesterday: number; last30d: number; daily30d: number[] }
  lastUpdated: number
}

// ─── JWT ─────────────────────────────────────────────────────────────────────

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const bin = atob(b64)
  const buf = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
  return buf.buffer
}

async function makeAscJwt(env: Env): Promise<string> {
  const enc = new TextEncoder()
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: env.ASC_KEY_ID, typ: 'JWT' })))
  const payload = b64url(enc.encode(JSON.stringify({ iss: env.ASC_ISSUER_ID, iat: now, exp: now + ASC_JWT_TTL_S, aud: 'appstoreconnect-v1' })))
  const msg = `${header}.${payload}`
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(env.ASC_PRIVATE_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(msg))
  return `${msg}.${b64url(sig)}`
}

async function getAscJwt(env: Env): Promise<string> {
  const cached = await env.KV.get('asc_jwt')
  if (cached) return cached
  const jwt = await makeAscJwt(env)
  await env.KV.put('asc_jwt', jwt, { expirationTtl: ASC_JWT_TTL_S })
  return jwt
}

async function ascGet(env: Env, path: string): Promise<Response> {
  const jwt = await getAscJwt(env)
  return fetch(`${ASC_BASE}${path}`, { headers: { Authorization: `Bearer ${jwt}` } })
}

// ─── Currency ────────────────────────────────────────────────────────────────

// Units of each currency per 1 USD. Apple reports proceeds in local currency.
async function getUsdRates(env: Env): Promise<Record<string, number>> {
  const cached = await env.KV.get<Record<string, number>>('fx_usd_rates', 'json')
  if (cached) return cached
  const res = await fetch('https://open.er-api.com/v6/latest/USD')
  if (!res.ok) throw new Error(`FX API ${res.status}`)
  const { rates } = await res.json<{ rates?: Record<string, number> }>()
  if (!rates) throw new Error('FX API returned no rates')
  await env.KV.put('fx_usd_rates', JSON.stringify(rates), { expirationTtl: 24 * 3600 })
  return rates
}

function toUsd(amount: number, currency: string, rates: Record<string, number>): number {
  if (amount === 0 || currency === 'USD') return amount
  const rate = rates[currency]
  if (!rate) throw new Error(`no FX rate for ${currency}`)
  return amount / rate
}

// ─── Apps ────────────────────────────────────────────────────────────────────

const APP_KEYS = ['launchcraft', 'mojimask'] as const
type AppKey = typeof APP_KEYS[number]

// Sales reports identify in-app purchases by the parent app's SKU, so both are needed
interface AscApp { id: string; sku: string }

function parseAppKey(value: string | undefined): AppKey | null {
  return APP_KEYS.find(k => k === (value ?? 'launchcraft')) ?? null
}

const cacheKeyFor = (app: AppKey) => app === 'launchcraft' ? CACHE_KEY : `${CACHE_KEY}:${app}`

async function resolveApp(env: Env, app: AppKey): Promise<AscApp> {
  const cached = await env.KV.get<AscApp>(`asc_app:${app}`, 'json')
  if (cached) return cached
  const query = app === 'launchcraft' ? `filter[id]=${env.ASC_APP_ID}` : 'filter[bundleId]=com.dustinlange.mojimask'
  const res = await ascGet(env, `/v1/apps?${query}&fields[apps]=sku`)
  if (!res.ok) throw new Error(`App lookup ${res.status}`)
  const { data } = await res.json<{ data: Array<{ id: string; attributes: { sku: string } }> }>()
  if (!data[0]) throw new Error(`App Store Connect has no app for ${app}`)
  const found = { id: data[0].id, sku: data[0].attributes.sku }
  await env.KV.put(`asc_app:${app}`, JSON.stringify(found), { expirationTtl: 7 * 86400 })
  return found
}

// ─── Rating ──────────────────────────────────────────────────────────────────

// App Store Connect has no aggregate rating, so use the public US storefront listing
async function fetchRating(appId: string): Promise<{ average: number | null; count: number }> {
  const res = await fetch(`https://itunes.apple.com/lookup?id=${appId}&country=us`)
  if (!res.ok) throw new Error(`Rating lookup ${res.status}`)
  const { results } = await res.json<{ results: Array<{ averageUserRating?: number; userRatingCount?: number }> }>()
  const app = results[0]
  if (!app) throw new Error('Rating lookup found no app')
  const count = app.userRatingCount ?? 0
  const average = count > 0 ? Math.round((app.averageUserRating ?? 0) * 10) / 10 : null
  return { average, count }
}

// ─── Reviews ─────────────────────────────────────────────────────────────────

async function fetchReviews(env: Env, appId: string): Promise<{ total: number; recent30d: number }> {
  const cutoff = new Date(Date.now() - 30 * 24 * 3600_000).toISOString()
  const res = await ascGet(env, `/v1/apps/${appId}/customerReviews?sort=-createdDate&limit=100&fields[customerReviews]=createdDate`)
  if (!res.ok) throw new Error(`Reviews API ${res.status}`)
  const json = await res.json<{ data: Array<{ attributes: { createdDate: string } }>; meta?: { paging?: { total?: number } } }>()
  return {
    total: json.meta?.paging?.total ?? 0,
    recent30d: json.data.filter(r => r.attributes.createdDate >= cutoff).length,
  }
}

// ─── Sales report ────────────────────────────────────────────────────────────

async function fetchSalesReport(env: Env, date: string, rates: Record<string, number>, app: AscApp): Promise<{ units: number; proceeds: number }> {
  const params = new URLSearchParams({
    'filter[frequency]': 'DAILY',
    'filter[reportType]': 'SALES',
    'filter[reportSubType]': 'SUMMARY',
    'filter[vendorNumber]': env.ASC_VENDOR_NUMBER ?? '',
    'filter[reportDate]': date,
  })
  const jwt = await getAscJwt(env)
  const res = await fetch(`${ASC_BASE}/v1/salesReports?${params}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/a-gzip' },
  })

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '')
    console.log(`[app-store] sales report ${date} status=${res.status}`, errText.slice(0, 200))
    if (res.status === 404) return { units: 0, proceeds: 0 }
    throw new Error(`sales report ${date} ${res.status}`)
  }

  // Response is a raw gzip-compressed TSV file (content-type: application/a-gzip)
  let text: string
  try {
    text = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text()
  } catch {
    text = await res.text()
  }

  const lines = text.trim().split('\n')
  if (lines.length < 2) {
    console.log(`[app-store] sales report ${date} empty or unparseable, first 200 chars:`, text.slice(0, 200))
    return { units: 0, proceeds: 0 }
  }

  const headers = lines[0].split('\t')
  const unitsIdx   = headers.indexOf('Units')
  const proceedsIdx = headers.indexOf('Developer Proceeds')
  const typeIdx    = headers.indexOf('Product Type Identifier')
  const currencyIdx = headers.indexOf('Currency of Proceeds')
  const appleIdIdx  = headers.indexOf('Apple Identifier')
  const parentIdx   = headers.indexOf('Parent Identifier')
  if (appleIdIdx < 0 || parentIdx < 0) throw new Error(`sales report ${date} is missing app columns`)

  // Downloads count app installs only; proceeds come from every row, including subscriptions
  const downloadTypes = new Set(['1', '1F', '1T', 'F1'])

  let units = 0, proceeds = 0
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const cols = lines[i].split('\t')
    if (cols[appleIdIdx]?.trim() !== app.id && cols[parentIdx]?.trim() !== app.sku) continue
    const type = typeIdx >= 0 ? cols[typeIdx] : ''
    const rowUnits = Number(cols[unitsIdx]) || 0
    if (!type || downloadTypes.has(type)) units += rowUnits
    // Developer Proceeds is per unit; refunds have negative units
    const perUnit = Math.abs(Number(cols[proceedsIdx]) || 0)
    proceeds += toUsd(rowUnits * perUnit, cols[currencyIdx]?.trim(), rates)
  }
  return { units, proceeds: Math.round(proceeds * 100) / 100 }
}

// ─── Subscription summary ─────────────────────────────────────────────────────

async function fetchSubscriptionSummary(env: Env, rates: Record<string, number>, appId: string): Promise<{ active: number; trials: number; mrr: number; breakdown: SubscriptionBreakdown[] }> {
  const date = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
  const params = new URLSearchParams({
    'filter[frequency]': 'DAILY',
    'filter[reportType]': 'SUBSCRIPTION',
    'filter[reportSubType]': 'SUMMARY',
    'filter[version]': '1_4',
    'filter[vendorNumber]': env.ASC_VENDOR_NUMBER ?? '',
    'filter[reportDate]': date,
  })
  const jwt = await getAscJwt(env)
  const res = await fetch(`${ASC_BASE}/v1/salesReports?${params}`, {
    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/a-gzip' },
  })
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => '')
    console.log(`[app-store] subscription summary status=${res.status}`, errText.slice(0, 400))
    throw new Error(`subscription summary ${res.status}`)
  }

  let text: string
  try { text = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text() }
  catch { text = await res.text() }

  const lines = text.trim().split('\n')
  if (lines.length < 2) throw new Error('subscription summary empty')

  const hdrs = lines[0].split('\t')
  console.log('[app-store] subscription columns:', hdrs.join(', '))

  // v1_4 report: each row has per-state subscriber count columns (not a single State+Units pair)
  const col = (name: string) => hdrs.indexOf(name)
  const proceedsIdx  = col('Developer Proceeds')
  const durationIdx  = col('Standard Subscription Duration')
  const proceedsCurrencyIdx = col('Proceeds Currency')
  const appIdIdx     = col('App Apple ID')
  if (appIdIdx < 0) throw new Error('subscription summary is missing App Apple ID')

  // Paid active states
  const paidCols = [
    col('Active Standard Price Subscriptions'),
    col('Active Pay Up Front Introductory Offer Subscriptions'),
    col('Active Pay As You Go Introductory Offer Subscriptions'),
    col('Pay Up Front Promotional Offer Subscriptions'),
    col('Pay As You Go Promotional Offer Subscriptions'),
    col('Pay Up Front Offer Code Subscriptions'),
    col('Pay As You Go Offer Code Subscriptions'),
    col('Pay Up Front Win-back Offers'),
    col('Pay As You Go Win-back Offers'),
    col('Billing Retry'),
    col('Grace Period'),
  ].filter(i => i >= 0)

  // Trial / free states
  const trialCols = [
    col('Active Free Trial Introductory Offer Subscriptions'),
    col('Free Trial Promotional Offer Subscriptions'),
    col('Free Trial Offer Code Subscriptions'),
    col('Free Trial Win-back Offers'),
  ].filter(i => i >= 0)

  const monthsFor: Record<string, number> = {
    '3 Days': 3 / 30, '1 Week': 7 / 30, '1 Month': 1,
    '2 Months': 2, '3 Months': 3, '6 Months': 6, '1 Year': 12,
  }

  const nameIdx     = col('Subscription Name')
  const priceIdx    = col('Customer Price')
  const currencyIdx = col('Customer Currency')

  const breakdownMap = new Map<string, SubscriptionBreakdown>()
  let active = 0, trials = 0, mrr = 0

  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const cols = lines[i].split('\t')
    if (cols[appIdIdx]?.trim() !== appId) continue
    const rowActive = paidCols.reduce((sum, idx) => sum + (Number(cols[idx]) || 0), 0)
    const rowTrials = trialCols.reduce((sum, idx) => sum + (Number(cols[idx]) || 0), 0)
    if (rowActive + rowTrials === 0) continue

    active += rowActive
    trials += rowTrials

    const name     = nameIdx     >= 0 ? cols[nameIdx].trim()     : 'Unknown'
    const duration = durationIdx >= 0 ? cols[durationIdx].trim() : ''
    const key      = `${name}||${duration}`
    const existing = breakdownMap.get(key)

    if (existing) {
      existing.active += rowActive
      existing.trials += rowTrials
    } else {
      // Prefer USD pricing rows; otherwise take whatever comes first
      const currency = currencyIdx >= 0 ? cols[currencyIdx] : 'USD'
      const price    = priceIdx    >= 0 ? (Number(cols[priceIdx]) || 0) : 0
      if (!breakdownMap.has(key) || currency === 'USD') {
        breakdownMap.set(key, { name, duration, active: rowActive, trials: rowTrials, price, currency })
      }
    }

    if (rowActive > 0 && proceedsIdx >= 0 && durationIdx >= 0) {
      const proceeds = toUsd(Number(cols[proceedsIdx]) || 0, cols[proceedsCurrencyIdx]?.trim(), rates)
      const months   = monthsFor[cols[durationIdx]] ?? 1
      mrr += (rowActive * proceeds) / months
    }
  }

  const breakdown = Array.from(breakdownMap.values())
    .sort((a, b) => (b.active + b.trials) - (a.active + a.trials))

  return { active, trials, mrr: Math.round(mrr * 100) / 100, breakdown }
}

// ─── Refresh (called by cron) ─────────────────────────────────────────────────

export async function refreshAppStoreData(env: Env, appKey: AppKey = 'launchcraft'): Promise<void> {
  if (!env.ASC_KEY_ID || !env.ASC_ISSUER_ID || !env.ASC_PRIVATE_KEY || !env.ASC_VENDOR_NUMBER || !env.ASC_APP_ID) {
    console.log('[app-store] credentials not configured, skipping')
    return
  }

  // Build the last 30 date strings (newest first: index 0 = yesterday)
  const dates: string[] = []
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.now() - d * 86400_000)
    dates.push(dt.toISOString().slice(0, 10))
  }

  // Fail the whole refresh without rates, so the last good cache is kept
  const rates = await getUsdRates(env)

  const app = await resolveApp(env, appKey)
  const previous = await env.KV.get<AppStoreMetrics>(cacheKeyFor(appKey), 'json')
  const failed = (label: string) => (e: unknown) => {
    console.error(`[app-store] ${label} failed:`, e)
    return null
  }

  // Fetch metadata and sales reports concurrently; null marks a failed request
  const [rating, reviews, subscriptions, salesResults] = await Promise.all([
    fetchRating(app.id).catch(failed('rating')),
    fetchReviews(env, app.id).catch(failed('reviews')),
    fetchSubscriptionSummary(env, rates, app.id).catch(failed('subscriptions')),
    Promise.all(dates.map(d => fetchSalesReport(env, d, rates, app).catch(failed(`sales ${d}`)))),
  ])

  // One missing day would understate the totals, so sales are all or nothing
  const sales = salesResults.every(r => r !== null) ? salesResults as { units: number; proceeds: number }[] : null

  const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0)
  const round = (v: number) => Math.round(v * 100) / 100

  // daily arrays are oldest-first (last index = yesterday)
  let proceeds = previous?.proceeds
  let downloads = previous?.downloads
  if (sales) {
    const daily7d = sales.slice(0, 7).reverse().map(r => round(r.proceeds))
    const daily30d = [...sales].reverse().map(r => r.units)
    proceeds = { yesterday: round(sales[0].proceeds), last7d: round(sum(daily7d)), daily7d }
    downloads = { yesterday: sales[0].units, last30d: sum(daily30d), daily30d }
  }

  const subs = subscriptions ?? previous?.subscriptions
  if (!subs || !proceeds || !downloads) {
    throw new Error('refresh incomplete and no previous figures to keep')
  }

  const metrics: AppStoreMetrics = {
    rating: rating ?? previous?.rating ?? { average: null, count: 0 },
    reviews: reviews ?? previous?.reviews ?? { total: 0, recent30d: 0 },
    subscriptions: subs,
    proceeds,
    downloads,
    lastUpdated: Math.floor(Date.now() / 1000),
  }

  await env.KV.put(cacheKeyFor(appKey), JSON.stringify(metrics), { expirationTtl: CACHE_TTL_S })
  console.log('[app-store] refreshed, downloads 30d:', metrics.downloads.last30d, 'proceeds 7d:', metrics.proceeds.last7d)
}

// ─── Written reviews ─────────────────────────────────────────────────────────

export async function handleAppStoreReviews(c: Context<{ Bindings: Env }>) {
  const appKey = parseAppKey(c.req.query('app'))
  if (!appKey) return c.json({ error: 'unknown app' }, 400)
  const app = await resolveApp(c.env, appKey)
  const res = await ascGet(c.env, `/v1/apps/${app.id}/customerReviews?sort=-createdDate&limit=200`)
  if (!res.ok) return c.json({ error: `Reviews API ${res.status}` }, 502)
  const json = await res.json<{ data: Array<{ id: string; attributes: {
    rating: number; title?: string; body?: string; reviewerNickname?: string; createdDate: string; territory?: string
  } }> }>()
  return c.json({ reviews: json.data.map(r => ({ id: r.id, ...r.attributes })) })
}

// ─── HTTP handler ─────────────────────────────────────────────────────────────

export async function handleAppStoreAnalytics(c: Context<{ Bindings: Env }>) {
  const appKey = parseAppKey(c.req.query('app'))
  if (!appKey) return c.json({ error: 'unknown app' }, 400)
  const force = c.req.query('force') === '1'
  const cached = force ? null : await c.env.KV.get(cacheKeyFor(appKey))
  if (!cached) {
    await refreshAppStoreData(c.env, appKey).catch(e => console.error('[app-store] refresh failed:', e))
    const fresh = await c.env.KV.get(cacheKeyFor(appKey))
    if (!fresh) return c.json({ error: 'Failed to fetch App Store data' }, 502)
    return c.json(JSON.parse(fresh) as AppStoreMetrics)
  }
  // Serve cached data and refresh in the background if it is older than 1 hour
  const metrics = JSON.parse(cached) as AppStoreMetrics
  if (Date.now() / 1000 - metrics.lastUpdated > 3600) {
    c.executionCtx.waitUntil(refreshAppStoreData(c.env, appKey).catch(e => console.error('[app-store] refresh failed:', e)))
  }
  return c.json(metrics)
}
