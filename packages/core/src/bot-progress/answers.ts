import { createHash } from 'node:crypto'
import type { BotRegistration } from '../bot-archive/types.ts'
import { canonicalJson } from '../deliverables/version.ts'
import type { AnswersState } from './types.ts'

/** 平台签收开没开（add-platform-signoff D2、D7）：只看登记，不读平台。 */

/** 这份登记的摘要：标识、平台、角色和 `answers`，不含确认标记自己。任何一项改了，确认就不算数。 */
export function answersDigest(bot: BotRegistration): string {
  const { confirmed: _, ...answers } = bot.progress?.answers ?? {}
  return createHash('sha256')
    .update(
      canonicalJson({
        id: bot.id,
        platform: bot.progress?.platform,
        roles: [...bot.roles].sort(),
        answers,
      }),
    )
    .digest('hex')
}

/** 和它对应同一个角色、也登记了 `answers` 的另一个 bot；没有为 null。 */
export function answersRoleClash(
  bot: BotRegistration,
  all: readonly BotRegistration[],
): { bot: string; role: string } | null {
  if (bot.progress?.answers === undefined) return null
  for (const other of all) {
    if (other.id === bot.id || other.progress?.answers === undefined) continue
    const role = bot.roles.find((r) => other.roles.includes(r))
    if (role !== undefined) return { bot: other.id, role }
  }
  return null
}

/** 手工把两份登记改成对应同一个角色时，两个都当没启用。 */
export function answersState(bot: BotRegistration, all: readonly BotRegistration[]): AnswersState {
  const answers = bot.progress?.answers
  if (answers === undefined || answersRoleClash(bot, all) !== null) return 'off'
  return answers.confirmed?.digest === answersDigest(bot) ? 'on' : 'unconfirmed'
}
