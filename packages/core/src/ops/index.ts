import { VERDICT_LABEL } from '../outcomes/words.ts'
import { kbAutoOffOp, kbAutoOnOp, kbAutoStatusOp } from './auto-apply.ts'
import {
  botAddOp,
  botCheckAnswersOp,
  botDiffOp,
  botEditOp,
  botExportOp,
  botHistoryOp,
  botListOp,
  botRemoveOp,
  botRestoreOp,
  botShowOp,
  botSyncOp,
  botTryListsOp,
} from './bots.ts'
import { dataPutOp, dataQueryOp } from './data.ts'
import {
  taskAcceptOp,
  taskClaimOp,
  taskCreateDeliveryOp,
  taskHandoffOp,
  taskReturnOp,
} from './delivery.ts'
import { eventGetOp } from './events.ts'
import { inboxActOp, inboxListOp } from './inbox.ts'
import { captureOp, kbJournalOp } from './journal.ts'
import {
  kbProposeOp,
  kbRemoveOp,
  kbResearchAddOp,
  kbResearchOp,
  kbResearchRemoveOp,
  kbWriteOp,
} from './knowledge.ts'
import type { Operation } from './operation.ts'
import { outcomeListOp, outcomeShowOp } from './outcomes.ts'
import { sourceProbeOp, taskEvidenceRecheckOp } from './probe.ts'
import { raindownReportOp } from './report.ts'
import { reportShowOp } from './reports.ts'
import {
  roleAddOp,
  roleConfigOp,
  roleCredentialIssueOp,
  roleCredentialRevokeOp,
  roleEditOp,
  roleListOp,
  roleRemoveOp,
  roleShowOp,
  roleTrialShowOp,
  roleTrialStartOp,
  roleWakeTestOp,
} from './roles.ts'
import { kbGetOp, kbQueryOp, kbSearchOp } from './search.ts'
import {
  sourceAddOp,
  sourceEditOp,
  sourceKeyIssueOp,
  sourceKeyRevokeOp,
  sourceListOp,
  sourceRemoveOp,
  sourceShowOp,
} from './sources.ts'
import {
  kbRevertOp,
  suggestionApproveOp,
  suggestionListOp,
  suggestionRejectOp,
  suggestionShowOp,
  taskProposeOp,
} from './suggestions.ts'
import {
  taskCancelOp,
  taskCreateOp,
  taskListOp,
  taskReplyOp,
  taskRetryOp,
  taskShowOp,
  taskUnsubscribeOp,
} from './tasks.ts'
import { resourceTransferOp, wsBriefOp, wsCreateOp, wsListOp, wsResourcesOp } from './workspace.ts'

export * from './auto-apply.ts'
export * from './binding.ts'
export * from './bots.ts'
export * from './data.ts'
export * from './delivery.ts'
export * from './events.ts'
export * from './inbox.ts'
export * from './journal.ts'
export * from './knowledge.ts'
export * from './operation.ts'
export * from './outcomes.ts'
export * from './probe.ts'
export * from './report.ts'
export * from './reports.ts'
export * from './roles.ts'
export * from './search.ts'
export * from './sources.ts'
export * from './suggestions.ts'
export * from './tasks.ts'
export * from './workspace.ts'

/**
 * 全部知识访问操作。CLI 与 MCP 都遍历这个列表生成命令与工具；
 * 新增操作时在 `ops/` 下新建文件并在此追加。
 */
export const operations = [
  raindownReportOp,
  inboxListOp,
  inboxActOp,
  taskCreateOp,
  taskCreateDeliveryOp,
  taskClaimOp,
  taskAcceptOp,
  taskReturnOp,
  taskHandoffOp,
  taskListOp,
  taskShowOp,
  eventGetOp,
  taskCancelOp,
  taskRetryOp,
  taskReplyOp,
  taskUnsubscribeOp,
  kbJournalOp,
  captureOp,
  kbSearchOp,
  kbGetOp,
  kbQueryOp,
  kbWriteOp,
  kbRemoveOp,
  kbResearchAddOp,
  kbResearchRemoveOp,
  wsListOp,
  wsCreateOp,
  wsResourcesOp,
  resourceTransferOp,
  wsBriefOp,
  roleListOp,
  roleShowOp,
  roleAddOp,
  roleEditOp,
  roleRemoveOp,
  roleCredentialIssueOp,
  roleCredentialRevokeOp,
  roleConfigOp,
  roleTrialStartOp,
  roleTrialShowOp,
  roleWakeTestOp,
  botListOp,
  botShowOp,
  botAddOp,
  botEditOp,
  botTryListsOp,
  botRemoveOp,
  botSyncOp,
  botHistoryOp,
  botDiffOp,
  botExportOp,
  botRestoreOp,
  botCheckAnswersOp,
  sourceListOp,
  sourceShowOp,
  sourceAddOp,
  sourceEditOp,
  sourceRemoveOp,
  sourceKeyIssueOp,
  sourceKeyRevokeOp,
  dataPutOp,
  dataQueryOp,
  sourceProbeOp,
  taskEvidenceRecheckOp,
  taskProposeOp,
  kbProposeOp,
  kbResearchOp,
  suggestionListOp,
  suggestionShowOp,
  suggestionApproveOp,
  suggestionRejectOp,
  kbRevertOp,
  kbAutoStatusOp,
  kbAutoOnOp,
  kbAutoOffOp,
  reportShowOp,
  outcomeListOp,
  outcomeShowOp,
] as Operation<never, unknown>[]

