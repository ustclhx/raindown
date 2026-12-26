---
type: resource
resource_kind: service
title: 客服坐席状态与锁单缓存 Redis
summary: 客服台专用 Redis 7 实例，维护坐席在线心跳、5 分钟可续期工单编辑锁与入站防重放去重键
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/cache/desk-redis-prod
  - 用户确认（2026-10-26）
verified_on: 2026-10-26
engine: Redis 7.2
memory_limit: 2GB
aliases:
  - 客服 Redis 实例
  - 坐席锁单缓存配置
---
客服台专用 2GB Redis 主从实例（与商店 Redis 隔离，连接串 `secret://desk/redis-url`），承载三类实时状态：

| 键前缀 | 用途 | TTL |
|---|---|---|
| `desk:lock:ticket:<id>` | 坐席编辑工单互斥锁（存坐席 ID） | **300 秒**（前端每 60 秒输入心跳续期） |
| `desk:agent:online:<aid>` | 坐席在线与当前负载数（实时派单依据） | 90 秒 |
| `desk:inbound:dedup:<msg_id>` | 入站邮件 Message-ID 与 Webhook 去重 | 24 小时 |

注意：工单编辑锁最初只有 60 秒且不续期，引发过双人同时回复同一客户事故，改造详情见 [[internal/desk/note-redis-session-collision]]。
