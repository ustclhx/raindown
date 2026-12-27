import { hideSecrets, type RegisteredSecrets, sanitizeExternal } from '@raindown/core'
import type { ChatCard, ChatTurnView, ChatView } from '../chat/types.ts'
import { redactDeep } from '../secrets/redactor.ts'

declare const shown: unique symbol
/** 处理过、能放到页面上的。只有 `showChat` 给得出，几页的取数只收它：没处理的放不进去。 */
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

/**
 * 对话的内容放到页面上之前都过这里（add-conversation D15）：带外部内容的先清洗、再遮蔽，别的只遮蔽。
 * 折叠在画的时候做，凭这里标出的几个 `external`；`hub/test/chat-external-guard.test.tsx` 逐页查。
 */
export function showChat(
  view: ChatView,
  o: { external: (task_id: string) => boolean; secrets: RegisteredSecrets },
): ShownChat {
  const hide = (text: string) => hideSecrets(text, o.secrets)
  const show = <T>(external: boolean, value: T): T =>
    redactDeep(value, external ? (text) => hide(sanitizeExternal(text)) : hide)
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
