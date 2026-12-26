---
name: desk-weekly-csat-export
description: 每周一上午导出上周客服满意度（CSAT）、首响达标率与破损工单占比报表的操作与复核步骤
metadata:
  version: "1"
  workspace: ws/desk
---
# 每周客服满意度报表导出

每周一 10:00 前，客服主管运行导出脚本生成上周（周一 00:00 至周日 23:59，北京时间）服务质量周报，供周会复盘。

## 运行命令

```sh
pnpm --filter @bozhou/desk-reports export:weekly-csat \
  --week 2026-W47 \
  --out ./out/csat-2026-W47.csv
```

## 导出前核对要点

1. 确认口径是现行版本（仅统计已关闭工单在 72 小时内收到的客户评分，**不把未评价工单计入满意**，见 [[internal/desk/note-weekly-csat-formula]]）。
2. 自动标记为 `spam` 或系统合并关闭的重复单已自动剔除；手工抽查前 5 条 1–2 分差评，核对是否有未闭环的破损补发或退款挂账。
3. 导出 CSV 带 UTF-8 BOM，禁止包含客户手机号和收件人姓名；群内只发汇总表和脱敏后的差评归因统计。
