---
type: resource
resource_kind: service
title: 工单破损照片附件存储桶 bozhou-desk-attachments
summary: 私有加密存储客户上传的茶器破损开箱照与面单截图，按 180 天生命周期自动清理（legal-hold 除外）
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/storage/bozhou-desk-attachments
  - 用户确认（2026-10-05）
verified_on: 2026-10-05
bucket: bozhou-desk-attachments
retention_days: 180
---
`bozhou-desk-attachments` 完全私有（严禁开启公网可读），用于存放客户发来的开箱破损照片、快递外箱面单图和发票截图。

- **访问方式**：坐席在客服台查看附件时，后端临时签发 **15 分钟有效** 的预签名 URL，严禁把长期有效链接贴进外部群聊（见 [[norms/desk-pii-masking]]）。
- **自动清理**：遵循 [[internal/desk/dec-ticket-retention-v2]]，默认对象打标签 `retention=180d`，满 **180 天**由存储桶生命周期策略自动删除；被标为涉诉的工单附件改打 `retention=legal-hold` 豁免清理。
- **上传限制**：经 [[internal/desk/note-attachment-compression]] 过滤后入桶，读写凭据存在 `secret://desk/attachments-bucket-rw`。
