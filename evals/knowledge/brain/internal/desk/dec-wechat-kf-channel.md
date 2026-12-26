---
type: decision
title: 提议：把微信视频号小店会话接入柏舟客服台
summary: 拟通过官方客服消息回调把视频号小店咨询统一汇入 desk 工单队列，目前正在评估接口配额与 48 小时回复窗限制
workspace: ws/desk
sources:
  - task:T-2026-434
  - 用户确认（2026-11-16）
verified_on: 2026-11-16
status: proposed
expected_outcome: 客服无需在微信后台与柏舟客服台两头来回切换，统一核算首响 SLA 与 CSAT
---
商店 10 月开始在微信视频号试点直播带货茶器，目前售后会话分散在视频号原生客服端，导致坐席容易漏看且无法直接关联 `bozhou-shop` 的破损补发单。本提案建议把视频号会话接入 `bozhou-desk`（尚未最终批准）。

待评估项：
1. 平台规定用户最后一条消息超过 48 小时后禁止通过 API 主动回发，与我司部分物流核实超 48 小时的工单流程冲突，需设计短信回呼兜底；
2. 视频号订单号格式与自营商店不同，[[internal/desk/note-order-lookup-bridge]] 订单侧栏需扩展渠道字段。
