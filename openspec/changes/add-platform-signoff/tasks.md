# Tasks

顺序：1 单独上线 → 2 → 3、4、5 并行 → 6 → 7。每次合并都要能编译、测试全过。公共导出、操作注册、JSON Schema 只在第 2 节改。

## 1. 提问后接着交单（可先上线；`core/src/ledger`、`core/src/reports`、`hub/src/delivery`、`hub/src/ledger`、`hub/src/reports`、`hub/src/ui`）

- [x] 1.1 `task.unblocked` 加 `resumed`；账本核对写入者是持有人、与它的上报同批（D1）
- [x] 1.2 交付服务：查重、恢复、拒收整批回滚；改 `delivery-submit.test.ts` 里"卡住时不能报失败"的用例
- [x] 1.3 不叫醒；收件箱关闭那条提问，重启补偿后也不重开；新提问不被误关
- [x] 1.4 任务详情（网页、命令行）与日报的说明
- [ ] 1.5 随机事件序列测试加上恢复；部署

## 2. 类型、协议和校验（一个合并请求，行为不变）

```ts
// core/src/bot-progress/types.ts
interface BotAnswersConfig {
  read: string[]; read_after: string[]; records: string
  fields: Record<'id'|'at'|'questions'|'prompt'|'options'|'label'|'answers'|'text', string>
  owner: { at: string; only: Record<string, (string | null)[]> }
  confirmed?: { digest: string; at: string }           // 只由确认命令写
}
interface PlatformRecord {
  id: string; at: string; by_owner: boolean
  questions: { prompt: string; options: { label: string; extra: boolean }[] }[]  // 不是提问为空
  answers: string | null; text: string | null
}
// 读一页；budget 由一个 bot 的一轮共用，读的时候扣
type ReadRecords = (c: BotAnswersConfig, item: string, after: string | null, budget: ReadBudget)
  => Promise<{ ok: true; records: PlatformRecord[] } | { ok: false; reason: ProgressFailureReason }>
interface ReadBudget { commands: number; bytes: number; deadline: number; signal?: AbortSignal }
type AnswersState = 'off' | 'unconfirmed' | 'on'
function answersState(bot: BotRegistration, all: BotRegistration[]): AnswersState
function answersDigest(bot: BotRegistration): string

// core/src/ledger/platform-signoff.ts
interface SignOffQuestion { task_id: string; submission_id: string; role: string
  submitted_at: string; prompt: string; options: ['通过', '要改'] }
const SIGN_OFF_CHECKS = ['owner', 'question', 'order', 'current', 'answer'] as const
interface SignOffJudgement { checks: Record<(typeof SIGN_OFF_CHECKS)[number], boolean>
  decision: { kind: 'accept' } | { kind: 'return'; reason: string } | null }   // 全过才有
function signOffPrompt(t: { task_id: string; goal: string; version: number }): string | null
function judgeSignOff(q: SignOffQuestion, ask: PlatformRecord, answer: PlatformRecord,
  o: { current: boolean; now: number }): SignOffJudgement
interface PlatformAnswer { bot: string; platform: string; item: string; ask: string; answer: string
  asked_at: string; answered_at: string }

// 给网页和命令行：一张任务此刻的情况
interface PlatformSignOffStatus { platform: string; last_read_at: string | null
  problem: ProgressFailureReason | null
  state: 'looking' | 'asked' | 'waiting_evidence' | 'confirming' | 'evidence_failed' }
```

- [x] 2.1 上面的类型和纯函数，登记模式、角色重复的检查（D2–D4、D7）
- [x] 2.2 `platform_answer` 的事件模式、账本核对、投影与重放；`owner_return` 接受平台签收；`wakeTargets` 跳过平台退回；外部请求带不进来（D6、D8、D9）
- [x] 2.3 回执的 `ask_owner`、接口 `POST /v1/bots/:id/check-answers`、`PlatformSignOffStatus` 的响应模式；接口先返回"没启用"

## 3. 读记录与确认命令（`core/src/bot-progress`、`core/src/ops/bots.ts`、`hub/src/bot-archive`）

- [x] 3.1 `ReadRecords`（D5）
- [x] 3.2 `bot check-answers`：题面、逐项结果、`--confirm`；启用状态的读写（D7）

## 4. 交付服务（`hub/src/delivery`）

```ts
signOffQuestions(): SignOffQuestion[]          // 待签收、不含外部内容、有交单角色的
applyPlatformSignOff(q: SignOffQuestion, d: NonNullable<SignOffJudgement['decision']>, proof: PlatformAnswer)
  : Result<'applied' | 'waiting_evidence' | 'evidence_failed' | 'not_current'>
// createDeliveryService 的新选项，缺省一律 false
platformSignOff?: (role: string) => boolean
```

- [x] 4.1 上面两个函数，在一个写事务里复核（D4、D6）
- [x] 4.2 给题面；`agent-text-size.test.ts` 没启用时的数不变，启用时另列一项（D3）
- [x] 4.3 撤回（D8）

## 5. 网页与命令行文字（`hub/src/ui`、`core/src/ops/delivery.ts`）

- [x] 5.1 用第 2 节的类型和假数据：在平台上由本人签收或退回、撤回、取证没过、最后读到几点
- [x] 5.2 桌面与手机、深色与浅色走查

## 6. 接起来（`hub/src/platform-signoff/` 新目录、`hub/src/bot-progress/service.ts`、`hub/src/server/run.ts`）

- [x] 6.1 找题、盯题、进度文件、轮转与预算（D5）
- [x] 6.2 端到端：D9 每行一条；答完就关闭、超过 500 条、取证晚通过、重启、丢进度文件、写账本后没来得及存进度、一个事项一直失败
- [x] 6.3 文档与 PRD

## 7. 启用

- [ ] 7.1 部署后不启用，核对现有任务和回执字数没变
- [ ] 7.2 按 D7 实测，结果给使用者看，符合才确认
- [ ] 7.3 用一张真实任务走完，使用者只点一次
