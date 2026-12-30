import type { EventOf, FlowMissedReason } from '@raindown/core'

/** 没开成的写给使用者看：为什么、要他做什么（add-playbook-flows F5）。 */

type Missed = EventOf<'flow.missed'>

const WHY: Record<FlowMissedReason, string> = {
  still_running: '上一次还没走完',
  not_on_time: '那个时刻没赶上',
  kb_unavailable: '那时读不到知识库',
  page_or_post: '页面或岗位有问题',
  limit: '到了上限',
}
const TO_DO: Record<FlowMissedReason, string> = {
  still_running: '先到项目页把上一次处理完，或者停掉它',
  not_on_time: '还需要这一次的话，到项目页现在开一次',
  kb_unavailable: '运行 raindown doctor 看知识库哪里不对；修好以后，还需要的话到项目页现在开一次',
  page_or_post: '照上面写的改好；还需要这一次的话，到项目页现在开一次',
  limit: '还需要这一次的话，等有空位再到项目页现在开一次',
}

/** 写了具体哪里有问题的用那一句。 */
export const missedWhy = ({ reason, detail }: Missed['payload']): string => detail ?? WHY[reason]

/** 收件箱里的一条：每个项目的每一页最多一条开着的，写最近一次。 */
export interface FlowMissedItem {
  item_id: string
  source_seq: number
  workspace: string
  /** 哪个项目的哪一页；同一页的几次是同一条。 */
  source_ref: string
  title: string
  body: string
}
export const MISSED_REF = 'every:'
export const missedRef = (workspace: string, page: string) => `${MISSED_REF}${workspace}:${page}`

/** `title` 是那一页的标题，读不到时写文件名。 */
export function missedItem(
  { seq, workspace, payload }: Missed,
  title: string = payload.page,
): FlowMissedItem {
  const { page, planned, reason } = payload
  const ref = workspace as string
  return {
    item_id: `flow.missed.${seq}`,
    source_seq: seq,
    workspace: ref,
    source_ref: missedRef(ref, page),
    title: `[${ref}] 该自己开始的没开成：${title}`,
    body: [
      '来源：工作流',
      `${planned.replace('T', ' ')} 那次没开成：${missedWhy(payload).replace(/。$/, '')}。不会自动补开。`,
      `${TO_DO[reason]}。`,
      `去处理：/ui/projects/${ref.slice('ws/'.length)}`,
    ].join('\n'),
  }
}
