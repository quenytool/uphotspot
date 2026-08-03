import { UapiClient } from 'uapi-sdk-typescript'

const validSources = ['weibo', 'zhihu', 'douyin', 'qq-news', 'baidu', 'toutiao', '52pojie', 'hellogithub', 'douban-group', 'douban-movie', 'github', 'bilibili', 'hupu', 'tieba', 'juejin', '36kr', 'sspai', 'jianshu', 'quenytool']

const UAPIS_API_KEY = process.env.UAPIS_API_KEY || ''
const uapiClient = UAPIS_API_KEY ? new UapiClient('https://uapis.cn', UAPIS_API_KEY) : null

export default defineEventHandler(async (event) => {
  const source = getRouterParam(event, 'source')

  if (source === 'all') {
    // 5 个一批并行抓取，避开 UAPIS 限流；6s 总超时避免 Vercel 10s 函数超时
    const BATCH_SIZE = 5
    const BATCH_DELAY_MS = 100
    const TOTAL_TIMEOUT_MS = 6000

    const overallTimer = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Overall timeout')), TOTAL_TIMEOUT_MS)
    })

    const settled: Awaited<ReturnType<typeof normalizeSourceData>>[] = []

    const work = (async () => {
      for (let i = 0; i < validSources.length; i += BATCH_SIZE) {
        const batch = validSources.slice(i, i + BATCH_SIZE)
        const batchResults = await Promise.allSettled(batch.map(src => normalizeSourceData(src)))
        for (const r of batchResults) {
          if (r.status === 'fulfilled') settled.push(r.value)
        }
        if (i + BATCH_SIZE < validSources.length) {
          await new Promise(r => setTimeout(r, BATCH_DELAY_MS))
        }
      }
    })()

    try {
      await Promise.race([work, overallTimer])
    } catch (e) {
      console.warn(`[all] Work interrupted:`, e)
    }

    const allData = settled.flatMap(item => item.data)
    const hasFallback = settled.some(item => item.isFallback)

    return {
      source: 'all',
      updatedAt: new Date().toISOString(),
      count: allData.length,
      isFallback: hasFallback,
      data: allData
        .sort((a, b) => (a.rank || 0) - (b.rank || 0))
        .slice(0, 100),
    }
  }

  if (!source || !validSources.includes(source)) {
    throw createError({
      statusCode: 400,
      message: `无效的数据源。可用来源：${validSources.join(', ')}`,
    })
  }

  return normalizeSourceData(source)
})

async function normalizeSourceData(source: string) {
  try {
    const data = await fetchFromMcp(source)
    const list = Array.isArray(data.list) ? data.list : []

    const items = list.map((item: any, idx: number) => ({
      id: String(item.index || idx + 1),
      title: item.title || '',
      url: item.url || item.link || item.target?.url || item.target?.link || buildSearchUrl(source, item.title),
      source,
      rank: Number(item.index || idx + 1),
      heat: (item.hot_value && !isNaN(Number(item.hot_value))) ? Number(item.hot_value).toLocaleString() : '',
      category: inferCategory(source),
      tags: [],
      createdAt: data.update_time || new Date().toISOString(),
    }))

    // 如果实际获取的数据为空，使用 fallback（而不是返回空）
    if (items.length === 0) {
      console.warn(`[${source}] Empty data from API, using fallback`)
      const fallback = getFallbackList(source)
      return {
        source,
        updatedAt: new Date().toISOString(),
        count: fallback.length,
        isFallback: true,
        data: fallback,
      }
    }

    return {
      source,
      updatedAt: data.update_time || new Date().toISOString(),
      count: items.length,
      data: items,
    }
  } catch (error) {
    console.warn(`[${source}] Fetch failed, using fallback:`, error)
    const fallback = getFallbackList(source)

    return {
      source,
      updatedAt: new Date().toISOString(),
      count: fallback.length,
      isFallback: true,
      data: fallback,
    }
  }
}

async function fetchFromMcp(source: string): Promise<any> {
  if (!uapiClient) {
    throw new Error('UAPIS_API_KEY is not configured')
  }

  const response = await uapiClient.misc.getMiscHotboard({ type: source as any })
  return response
}

function inferCategory(source: string) {
  if (['github', 'quenytool', '52pojie', 'juejin', 'sspai'].includes(source)) return 'developer'
  if (['douyin', 'bilibili'].includes(source)) return 'ent'
  if (['zhihu', 'tieba', 'douban-group', 'jianshu'].includes(source)) return 'community'
  if (['hupu'].includes(source)) return 'sports'
  if (['36kr'].includes(source)) return 'tech'
  if (['qq-news', 'douban-movie'].includes(source)) return 'news'
  return 'news'
}

