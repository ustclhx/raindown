# Proposal

## Why

要本人点头的任务，使用者在 bot 的平台上已经答过"通过"，Raindown 仍要他再签一次。另外，bot 在 Raindown 里提过问、使用者却在平台上答了，bot 接着交结果单会被拒（`not_running`），任务一直停在"等回答"。

## What Changes

- **提问后可以接着交单**（先单独上线）：持有人再上报，任务就恢复进行中，结果单照这张任务原来的规则走。日报注明"没等到回答"。
- **平台上答一次就签收**：交单回执里给一句固定题面，bot 照原文问；中枢自己从平台读到本人选了"通过"就签收，选"要改"或写了意见就退回。
- 平台来的签收可以在 Raindown 撤回，和退回自动完成的任务是同一个动作。
- 平台签收缺省关着，实测 bot 不能冒充本人、由本人确认后才生效。

## 不加会坏什么

- 登记里的 `answers`：现有的事项列表里没有谁答的、答的哪道题。
- 确认标记：没验证就启用，bot 可能替本人签收。
- 每份待签收结果单的读取进度：事项一关闭或记录一多，就找不回那道题。
- 撤回：误认了没法改正。

## 不做

- 从平台认别的题：bot 的普通提问、上线批准等都不读。
- 含外部内容的任务：不给题面，照旧在 Raindown 点一次。
- 扫聊天、猜意思、采信 bot 转述、把关闭事项当签收、往平台写东西。
- 平台上改口后自动撤回；从别的机器读。

## Impact

- 规格：新增 platform-signoff；改 delivery-tasks、task-ledger、daily-report、role-wake、platform-progress、task-board-web。
- 代码：`packages/core`、`packages/hub`、`packages/cli`；分块见 tasks。
- 文档：`docs/prd.md` §8、§11.2、§12、§14，`docs/bot-archive.md`、`docs/delivery-tasks.md`、`docs/hub-auth.md`。
