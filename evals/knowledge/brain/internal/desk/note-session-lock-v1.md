---
type: note
title: 旧版客服 60 秒固定锁单说明（已废止）
summary: 早期工单编辑锁写死 60 秒 TTL 且无前端心跳续期，导致写长回复必被抢单，现已改为 5 分钟可续期锁
workspace: ws/desk
verified_on: 2026-01-28
superseded_by: internal/desk/note-redis-session-collision
---
客服台一期的锁单逻辑非常简单：坐席点开工单即在 Redis 里执行 `SET desk:lock:ticket:<id> <agent_id> EX 60 NX`，不续期也不在提交回复时二次校验锁归属。

实际工作里坐席查物流轨迹加写回复经常超过 90 秒，60 秒一过锁自动释放，频频导致两位坐席同时回复同一位顾客。2026-06 已全面升级为 5 分钟心跳续期锁与 `409` 发送前校验，见 [[internal/desk/note-redis-session-collision]]。
