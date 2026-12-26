---
type: resource
resource_kind: service
title: 旧版 SwiftEdge CDN 服务（已迁出）
summary: 内容站早期使用的 CDN，不支持按标签局部刷新、单次全站刷新耗时 15 分钟，已于 2026-04 下线
workspace: ws/journal
sources:
  - https://swiftedge.legacy-cdn.example/docs
  - 用户确认（2026-02-14）
verified_on: 2026-02-14
superseded_by: internal/journal/res-svc-pine-cdn
provider: swiftedge.legacy-cdn.example
aliases:
  - 旧内容站 CDN
  - SwiftEdge 配置
---
2025 年至 2026 年初内容站托管在 SwiftEdge CDN 上。该平台没有按 tag 刷新能力，每次发一篇新文章只能按 URL 手拼列表或全站刷新，且全站刷新需要 10–15 分钟才全球生效，编辑改完错别字经常看到旧页面。

2026-04 账号已彻底解绑并迁移至 [[internal/journal/res-svc-pine-cdn]]，所有边缘缓存与刷新令牌配置均以 PineEdge 为准。
