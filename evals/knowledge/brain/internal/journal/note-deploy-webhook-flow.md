---
type: note
title: 内容站 Git 推送触发自动部署 Webhook 验签说明
summary: bozhou-journal 仓库推送与 PR 事件经 HMAC-SHA256 验签后触发构建器，分支白名单防任意分支覆盖生产
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal/settings/hooks
verified_on: 2026-10-16
---
`bozhou-journal` 合并到 `main` 或更新 PR 时，Git 服务向部署触发器 `https://deploy-hook.internal.bozhou-tea.example/journal` 发 POST 回调。

## 验签与安全边界

1. 校验请求头 `X-Git-Sig-256`（`sha256=<hex>`），使用 `secret://journal/deploy-webhook-secret` 对原始字节流算 HMAC-SHA256，校验不过直接 `403`。
2. 校验事件 `X-Git-Delivery` 唯一 ID（Redis 去重 1 小时），防止网络抖动重放导致并发两次构建互相覆盖。
3. **分支白名单**：只有 `refs/heads/main` 允许写生产桶并清 PineEdge 缓存；PR 事件只允许部署到 `preview-journal.bozhou-tea.example` 的隔离目录。

排查构建没触发时，先去 Git 仓库 Hooks 页看最近一次投递状态码与响应耗时（超时线 5 秒）。
