---
type: plan
title: 客服一期 10 分钟定时轮询派单计划（已废止）
summary: 早期用 cron 每 10 分钟按坐席名单顺序平均分单，不区分破损急单与坐席忙碌度，已被实时派单取代
workspace: ws/desk
sources:
  - task:T-2026-048
  - 用户确认（2026-02-25）
verified_on: 2026-02-25
superseded_by: internal/desk/plan-sla-automation-phase2
---
2026 年初客服团队只有 5 个人时，派单靠一条每 10 分钟跑一次的脚本，把未分配工单按轮询顺序均分给所有当天排班的坐席，不看工单紧急程度也不区分技能组。

该做法带来两个明显毛病：最坏情况下破损急单光等分派就耗掉 10 分钟；刚休假或正在处理复杂批量破损的坐席照样被塞进新单。2026-10 已全面切换为按技能组实时派单与超时预警，本计划作废，以 [[internal/desk/plan-sla-automation-phase2]] 为准。
