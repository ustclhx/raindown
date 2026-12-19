## 1. 演示脚本

- [x] 1.1 `scripts/demo.ts`：子命令分发、演示目录与端口的解析、拒绝默认数据目录（D2）、干净环境（D4）；`package.json` 增加 `demo` 脚本
- [x] 1.2 `init`：调用现有初始化，写端口、演示标记、项目 `ws/demo`（主管关闭）、空的模拟仓库并登记；可重复执行（D2、D3、D5）
- [x] 1.3 `start`（前台、端口探测、信号转发）、`status`、`ui`、`env`（D6、D8）
- [x] 1.4 `reset`：三项前置检查，不带 `--yes` 只打印（D7）
- [x] 1.5 测试（临时目录与临时主目录，不触碰真实的默认数据目录）：覆盖 spec 的全部 Scenario
- [x] 1.6 `docs/demo.md`；`README.md` 增加指向

## 2. 接入摸底

- [x] 2.1 Claude Code：按 D9 实测并记录（同名条目覆盖需要全局同名配置才能复现，未复测，文档标为未核实）
- [x] 2.2 Codex：按 D9 实测并记录（受信任项目的 `.codex/config.toml` 需要写全局信任才能验证，未核实）
- [x] 2.3 Antigravity：按 D9 实测并记录（`agy -p` 在测试机上因账号资格检查未通过而不可用，改用 `agy acp` 完成同一组实测）
- [x] 2.4 汇总成 `docs/agent-access.md`：三家对照表、对 `add-role-claims` 的建议（配置片段怎么生成、哪些限制要在工具名和说明上避开）
