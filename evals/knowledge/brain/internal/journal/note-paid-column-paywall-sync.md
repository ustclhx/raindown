---
type: note
title: 付费专栏购买状态同步机制与延迟排查
summary: 读者在商店买完付费专论后通过异步事件同步至内容站鉴权表，正常 5 秒内解锁，最长容忍 60 秒并提供手动刷新
workspace: ws/journal
sources:
  - task:T-2026-322
verified_on: 2026-10-12
aliases:
  - 买了付费专栏看不了怎么查
  - 专栏权限同步延迟
---
付费专论（`paid-monograph`）统一借用商店的 KestrelPay 支付收单，支付成功后由商店发一条签名事件 `entitlement.granted` 到内容站 `/api/internal/entitlements`（验签密钥 `secret://journal/entitlement-sync-secret`）。

- **正常时效**：支付回调入账后 **5 秒内** 写入内容站权限表并刷新边缘 KV；同步队列按 2s/5s/15s 重试，99.9% 在 **60 秒内** 解锁。
- **客户反馈"付了钱还是锁住"的排查顺序**：
  1. 先确认客户在内容站登录的手机号与商店下单手机号是不是同一个（80% 的工单都是登错账号）；
  2. 查商店 `entitlement_outbox` 表该订单状态是否为 `delivered`，若是 `failed` 直接跑 `pnpm sync:entitlement --order <order_no>` 补推；
  3. 让客户点付费墙上的"已购买？重新校验权限"按钮绕过浏览器本地 30 秒缓存。
