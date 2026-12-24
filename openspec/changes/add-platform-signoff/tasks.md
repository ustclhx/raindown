# Tasks

第 1 节先合并。之后 2、3、4 可以并行，5 等 2–4 都合并。

## 1. 公共类型与账本（`packages/core`、`packages/hub/src/ledger`）

接口（其余各节只依赖这些）：

```ts
// core/src/bot-progress/types.ts
interface BotAnswersConfig {
  read: string[]; read_after: string[]; events: string; more?: string
  fields: { id: string; at: string; ask: string; options: string; answers: string; text: string }
  owner: { at: string; only: Record<string, (string | null)[]> }
  verified?: string
}
interface PlatformRecord {                 // 一条活动记录，按对照转好
  id: string; at: string; by_owner: boolean
  ask: { prompts: string[]; options: string[] } | null
  answers: string | null; text: string | null
}
type AnswersFailure = { reason: ProgressFailureReason; item: string }
type ReadAnswers = (c: BotAnswersConfig, item: string, after: string | null, o?: ReadProgressOptions)
  => Promise<{ ok: true; records: PlatformRecord[] } | { ok: false; failure: AnswersFailure }>
function answersDigest(p: BotProgressConfig): string
function answersVerified(p: BotProgressConfig): boolean

// core/src/ledger/platform-answer.ts
interface OwnerQuestion {                  // 一道待认的题
  task_id: string; asked_after: string; role: string; prompt: string; options: string[]
  target: { kind: 'submission'; submission_id: string } | { kind: 'question'; seq: number }
}
interface PlatformAnswer { bot: string; platform: string; item: string; ask: string; answer: string
  asked_at: string; answered_at: string }
type Judged = { ok: true; decision: 'accept' | 'return' | 'answer'; text: string }
  | { ok: false; failed: 'not_owner' | 'not_that_question' | 'prompt_differs' | 'asked_before' }
function ownerPrompt(q: { task_id: string; goal: string; n: number; question?: string }): string
function judgeAnswer(q: OwnerQuestion, ask: PlatformRecord, answer: PlatformRecord): Judged

// hub/src/ledger/store.ts
openOwnerQuestions(): OwnerQuestion[]      // 等本人签收的结果单 + 没有本人答复的提问；不含试单
```

- [ ] 1.1 上面的类型、`answers` 的 zod 模式与 JSON Schema、`ownerPrompt`、`judgeAnswer`（D1、D3、D4）
- [ ] 1.2 事件：三个事件的 `platform_answer`、`via: platform`、`task.unblocked.resumed`、`task.question_answered`；写入核验、投影、重放、`openOwnerQuestions`（D5、D6）
- [ ] 1.3 `submissionOutcome` 与 `settlement` 认"有一问没答"；`owner_return` 接受带 `platform_answer` 的签收（D6、D9）
- [ ] 1.4 `wakeTargets`（D10）；随机事件序列测试加上新事件

## 2. 读答复与验证命令（`packages/core/src/bot-progress`、`core/src/ops/bots.ts`、`hub/src/bot-archive`）

依赖 1。不碰交付服务。

- [ ] 2.1 `readAnswers`：运行、翻页、对照、时限与上限（D1、D2）
- [ ] 2.2 操作 `bot_check_answers`（只限本人，`--item`、`--confirm`）和接口 `POST /v1/bots/:id/check-answers`；`bot add`、`bot edit` 不接受手写的 `verified`（D7）
- [ ] 2.3 测试覆盖：多出没登记的字段不算本人；改登记后自动关掉；两种结构不同的输出

## 3. 交付服务（`packages/hub/src/delivery`）

依赖 1。提供：

```ts
applyPlatformAnswer(q: OwnerQuestion, judged: Extract<Judged, { ok: true }>, proof: PlatformAnswer)
  : 'applied' | 'wait_evidence' | 'evidence_failed' | 'settled'   // settled：已经有了结论，忽略
// createDeliveryService 的新选项
asksOnPlatform?: (role: string) => boolean  // 这个角色的 bot 有没有验证过
```

- [ ] 3.1 卡住时持有人再上报即恢复；有一问没答的不自动完成（D6）
- [ ] 3.2 `applyPlatformAnswer`，在一个写事务里核对和写入（D4、D5、D8）
- [ ] 3.3 回执的 `ask_owner`；`agent-text-size.test.ts` 没启用时的数不变，另加启用时的一项（D3）
- [ ] 3.4 撤回（D9）

## 4. 网页与命令行文字（`packages/hub/src/ui`、`packages/core/src/ops/delivery.ts`）

依赖 1，用假数据开发，不依赖 2、3。

- [ ] 4.1 任务页：在平台上由本人答复、撤回按钮与撤不回的说明、没等到回答就接着做、平台上通过但取证没过
- [ ] 4.2 看板：平台上的答复最后读到几点；`task show` 同样的内容
- [ ] 4.3 桌面与手机、深色与浅色走查

## 5. 接起来（`packages/hub/src/bot-progress`、`hub/src/server/run.ts`）

依赖 2、3、4。

- [ ] 5.1 每轮进度之后读答复：挑事项、记编号、逐题核对、交给 `applyPlatformAnswer`；`ProgressSourceStatus` 加 `answers: { last_success_at, problem } | null`（D2）
- [ ] 5.2 端到端：D8 每一行一条；中枢重启、状态文件丢失后不漏签、不重签
- [ ] 5.3 文档与 PRD（proposal 的 Impact 所列）

## 6. 上线

- [ ] 6.1 部署后不启用，核对现有任务和字数都没变
- [ ] 6.2 主管按 D7 的表实测并记录结果；全部符合才 `--confirm`
- [ ] 6.3 启用后用一张真实任务从交单走到签收，使用者只点一次
