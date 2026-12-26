---
type: resource
resource_kind: repo
title: 客服系统代码仓 bozhou-desk
summary: 柏舟客服台前后端 Monorepo，包含工单 API、入站邮件解析器、坐席前端与周报导出工具
workspace: ws/desk
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-desk
  - 用户确认（2026-11-04）
verified_on: 2026-11-04
repo_url: https://git.bozhou-tea.example/bozhou/bozhou-desk
default_branch: main
---
`bozhou-desk` 包含四个子包：

- `apps/agent-ui`：坐席工作台前端（工单列表、锁单编辑框、右侧商店订单侧栏）；
- `apps/desk-api`：工单状态机、派单队列、SLA 计时与退款审批流；
- `packages/mail-parser`：MIME 邮件解析、引用回复折叠、附件 HEIC 压缩；
- `packages/desk-reports`：每周 CSAT 与破损归因统计脚本（见 [[skills/desk-weekly-csat-export]]）。

本地开发使用内置 Docker Compose 启动隔离库，CI 检查与提交规范见 [[norms/pr-verification-note]] 与 [[internal/git-branch-and-tag-conventions]]。
