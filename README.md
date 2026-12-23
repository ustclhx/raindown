# Raindown

给个人和中小团队用的人机协同工具：任务看板、角色与权限、分级知识库、数据与成效判定。Raindown 不运行 agent，任何能讲 MCP 的 agent 或 bot 都能进来领活、交结果。
产品定义见 [docs/prd.md](docs/prd.md)，当前变更见 `openspec/changes/`。

## 安装和使用

第一次用、升级、卸载，或者以前用过旧版：照 [安装说明](docs/install.md) 一步步做，从装依赖一直到接上第一个项目、签收第一张任务。

想先试一试或做验收：`bun install` 后运行 `bun run demo init && bun run demo start`，起一套不含真实资料、可随时清空的演示环境，见 [docs/demo.md](docs/demo.md)。

## 依赖

| 工具 | 版本 | 用途 |
|---|---|---|
| Bun | ≥ 1.4 | 运行时与测试（代码保持 Node 兼容） |
| git | ≥ 2.28（已在 2.39.5 上验证） | brain / raw / config 仓库；`raindown doctor` 检查此版本 |
| gitleaks | ≥ 8.19.0（已在 8.30.1 上验证） | 密钥扫描；需要 `gitleaks stdin` 与 `gitleaks git --staged` 子命令 |
| sops、age | 已在 3.13.3、1.3.2 上验证 | 只有要存密钥时才需要（带鉴权的叫醒、Telegram），见 [docs/secrets.md](docs/secrets.md) |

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
