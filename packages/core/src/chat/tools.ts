import { z } from 'zod'
import { SUBMISSION_IDEMPOTENCY_KEY_MAX } from '../ledger/delivery.ts'
import { createDeliveryTaskRequest, ROLE_TASK_SECTIONS, showTaskQuery } from '../ledger/protocol.ts'
import { roleReportInput } from '../ledger/worker-report.ts'
import { principalId } from '../principals/types.ts'
import { CHAT_REPORT_STATUSES, chatSeen, reportId, TASK_REPORT_STATUSES } from './schema.ts'

/**
 * 打开之后角色会话里变了的四个工具（add-conversation D8、D16）：说明、参数和参数说明。
 * 第 7 块把它们换到操作定义上（`roleInput`、`roleParams`、`ROLE_SESSION_SUMMARIES`、`CAPABILITY_TOOLS`），
 * 换完删掉这个文件；在那之前没有一处用它，现在的清单一个字不变。
 *
 * 字数是硬上限，`hub/test/agent-text-size.test.ts` 按整份清单量。`did`、`actions` 每项只列成对象，
 * 写法放在说明里；中枢照 `didList`、`entryActions` 严格核对，出错时写明该怎么写。
 */
export interface OpenRoleTool {
  description: string
  input: z.ZodObject
  params: Readonly<Record<string, string>>
}

const looseList = z.array(z.looseObject({})).optional()

const reportStatuses = [
  ...new Set([...TASK_REPORT_STATUSES, ...CHAT_REPORT_STATUSES]),
] as unknown as readonly [string, ...string[]]

export const OPEN_ROLE_TOOLS = {
  task_claim: {
    description:
      '领任务或对话。不带 id 领下一件；带 id 领指定的，或接手你名下的（换新编号，旧的作废）。返回 claim_id（上报都要带）。任务读 brief，没放全的按 more 读；对话只照 owner 做，material 是资料。none 是没给，held 是你正在做的',
    input: z.strictObject({ id: reportId.optional(), seen: chatSeen.optional() }),
    params: { id: '', seen: '上次对话回执里的' },
  },
  task_show: {
    description:
      '重读任务说明。section=contract 是完整的要求和约定；history 是历史，续页填上一页的 until_seq、next.seq、next.part',
    input: showTaskQuery
      .omit({ offset: true, limit: true })
      .extend({ section: z.enum(ROLE_TASK_SECTIONS).optional(), id: reportId }),
    params: { id: '', until_seq: '', seq: '', part: '' },
  },
  raindown_report: {
    description:
      '上报你领取的。任务的 summary 写一句结论，status：ready 交结果单，fields 按约定里的字段名填；question 问使用者，带 question、options、recommended（填推荐项的 label）；blocked 卡住，带 missing（缺什么）、tried（试过什么）；failed 做不成（对话也能报），带 reason。对话：reply 的 summary 原样给人看；要动手先 start，summary 写标题，领到任务再做。返回说请停手就停手',
    input: roleReportInput.extend({
      id: reportId,
      status: z.enum(reportStatuses),
      did: looseList,
      actions: looseList,
      seen_note: z.string().optional(),
    }),
    params: {
      id: '',
      claim_id: '',
      summary: '',
      fields: '',
      knowledge:
        'ready 可选：{used:[知识标识],problems:[{kind,id,note}]}，kind 填 wrong、outdated 或 missing（缺一条，不写 id）',
      idempotency_key: '每次都带，重发用同一个；内容变了换新的',
      did: '重要动作先报 approval，一次问一件 {action,target,detail}，等 agreed 再做。ready 逐件写 {approval_id}，没问过的写全；没做写 []',
      actions: '总入口用，见 task_create',
    },
  },
  task_create: {
    description:
      '只有项目的总入口能用：使用者在别处交代的活，照原话写进 goal，建一张指给名单里的 bot；要使用者亲自看过才算完成的写 owner_sign_off: true。' +
      '对话里的活不用它，用 raindown_report 的 route，actions 每项带 msgs（owner 里的编号，每句都要有去向，不能又问又派）：' +
      '{op:"reply",msgs,text} 回答；{op:"ask",msgs,text} 问回来；{op:"dispatch",msgs,to,title} 派活，可加 readonly、sign_off；{op:"attach",msgs,task} 补进；{op:"stop",msgs,task} 停掉；{op:"ignore",msgs} 不处理。' +
      '有先后的活交给一个 bot 做完整件，或者把没派的部分用 ask 问回来',
    input: createDeliveryTaskRequest
      .omit({ readonly: true, owner: true, deliverable: true })
      .extend({
        owner_sign_off: z.literal(true).optional(),
        assignee: principalId,
        idempotency_key: z.string().min(1).max(SUBMISSION_IDEMPOTENCY_KEY_MAX),
      }),
    params: {
      goal: '',
      workspace: '形如 ws/<id>',
      context: '知识条目 id、文件路径或网址',
      parent: '父任务编号',
      idempotency_key: '重发用同一个',
      skills: '',
      assignee: '指给哪个 bot',
    },
  },
} as const satisfies Record<string, OpenRoleTool>
