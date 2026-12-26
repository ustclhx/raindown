---
title: 代码改动的结果单必须写明实测命令与结果
summary: 涉及代码或配置变更的任务交结果单时，列出实跑过的命令、测试输出摘要和未覆盖部分
version: 2
effective_on: 2026-04-01
owner: user
deliverables:
  - code-change
enforced_by:
  checker: required_fields
aliases:
  - 交结果单要写怎么测的
  - PR 验证记录怎么写
  - 代码评审自测要求
  - 提交前验证说明
---
提交代码或配置改动的任务，结果单里必须写出实际运行过的验证命令（例如 `pnpm test`、`pnpm typecheck` 或预发接口实测）以及关键输出摘要，不能只写"已自测通过"。

若因环境限制有未覆盖的分支（如第三方回调或真机支付），要单独注明哪一项没测、打算在预发还是灰度阶段补测。第 2 版补充：改数据库脚本时须附上本地回滚验证记录。