function buildSearchUrl(source: string, title: string): string {
  const query = encodeURIComponent(title)
  const searchUrls: Record<string, string> = {
    weibo: `https://s.weibo.com/weibo?q=${query}`,
    zhihu: `https://www.zhihu.com/search?type=content&q=${query}`,
    douyin: `https://www.douyin.com/search/${query}`,
    'qq-news': `https://search.qq.com/news?q=${query}`,
    baidu: `https://www.baidu.com/s?wd=${query}`,
    toutiao: `https://so.toutiao.com/search?keyword=${query}`,
    '52pojie': `https://www.52pojie.cn/search.php?mod=forum&q=${query}`,
    hellogithub: `https://github.com/search?q=${query}&s=stars&type=repositories`,
    'douban-group': `https://www.douban.com/search?q=${query}`,
    'douban-movie': `https://movie.douban.com/subject_search?q=${query}`,
    github: `https://github.com/search?q=${query}`,
    bilibili: `https://search.bilibili.com/all?keyword=${query}`,
    tieba: `https://tieba.baidu.com/f/search/res?ie=utf-8&qw=${query}`,
    hupu: `https://bbs.hupu.com/search?q=${query}`,
    juejin: `https://juejin.cn/search?query=${query}`,
    '36kr': `https://36kr.com/search/articles/${query}`,
    sspai: `https://sspai.com/search?q=${query}`,
    jianshu: `https://www.jianshu.com/search?q=${query}`,
  }
  return searchUrls[source] || `https://www.baidu.com/s?wd=${query}`
}

function getFallbackList(source: string) {
  const fallbackTitles: Record<string, string[]> = {
    weibo: ['多地高温天气持续，城市避暑地图走热', '端午假期出行热度攀升', '国产电影新片预售开启'],
    zhihu: ['如何判断一个热点是否值得持续关注？', '年轻人为什么重新开始做长期计划？', 'AI 工具会怎样改变知识工作？'],
    douyin: ['城市夜市打卡视频播放量上涨', '毕业季歌单再度翻红', 'AI 复古写真模板走红'],
    'qq-news': ['本周值得读的十篇深度文章', '县城消费新趋势观察', '通勤人群的早餐选择变化'],
    baidu: ['全国多地发布天气预警', '新能源车补能体验持续优化', '今年暑期档片单公布'],
    toutiao: ['多个城市优化公共交通接驳', '高校陆续公布招生计划', '新一轮消费券活动启动'],
    '52pojie': ['Windows 系统优化技巧', '安卓逆向工程入门', '实用工具软件推荐', '编程开发经验分享', '网络安全技术讨论'],
    hellogithub: ['AI 开源项目精选', 'Python 工具库推荐', 'Go 高性能框架', 'JavaScript 前端组件库', 'Rust 系统编程入门'],
    'douban-group': ['近期高分新剧讨论升温', '独立书店城市漫游指南', '夏日影展片单整理'],
    'douban-movie': ['近期院线电影推荐', '高分影视作品盘点', '经典电影重温'],
    github: ['热门开源项目发布新版本', '开发者关注轻量级 AI Agent 框架', '前端构建工具性能对比'],
    bilibili: ['知识区年度热门选题回顾', '游戏更新解析视频冲上热门', '音乐现场混剪播放量走高'],
    hupu: ['总决赛关键球员表现讨论', '休赛期交易流言汇总', '跑步装备选择经验分享'],
    tieba: ['经典游戏社区活跃度回升', '数码新品体验贴持续更新', '校园生活讨论热度上升'],
    sspai: ['效率工具推荐', '数字生活改造', '付费专栏精华', 'App 新版体验'],
    jianshu: ['写作干货分享', '读书笔记精选', '生活感悟随笔', '职场经验复盘'],
  }

  const titles = fallbackTitles[source] || fallbackTitles.toutiao

  return titles.map((title, idx) => ({
    id: `${source}-${idx + 1}`,
    title,
    url: buildSearchUrl(source, title),
    source,
    rank: idx + 1,
    heat: `${(98 - idx * 12).toLocaleString()} 万`,
    category: inferCategory(source),
    tags: [],
    createdAt: new Date(Date.now() - idx * 1000 * 60 * 18).toISOString(),
    isFallback: true,
  }))
}