/**
 * 命令组的说明（`raindown <组> --help` 显示在命令列表前）。写给不懂技术的人。
 */
export const COMMAND_GROUP_HELP: Readonly<Record<string, string>> = {
  task: [
    '任务有两种：',
    '- 交付任务：你写清要做成什么，有人领取、做完交一份结果单，检查都通过就自动完成。',
    '  用 task new 建，task claim 领，report --file 交结果单，task show 看结果单，',
    '  想亲自看过才算完成的，建任务时加 --sign-off；交付约定里有人工确认的、检查没通过的，也等你签收。',
    '  task accept 签收、task return 退回（都要写上结果单的提交编号）；自动完成的不对也用 task return 退回。',
    '  交结果单要填什么、怎么验收，写在数据目录的 config/deliverables/ 下（默认是 general.yaml）。',
    '  你可以建任务、领取和交结果单。角色可以领取和交结果单，只有开通建任务能力的角色才能建任务。',
    '  签收、退回和换手只能你本人做。换手请先用 task show 查看最近一次领取编号，再用 task handoff。',
    '  建任务时用 --assignee 指给某个角色后，其他角色不能领，你本人仍能领。',
    '  只有你本人能用 task list --trial 单列试单；你本人不加它时不列试单。',
    '  角色能在普通列表中看到指给自己、仍在进行且项目仍获授权的试单主任务。',
    '- 托管任务：交给某个执行配置由机器自动执行，用 task create --file 建。',
    '详细说明见 docs/delivery-tasks.md。',
  ].join('\n'),
  role: [
    '角色是能领任务的身份：每个角色一个文件 config/principals/<标识>.yaml，改了下一次调用就生效。',
    '- 类别 human：人带着的 agent，它交的结果单记为"代你交"；automated：自动化。',
    '- 角色只能进自己名单里的项目；删除角色会先撤销它的全部凭据，但不会自动放回它手里的任务。',
    '- 用 role credential issue 签发凭据（写进数据目录里的凭据文件），再用 role config 生成',
    '  claude、codex 或 agy 的接入配置；加 --network 生成经网络入口连接的配置，另有给其他 bot',
    '  的通用说明（--tool generic）。配置只输出文字，要你自己粘贴到工具里。',
    '- 接好一个工具后用 role trial start 跑一次试单，确认它能领、能看、看不到不该看的、能交；',
    '  用 role trial show 看结果。删除角色时它没做完的试单一起结束。',
    '- 想让中枢在有活时通知它：用 role edit 登记叫醒方式（网址本身就能叫醒它时，先存进密钥库，',
    '  只写 --wake-url=secret://<路径>；普通地址写 --wake-url=<地址> 加 --wake-auth=secret://<路径> 或 --wake-no-auth；',
    '  或 --wake-command=<程序> 加若干 --wake-arg=<参数>；--wake-self 改回自己来），',
    '  再用 role wake 试一次。能改角色文件的程序就能让中枢替你运行任意命令，只登记你信任的脚本。',
    '托管任务用的执行配置（config/roles/）是另一回事，不在这里管理。',
  ].join('\n'),
  bot: [
    '把 bot 文件夹里的文字（人设、记忆、技能）按版本存下来，改坏了能看到改了什么、能取回旧的一版。',
    '- 用 bot add 登记一个文件夹；中枢每 15 分钟核对一次，文字有变才存一版。只读，不改 bot 的文件。',
    '- 只存 Markdown 文件和技能里的文本文件；疑似含密钥的不存。用 bot show 看没存哪些、为什么。',
    '- 用 bot history 看存过的版本，bot diff 看某一版改了什么，bot export 把某一版取到空文件夹。',
    '- 存档只有你本人能看，角色和 agent 都读不到。',
  ].join('\n'),
  suggestion: [
    '建议是角色提给你的一件事（例如改一处配置），你批准后才会建任务；也可以是一份知识修改',
    '（改一条规范、内部知识或技能里的一个文件），你批准后写进知识库；开启自动生效后，',
    '一部分新笔记和文末补充不用你批，看开没开用 kb auto status。',
    '- 用 suggestion list 看有哪些在等你，suggestion show 看全文、批准后要建的任务或知识修改的完整差异。',
    '  知识修改只能批准或驳回，不能在审的时候改正文。',
    '- 批准时带上 suggestion show 给的指纹：suggestion approve <编号> --fingerprint <指纹>。',
    '  想换执行人、交付约定或改成只读，先用 show 加 --assignee、--deliverable、--readonly 再看一遍，',
    '  用那一遍给的指纹批准。建议被角色取代或内容变了，批准会被拒，重新看一遍即可。',
    '- 不做就用 suggestion reject 驳回；按规则可以自动生效的知识修改，驳回时要用 --verdict 选原因。',
    '  已经写进知识库的发现不对，用 kb revert 退回。',
    '  只有你本人能批准、驳回和退回。',
  ].join('\n'),
  outcome: [
    `决策写上成效目标、生效后，中枢按实际数据判定成效。结论有三种，分别是${VERDICT_LABEL.met}、${VERDICT_LABEL.missed}和${VERDICT_LABEL.insufficient}。`,
    '- 用 outcome list 看每份成效现在怎样：观察中的看进度，判过的看结论；--state pending 或 judged 只看一种，',
    '  --workspace ws/<项目> 只看一个项目。',
    '- 用 outcome show <编号> 看一份的结论和观察期每天的统计。只有你本人能看。',
  ].join('\n'),
}
