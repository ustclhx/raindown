---
type: decision
title: 旧版工单与附件永久保存政策（已被取代）
summary: 早期对所有工单正文与客户上传照片均不做清理、永久留存，因存储费膨胀与隐私合规要求已废止
workspace: ws/desk
sources:
  - task:T-2025-331
  - 用户确认（2025-10-05）
verified_on: 2025-10-05
status: superseded
decided_on: 2025-10-05
expected_outcome: 保留全部历史沟通与照片以备随时翻查
superseded_by: internal/desk/dec-ticket-retention-v2
---
客服台刚上线时未设置任何生命周期清理规则，所有客户来信、垃圾邮件记录和手机拍的 10MB 破损原图一律永久保留。

运行一年后附件桶突破 900GB，且包含大量早年过期的快递面单地址照片。2026-08 已切换为工单文字留 3 年、附件留 180 天、涉诉单加 `legal-hold` 的现行策略，见 [[internal/desk/dec-ticket-retention-v2]]。
