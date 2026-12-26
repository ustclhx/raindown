---
type: note
title: 内容站 CDN 边缘缓存未刷新事故复盘（2026-08）
summary: "2026-08 因发稿脚本拼错 Surrogate-Key 前缀且响应头漏写 Vary: Accept-Encoding，导致读者持续看到旧稿与乱码压缩页"
workspace: ws/journal
sources:
  - task:T-2026-299
  - https://sentry.bozhou-tea.example/issues/JRN-614
verified_on: 2026-09-22
aliases:
  - 内容站改文章不生效怎么回事
  - CDN 缓存刷新失败复盘
  - Vary Accept-Encoding 踩坑
---
2026-08-27 编辑紧急修正一篇《建阳兔毫釉烧成温度》里的错别字（把 1310℃ 误写成 1130℃），合并 PR 后长达 40 分钟仍有大量读者在微信里打开的是旧内容，另有少量旧版浏览器打开报解压乱码。

## 两条独立根因

1. **标签名不一致**：源站 nginx 写出的头是 `Surrogate-Key: post-<slug>`，但 CI 刷新脚本调 PineEdge API 清的是 `article-<slug>`，接口返回 `200 OK`（空命中不报错），结果缓存根本没清掉。
2. **漏写 `Vary` 头**：源站开启 Brotli 压缩后漏加 `Vary: Accept-Encoding`，CDN 把 Brotli 压缩体当成默认副本发给了只支持 gzip 的旧客户端。

## 已落地的护栏

- 标签前缀统一收口到共享常量 `article-<slug>`，CI 刷新后自动带 `Cache-Control: no-cache` 以外的普通请求抽验 `X-Build-Sha` 响应头，不匹配直接标红。
- 边缘配置强制补上 `Vary: Accept-Encoding`，并写入 [[internal/journal/dec-cdn-cache-ttl-v2]]。
