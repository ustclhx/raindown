# 升级前只用自带设置的数据（测试夹具）

和 `../before-playbook/` 同一版旧程序（提交 d31ae79c）、同一个脚本造的：`bun scripts/upgrade-check.ts --freeze-plain <还不存在的目录>`，重做的步骤也一样，不要手改。
内容全是虚构的，停在 2026-12-20，不含令牌和凭据。

有三份随程序写下的约定文件、写着 `general` 的总入口 `lead`、一个做事的角色 `aa`，和待领、进行中、等签收的任务各一张。
`upgrade-builtin-only.test.ts` 用它验证升级后什么文件都不用改，每次都在临时副本上打开。
