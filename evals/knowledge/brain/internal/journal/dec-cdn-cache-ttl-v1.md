---
type: decision
title: 旧版 HTML 缓存 300 秒加全站 Purge 策略（已被取代）
summary: 早期用 5 分钟短缓存配发布后全站清空，导致每次发新稿源站流量暴涨 10 倍，现已废止
workspace: ws/journal
sources:
  - task:T-2025-452
  - 用户确认（2025-12-10）
verified_on: 2025-12-10
status: superseded
decided_on: 2025-12-10
expected_outcome: 保证编辑修改错字后最多 5 分钟就能看到更新
superseded_by: internal/journal/dec-cdn-cache-ttl-v2
---
早期在旧 CDN 上因为不支持按标签清理，只能把所有 HTML 页面的 `s-maxage` 压到 300 秒，且每次发稿脚本直接发一次全站 `Purge All`。

当茶志文章破 500 篇且遇到爬虫集中抓取时，每次全站清空都把源站带宽打满导致 502。2026-09 已改为 `s-maxage=3600` 加 `Surrogate-Key` 精准刷新，见 [[internal/journal/dec-cdn-cache-ttl-v2]]。
