import {
  hideSecrets,
  type RegisteredSecrets,
  sanitizeExternal,
  type TaskView,
} from '@raindown/core'
import type { ChatCard, ChatTurnView, ChatView } from '../chat/types.ts'
import { redactDeep } from '../secrets/redactor.ts'

declare const shown: unique symbol
/** 处理过、能放到页面上的。只有这个文件给得出，几页的取数只收它：没处理的放不进去。 */
export type Shown<T> = T & { readonly [shown]: true }

/** 一轮，另标明没回成的原因带不带外部内容。 */
export type ShownTurn = ChatTurnView & { reason_external: boolean }
export interface ShownCard extends ChatCard {
  /** 这张任务带外部内容：它写的都折起来。 */
  external: boolean
}
export interface ShownView extends Omit<ChatView, 'turns' | 'cards'> {
  turns: ShownTurn[]
  cards: ShownCard[]
}
export type ShownChat = Shown<ShownView>

const cleaner =
  (secrets: RegisteredSecrets) =>
  <T>(external: boolean, value: T): T => {
    const hide = (text: string) => hideSecrets(text, secrets)
    return redactDeep(value, external ? (text) => hide(sanitizeExternal(text)) : hide)
  }

/** 从对话里起、带外部内容的任务，标题处写的固定说法。 */
export const EXTERNAL_TASK = '带外部内容的任务'
/** 它原来的标题和要求，折起来放。 */
export type FoldedTask = Shown<{ title: string | null; goal: string }>
/**
 * 看板、清单、任务页上的标题：从对话里起、带外部内容的，标题可能照外面来的字写，只写 `EXTERNAL_TASK`，原来的
 * 折着。别的任务是 null，照原样写。
 */
export function foldTask(
  task: Pick<TaskView, 'basis' | 'contract'>,
  o: { external: boolean; secrets: RegisteredSecrets },
): FoldedTask | null {
  if (!o.external || task.basis?.kind !== 'chat') return null
  const { title, goal } = task.contract
  return cleaner(o.secrets)(true, { title: title ?? null, goal }) as FoldedTask
}

/**
 * 对话的内容放到页面上之前都过这里（add-conversation D15）：带外部内容的先清洗、再遮蔽，别的只遮蔽。
 * 折叠在画的时候做，凭这里标出的几个 `external`；`hub/test/chat-external-guard.test.ts` 逐页查。
 */
export function showChat(
  view: ChatView,
  o: { external: (task_id: string) => boolean; secrets: RegisteredSecrets },
): ShownChat {
  const show = cleaner(o.secrets)
  /** 它没做成时写的原因也是它说的一句话，带不带外部内容跟着那一句。 */
  const outside = (t: ChatTurnView) =>
    t.reply !== null && view.messages.some((m) => m.n === t.reply && m.external)
  return {
    ...show(false, view),
    messages: view.messages.map((m) => show(m.external, m)),
    turns: view.turns.map((t) => ({ ...show(outside(t), t), reason_external: outside(t) })),
    cards: view.cards.map((c) => {
      const external = o.external(c.task.id)
      return { ...show(external, c), external }
    }),
  } satisfies ShownView as ShownChat
}
