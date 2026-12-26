---
type: decision
title: 内容站 HTML 边缘缓存设为 1 小时并按标签精准刷新
summary: PineEdge 上 HTML 响应改为 s-maxage=3600, stale-while-revalidate=86400，发布时按 Surrogate-Key 局部刷新
workspace: ws/journal
sources:
  - task:T-2026-341
  - 用户确认（2026-09-20）
verified_on: 2026-11-04
status: approved
decided_on: 2026-09-20
expected_outcome: 边缘缓存命中率维持在 95% 以上，同时发稿或纠错 10 秒内全网生效
aliases:
  - 内容站 CDN 缓存时间
  - s-maxage 配多少
  - 茶志页面缓存策略
---
迁移到 [[internal/journal/res-svc-pine-cdn]] 并经历 8 月的缓存未刷新事故（[[internal/journal/note-cdn-cache-stale-incident]]）后，正式固定内容站 HTML 缓存策略（取代 [[internal/journal/dec-cdn-cache-ttl-v1]]）：

- **公开文章与栏目页**：`Cache-Control: public, max-age=60, s-maxage=3600, stale-while-revalidate=86400`，并强制带 `Vary: Accept-Encoding`。
- **付费专栏页**：HTML 骨架可缓存在边缘 1 小时，但付费正文区块经 `/api/paywall/check`（`Cache-Control: private, no-store`）动态拉取，绝不把付费全文写进共享缓存。
- **刷新方式**：CI 合并发布只清被改动文章的 `article-<slug>` 和首页 `list-home` 标签，严禁动辄触发全站 Purge。
