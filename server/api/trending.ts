import { calculateTrends, type TrendItem } from '../utils/snapshotStorage'

const validSources = ['weibo', 'zhihu', 'douyin', 'qq-news', 'baidu', 'toutiao', '52pojie', 'hellogithub', 'douban-group', 'douban-movie', 'github', 'bilibili', 'hupu', 'tieba', 'juejin', '36kr', 'sspai', 'jianshu']

export default defineCachedEventHandler(async (event): Promise<{
  source: string
  updatedAt: string
  count: number
  data: TrendItem[]
}> => {
  const query = getQuery(event)
  const source = query.source as string | undefined
  const days = Math.min(parseInt(query.days as string) || 7, 30)

  if (source && !validSources.includes(source)) {
    throw createError({ statusCode: 400, message: `无效的数据源: ${source}` })
  }

  const trends = await calculateTrends(source, days)

  return {
    source: source || 'all',
    updatedAt: new Date().toISOString(),
    count: trends.length,
    data: trends
  }
}, {
  maxAge: 300,
  name: 'trending',
  getKey: (event) => {
    const q = getQuery(event)
    return `${q.source || 'all'}-${q.days || 7}`
  },
})