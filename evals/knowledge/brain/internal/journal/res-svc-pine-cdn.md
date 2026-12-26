---
type: resource
resource_kind: service
title: PineEdge CDN 边缘缓存与回源服务
summary: 内容站现行 CDN 服务，支持按 Surrogate-Key 精准刷新缓存、WAF 爬虫限流与边缘付费校验
workspace: ws/journal
sources:
  - https://cdn.pine-edge.example/docs/cache-tags
  - 用户确认（2026-11-10）
verified_on: 2026-11-10
provider: pine-edge.example
aliases:
  - 内容站 CDN 配置
  - PineEdge 缓存刷新
  - 茶志用哪家 CDN
---
PineEdge CDN 于 2026-04 接替旧版 SwiftEdge（[[internal/journal/res-svc-legacy-cdn]]），承接 `journal.bozhou-tea.example` 与 `media.bozhou-tea.example` 全部边缘分发，当前缓存命中率稳定在 96.4%。

- **按标签精准刷新**：每个文章页响应头带 `Surrogate-Key: article-<slug> list-home`，发稿或改错字时 CI 仅调 PineEdge API 清除受影响标签，生效延迟 3–5 秒，不再全站 Purge。
- **缓存头约定**：HTML 采用 `s-maxage=3600, stale-while-revalidate=86400`（见 [[internal/journal/dec-cdn-cache-ttl-v2]]），带内容哈希的静态资源与转码图设为 `max-age=31536000, immutable`。
- **回源与 WAF**：回源强制 HTTPS 双向校验；AI 爬虫与 RSS 高频抓取限流规则挂在该 WAF 上（[[internal/journal/note-crawler-rate-limit]]）。API 令牌存在 `secret://journal/pine-edge-token`。
