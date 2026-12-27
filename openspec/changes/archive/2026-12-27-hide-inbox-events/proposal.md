# Proposal

## Why

收件箱条目是写给使用者看的。用本人令牌、但声明成 AI 工具的身份读任务详情时，已经看不到收件箱事件；改从事件流读，却还读得到条目的标题和正文。

## What Changes

- 本人以外的身份从任务详情、事件分页、历史、事件流（补发和实时）和单条事件，都读不到收件箱事件。单条事件本来就只给本人，读收件箱事件的编号与读不存在的编号回复相同。
- 事件流跳过这些事件，后面的照常送达，断线重连不漏、不重复。
- 判断只留一处：所有读事件的地方共用同一个出口函数，它对读不到的事件返回"没有"，调用处不处理就过不了类型检查。守卫测试从接口清单里找出返回账本事件的接口，新增的没登记或没走出口就失败。
- 本人读到的不变；收件箱列表接口不变。命令行、网页、推送和中枢内部都没有以别的身份读事件流的。

## Impact

- 规格：`role-visibility`、`hub-daemon`、`provenance`。还没归档的 `remove-managed-dispatch`、`add-bot-connect` 改同一条要求，文字一并更新，免得归档时盖掉。
- 代码：`core/src/ledger/protocol.ts` 的 `toEventOut`、`toEventsOut`、`ownerOnlyEvent`；`hub/src/server/events.ts`、`hub/src/ledger/{routes,tasks}.ts`。
