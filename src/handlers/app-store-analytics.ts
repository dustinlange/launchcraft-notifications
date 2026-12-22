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

// ─── Rating ──────────────────────────────────────────────────────────────────

async function fetchRating(env: Env): Promise<{ average: number | null; count: number }> {
  // customerRatingSummaries gives per-territory rating data; sum for global counts
  const res = await ascGet(env, `/v1/apps/${env.ASC_APP_ID}?fields[apps]=name`)
  if (!res.ok) {
    throw new Error(`Rating API ${res.status}`)
  }
  // Try the ratingSummary sub-resource
  const ratingsRes = await ascGet(env, `/v1/apps/${env.ASC_APP_ID}/customerRatingSummaries?limit=200`)
  if (!ratingsRes.ok) {
    return { average: null, count: 0 }
  }
  const json = await ratingsRes.json<{ data: Array<{ attributes: { ratingCount?: number; ratingAverage?: number } }> }>()
  let totalCount = 0
  let weightedSum = 0
  for (const item of json.data) {
    const count = item.attributes.ratingCount ?? 0
    const avg   = item.attributes.ratingAverage ?? 0
    totalCount += count
    weightedSum += count * avg
  }
  const average = totalCount > 0 ? Math.round((weightedSum / totalCount) * 10) / 10 : null
  return { average, count: totalCount }
}

// ─── Reviews ─────────────────────────────────────────────────────────────────

async function fetchReviews(env: Env): Promise<{ total: number; recent30d: number }> {
  const cutoff = new Date(Date.now() - 30 * 24 * 3600_000).toISOString()
  const res = await ascGet(env, `/v1/apps/${env.ASC_APP_ID}/customerReviews?sort=-createdDate&limit=100&fields[customerReviews]=createdDate`)
  if (!res.ok) return { total: 0, recent30d: 0 }
  const json = await res.json<{ data: Array<{ attributes: { createdDate: string } }>; meta?: { paging?: { total?: number } } }>()
  return {
    total: json.meta?.paging?.total ?? 0,
    recent30d: json.data.filter(r => r.attributes.createdDate >= cutoff).length,
  }
}

// ─── Sales report ────────────────────────────────────────────────────────────

async function fetchSalesReport(env: Env, date: string): Promise<{ units: number; proceeds: number }> {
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
    return { units: 0, proceeds: 0 }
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

  // Only count actual app downloads/installs — exclude renewals (IAC), in-app purchases (IA*), updates (F7)
  const downloadTypes = new Set(['1', '1F', '1T', '7'])

  let units = 0, proceeds = 0
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const cols = lines[i].split('\t')
    const type = typeIdx >= 0 ? cols[typeIdx] : ''
    if (type && !downloadTypes.has(type)) continue
    if (unitsIdx >= 0) units += Number(cols[unitsIdx]) || 0
    if (proceedsIdx >= 0) proceeds += Number(cols[proceedsIdx]) || 0
  }
  return { units, proceeds: Math.round(proceeds * 100) / 100 }
}

// ─── Subscription summary ─────────────────────────────────────────────────────

async function fetchSubscriptionSummary(env: Env): Promise<{ active: number; trials: number; mrr: number; breakdown: SubscriptionBreakdown[] }> {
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
    return { active: 0, trials: 0, mrr: 0, breakdown: [] }
  }

  let text: string
  try { text = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).text() }
  catch { text = await res.text() }

  const lines = text.trim().split('\n')
  if (lines.length < 2) return { active: 0, trials: 0, mrr: 0, breakdown: [] }

  const hdrs = lines[0].split('\t')
  console.log('[app-store] subscription columns:', hdrs.join(', '))

  // v1_4 report: each row has per-state subscriber count columns (not a single State+Units pair)
  const col = (name: string) => hdrs.indexOf(name)
  const proceedsIdx  = col('Developer Proceeds')
  const durationIdx  = col('Standard Subscription Duration')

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
      const proceeds = Number(cols[proceedsIdx]) || 0
      const months   = monthsFor[cols[durationIdx]] ?? 1
      mrr += (rowActive * proceeds) / months
    }
  }

  const breakdown = Array.from(breakdownMap.values())
    .sort((a, b) => (b.active + b.trials) - (a.active + a.trials))

  return { active, trials, mrr: Math.round(mrr * 100) / 100, breakdown }
}

// ─── Refresh (called by cron) ─────────────────────────────────────────────────

export async function refreshAppStoreData(env: Env): Promise<void> {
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

  // Fetch metadata and sales reports concurrently
  const [rating, reviews, subscriptions, ...sales] = await Promise.all([
    fetchRating(env).catch(e => { console.error('[app-store] rating:', e); return { average: null, count: 0 } }),
    fetchReviews(env).catch(e => { console.error('[app-store] reviews:', e); return { total: 0, recent30d: 0 } }),
    fetchSubscriptionSummary(env).catch(e => { console.error('[app-store] subscriptions:', e); return { active: 0, trials: 0, mrr: 0, breakdown: [] } }),
    ...dates.map(d => fetchSalesReport(env, d).catch(() => ({ units: 0, proceeds: 0 }))),
  ])

  // daily arrays are oldest-first (index 0 = 30 days ago, last index = yesterday)
  const daily7dProceeds   = [...sales].slice(0, 7).reverse().map(r => r.proceeds)
  const daily30dDownloads = [...sales].reverse().map(r => r.units)

  const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0)

  const metrics: AppStoreMetrics = {
    rating,
    reviews,
    subscriptions,
    proceeds: {
      yesterday: sales[0].proceeds,
      last7d: Math.round(sum(daily7dProceeds) * 100) / 100,
      daily7d: daily7dProceeds.map(v => Math.round(v * 100) / 100),
    },
    downloads: {
      yesterday: sales[0].units,
      last30d: sum(daily30dDownloads),
      daily30d: daily30dDownloads,
    },
    lastUpdated: Math.floor(Date.now() / 1000),
  }

  await env.KV.put(CACHE_KEY, JSON.stringify(metrics), { expirationTtl: CACHE_TTL_S })
  console.log('[app-store] refreshed, downloads 30d:', metrics.downloads.last30d, 'proceeds 7d:', metrics.proceeds.last7d)
}

// ─── HTTP handler ─────────────────────────────────────────────────────────────

export async function handleAppStoreAnalytics(c: Context<{ Bindings: Env }>) {
  const force = c.req.query('force') === '1'
  const cached = force ? null : await c.env.KV.get(CACHE_KEY)
  if (!cached) {
    await refreshAppStoreData(c.env)
    const fresh = await c.env.KV.get(CACHE_KEY)
    if (!fresh) return c.json({ error: 'Failed to fetch App Store data' }, 502)
    return c.json(JSON.parse(fresh) as AppStoreMetrics)
  }
  // Serve cached data and refresh in the background if it is older than 1 hour
  const metrics = JSON.parse(cached) as AppStoreMetrics
  if (Date.now() / 1000 - metrics.lastUpdated > 3600) {
    c.executionCtx.waitUntil(refreshAppStoreData(c.env))
  }
  return c.json(metrics)
}
