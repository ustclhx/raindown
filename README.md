# Raindown

给个人和中小团队用的人机协同工具：任务看板、角色与权限、分级知识库、数据与成效判定。Raindown 不运行 agent，任何能讲 MCP 的 agent 或 bot 都能进来领活、交结果。它还能给 bot 的人设、记忆和技能留历史版本，见 [bot 存档](docs/bot-archive.md)；反复要做的事、要几个 bot 配合的事、每天到点做的事，写成一页[做法](docs/knowledge.md#做法页一件活怎么做写在一页里)。
产品定义见 [docs/prd.md](docs/prd.md)，当前变更见 `openspec/changes/`。

## 安装和使用

第一次用、升级、卸载，或者以前用过旧版：照 [安装说明](docs/install.md) 一步步做，从装依赖一直到接上第一个项目、签收第一张任务。

想先试一试或做验收：`bun install` 后运行 `bun run demo init && bun run demo start`，起一套不含真实资料、可随时清空的演示环境，见 [docs/demo.md](docs/demo.md)。

依赖版本和可选工具见[安装说明第 1 步](docs/install.md#1-装好依赖)。

## 开发

开发用的代码和常驻服务用的代码分开放（见安装说明第 2 步）。在开发的这份里用 `bun packages/cli/src/main.ts <命令>`，不要 `bun link`，否则 `raindown` 命令会改指开发目录。

```bash
bun install
bun test          # 单元与集成测试
bun run lint      # Biome
bun run typecheck # tsc --noEmit
bun run schemas:gen   # 由 zod 定义重新生成 schemas/ 下的 JSON Schema
bun run schemas:check # 检查 schemas/ 是否与定义一致（不一致则非零退出）
```

用户数据位于 `~/raindown-home`（可用 `RAINDOWN_HOME` 覆盖），不进入本仓库。
