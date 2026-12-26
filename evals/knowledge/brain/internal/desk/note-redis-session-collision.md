---
type: note
title: 客服坐席 Redis 锁单撞单事故排查与修复（2026-06）
summary: 2026-06 因工单编辑锁仅 60 秒且无续期机制，发生两位坐席同时回复同一破损工单且给出相反赔付方案的撞单事故
workspace: ws/desk
sources:
  - task:T-2026-219
  - https://sentry.bozhou-tea.example/issues/DSK-902
verified_on: 2026-10-15
aliases:
  - 两个客服同时回复同一单怎么回事
  - 客服锁单时间多长
  - desk Redis 撞单修复
---
2026-06-16 下午一张高价紫砂壶破损单出现严重撞单：坐席 A 正在核对仓库库存并撰写 300 字补发说明，耗时约 2 分钟；结果锁键在第 60 秒自动过期，坐席 B 抢入该单直接承诺全额退款，顾客前后相差 40 秒收到两封互相矛盾的回信。

## 修复后的锁单机制（取代 [[internal/desk/note-session-lock-v1]]）

1. **锁时长延长并支持续期**：[[internal/desk/res-svc-redis-session]] 的 `desk:lock:ticket:<id>` 缺省 TTL 从 60 秒改为 **300 秒（5 分钟）**；只要前端编辑框有输入或光标活跃，每 60 秒发一次心跳自动续期。
2. **发信前乐观版本校验**：提交回复 API 时强制校验工单 `message_count` 与持锁者是否为当前坐席；若期间已有新回复或锁已被主管强行接管，接口返回 `409 ticket_reply_conflict` 并把对方新回复高亮展示，绝不静默发出。
3. **主管强制接管**：客服主管在坐席临时掉线时可点"接管工单"，原坐席端收到实时提示并禁用发送按钮。
