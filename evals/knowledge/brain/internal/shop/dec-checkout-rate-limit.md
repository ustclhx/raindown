---
type: decision
title: 商店结账下单接口限流策略
summary: 对 /api/checkout 与 /api/inventory/reserve 实施按账号每分钟 6 次、按 IP 每分钟 30 次的滑动窗口限流
workspace: ws/shop
sources:
  - task:T-2026-348
  - 用户确认（2026-09-28）
verified_on: 2026-11-02
status: approved
decided_on: 2026-09-28
expected_outcome: 挡住抢购脚本高频刷单，正常买家误拦率低于 0.1%
aliases:
  - 商店下单限流阈值
  - checkout 返回 429 原因
  - 防黄牛刷单限流怎么配的
---
商店结账路径在 [[internal/shop/res-svc-redis-inventory]] 上执行两层滑动窗口限流：

- **按登录账号**：`/api/checkout` 与 `/api/inventory/reserve` 合并计数，常规每分钟 **6 次**，限量上新场次收紧至每分钟 **3 次**。
- **按源 IP**：每分钟 **30 次**（出口 NAT 场景较宽容，优先靠账号限流）；对命中可疑指纹的 IP 直接下发人机验证。
- **超限返回**：HTTP `429 Too Many Requests`，响应头带 `Retry-After` 秒数，错误码 `checkout_rate_limited`，前端提示"当前下单人数较多，请稍候重试"，不自动静默重试。

*注：本规则只管商店结账接口，内容站爬虫限流见 [[internal/journal/note-crawler-rate-limit]]，客服入站 Webhook 限流见 [[internal/desk/dec-webhook-rate-limit]]。*
