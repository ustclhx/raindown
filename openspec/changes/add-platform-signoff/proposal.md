# Proposal

## Why

要本人点头的任务，使用者在 bot 的平台上已经答过"通过"，Raindown 仍要他再签一次。另外，bot 在 Raindown 里提过问、使用者却在平台上答了，bot 接着交结果单会被拒（`not_running`），任务一直停在"等回答"。

## What Changes

- 使用者在平台上答一次就算数：中枢每分钟自己从平台读答复，核对无误后签收或退回，记明"在平台上由本人答复"。bot 报来的不算，聊天不读，意思不猜。
- 交结果单和提问的回执里多一句现成题面，bot 照原文问。平台没验证过、或这张任务不用本人看时没有这句，bot 不多读一个字。
- 提问后 bot 可以直接接着交单。那一问还没查到本人答复的，不自动完成。
- 在平台上签收的可以在 Raindown 撤回并退给 bot 重做。
- 平台上读到的答复不再叫醒 bot，平台已经送到了。
- 缺省关着。每个 bot 平台要先实测"bot 不能冒充本人"，由本人确认后才生效。

## 不加会坏什么

- 登记里的 `answers` 一节：现在读的事项列表里没有"谁答的、答的哪道题"。
- "已验证"标记：没验证就启用，bot 可能替本人签收。
- 事件 `task.question_answered`：bot 先交了单、本人的答复后读到时，没有地方记，任务只能再让本人点一次。
- 撤回：误认了没有办法改正。

## 不做

- 扫聊天、用模型判断意思、把平台上关闭事项当签收、按 bot 的转述签收。
- 往平台写东西、替 bot 提问；拦住 bot 在自己平台上直接发布。
- 从别的机器读；平台上改口后自动撤回。
- 一次问几件事时拆开认：只认单独问的那一题。

## Impact

- 规格：新增 platform-signoff；改 delivery-tasks、task-ledger、task-interaction、role-wake、platform-progress。
- 代码：`packages/core`（登记、读答复、核对、事件）、`packages/hub`（账本、交付服务、定时、网页）、`packages/cli`（验证命令由操作生成）。
- 文档：`docs/prd.md` §8、§11.2、§12、§14，`docs/bot-archive.md`、`docs/delivery-tasks.md`、`docs/hub-auth.md`。
