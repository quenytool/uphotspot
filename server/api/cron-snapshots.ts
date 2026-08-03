/**
 * 全量快照定时抓取接口
 * 由 Vercel Cron 每天自动调用 (vercel.json 配置)
 * 鉴权: Authorization: Bearer <CRON_SECRET>
 *
 * 关键设计: 并行抓所有源 → 内存合并 → 单次 put 写整个 snapshot
 * 这是项目里唯一会写 Vercel Blob 的地方, 避免多次并发 put 互相覆盖
 */

import { put } from '@vercel/blob'
import { UapiClient } from 'uapi-sdk-typescript'

const validSources = ['weibo', 'zhihu', 'douyin', 'qq-news', 'baidu', 'toutiao', '52pojie', 'hellogithub', 'douban-group', 'douban-movie', 'github', 'bilibili', 'hupu', 'tieba', 'juejin', '36kr', 'sspai', 'jianshu']

const TOTAL_TIMEOUT_MS = 9000

const UAPIS_API_KEY = process.env.UAPIS_API_KEY || ''
const uapiClient = UAPIS_API_KEY ? new UapiClient('https://uapis.cn', UAPIS_API_KEY) : null

const CRON_SECRET = process.env.CRON_SECRET || ''

interface Snapshot {
  date: string
  timestamp: string
  sources: Record<string, { data: any[]; count: number }>
}

export default defineEventHandler(async (event) => {
  const authHeader = getHeader(event, 'authorization') || ''
  const expected = `Bearer ${CRON_SECRET}`
  if (!CRON_SECRET || authHeader !== expected) {
    throw createError({ statusCode: 401, message: 'Unauthorized' })
  }

  if (!uapiClient) {
    throw createError({ statusCode: 500, message: 'UAPIS_API_KEY not configured' })
  }

  console.log(`[Cron] Starting snapshot refresh for ${validSources.length} sources...`)
  const startTime = Date.now()

  // 第一阶段: 并行抓所有源数据 (只调 UAPIS, 不写 Blob)
  const fetchResults = await Promise.race([
    Promise.allSettled(validSources.map(src => fetchOne(src))),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Fetch timeout')), TOTAL_TIMEOUT_MS - 1000)
    ),
  ]).catch(e => {
    console.warn(`[Cron] Fetch interrupted:`, e)
    return []
  })

  const refreshed: string[] = []
  const failed: { source: string; error: string }[] = []
  const collected: Record<string, any[]> = {}

  for (let i = 0; i < fetchResults.length; i++) {
    const r = fetchResults[i]
    const source = validSources[i]
    if (r.status === 'fulfilled' && r.value.ok) {
      refreshed.push(source)
      collected[source] = r.value.items
    } else {
      const errMsg = r.status === 'fulfilled' ? r.value.error : String(r.reason)
      failed.push({ source, error: errMsg })
      console.warn(`[Cron] ${source} failed:`, errMsg)
    }
  }

  if (Object.keys(collected).length === 0) {
    return { success: false, error: 'No data fetched', refreshed, failed, durationMs: Date.now() - startTime }
  }

  // 第二阶段: 一次性写整个 snapshot (读-改-写只在内存, 写一次)
  const today = new Date().toISOString().split('T')[0]
  let snapshot: Snapshot
  try {
    const blobUrl = `https://eoepuskkquubmyiw.private.blob.vercel-storage.com/${today}.json`
    const token = process.env.BLOB_READ_WRITE_TOKEN
    const response = await fetch(blobUrl, {
      headers: token ? { 'Authorization': `Bearer ${token}` } : {}
    })
    if (response.ok) {
      const existing = await response.json() as Snapshot
      snapshot = { date: today, timestamp: existing.timestamp || '', sources: existing.sources || {} }
    } else {
      snapshot = { date: today, timestamp: '', sources: {} }
    }
  } catch {
    snapshot = { date: today, timestamp: '', sources: {} }
  }

  for (const [source, items] of Object.entries(collected)) {
    snapshot.sources[source] = { data: items.slice(0, 100), count: items.length }
  }
  snapshot.timestamp = new Date().toISOString()

  try {
    const writeResult = await put(`${today}.json`, JSON.stringify(snapshot), {
      access: 'private',
      allowOverwrite: true,
      contentType: 'application/json',
      addRandomSuffix: false,
    })
    console.log(`[Cron] Blob written: ${writeResult.url}`)
  } catch (e) {
    console.error(`[Cron] Blob write failed:`, e)
    failed.push({ source: '_blob', error: String(e) })
  }

  const durationMs = Date.now() - startTime
  console.log(`[Cron] Done in ${durationMs}ms — refreshed: ${refreshed.length}, failed: ${failed.length}`)

  return {
    success: true,
    refreshed,
    failed,
    durationMs,
  }
})

async function fetchOne(source: string): Promise<{ ok: true; items: any[] } | { ok: false; error: string }> {
  const MAX_ATTEMPTS = 2
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const response: any = await uapiClient!.misc.getMiscHotboard({ type: source as any })
      const list = Array.isArray(response?.list) ? response.list : []
      if (list.length === 0) {
        return { ok: false, error: 'Empty list' }
      }

      const items = list.map((item: any, idx: number) => ({
        id: String(item.index || idx + 1),
        title: item.title || '',
        url: item.url || '#',
        source,
        rank: Number(item.index || idx + 1),
        heat: (item.hot_value && !isNaN(Number(item.hot_value)))
          ? Number(item.hot_value).toLocaleString()
          : '',
        category: inferCategory(source),
        createdAt: response.update_time || new Date().toISOString(),
      }))

      return { ok: true, items }
    } catch (e) {
      const isRateLimit = String(e).includes('429')
      if (isRateLimit && attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, 1500))
        continue
      }
      return { ok: false, error: String(e) }
    }
  }
  return { ok: false, error: 'Exhausted retries' }
}

function inferCategory(source: string): string {
  if (['github', '52pojie', 'juejin', 'sspai'].includes(source)) return 'developer'
  if (['douyin', 'bilibili'].includes(source)) return 'ent'
  if (['zhihu', 'tieba', 'douban-group', 'jianshu'].includes(source)) return 'community'
  if (['hupu'].includes(source)) return 'sports'
  if (['36kr', 'qq-news', 'douban-movie'].includes(source)) return 'news'
  return 'news'
}
