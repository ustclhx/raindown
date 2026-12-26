---
type: resource
resource_kind: service
title: 商店 Redis 缓存与库存锁实例
summary: 商店专用 Redis 7 集群，存放购物车缓存、商品库存预热键、短信验证码与结账限流计数器
workspace: ws/shop
sources:
  - https://infra.bozhou-tea.example/cache/shop-redis-prod
  - 用户确认（2026-10-30）
verified_on: 2026-10-30
engine: Redis 7.2
memory_limit: 4GB
aliases:
  - 商店 Redis 配置
  - 购物车缓存实例
  - 库存 Redis 键前缀
---
商店 Redis 为主从哨兵架构（4GB 内存，`maxmemory-policy volatile-lru`），与客服台 Redis 物理隔离，连接串见 `secret://shop/redis-url`。

## 键命名空间与 TTL

| 前缀 | 用途 | 缺省 TTL |
|---|---|---|
| `shop:cart:<uid>` | 购物车快照缓存 | 7 天 |
| `shop:stock:<sku>` | 详情页可用库存只读缓存 | 60 秒（大促预热 2 小时） |
| `shop:rl:checkout:<key>` | 结账接口滑动窗口限流 | 60 秒 |
| `shop:sms:code:<phone_hash>` | 登录短信验证码 | 5 分钟 |

## 注意事项

- 严禁把真正决定扣库存的权威数据只放在 Redis；最终扣减以 Postgres `inventory_ledger` 乐观锁为准，Redis 仅做读缓存与防击穿，踩坑详情见 [[internal/shop/note-redis-cart-cache-bug]]。
- 内存占用超 75% 触发 P2 告警，严禁在生产执行 `KEYS *`，排查请用 `SCAN` 带 `COUNT 200`。
