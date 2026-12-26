import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { AUTO_APPLY_TRIAL_SAMPLES } from '../ledger/knowledge-events.ts'
import type {
  AutoApplyStatus,
  autoApplySetData,
  autoApplyShowData,
} from '../ledger/observation-protocol.ts'
import { autoRecentText, autoTrialText } from '../write/auto-apply.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 自动生效的开关（add-knowledge-evolution D5）：只给使用者本人。样本、够不够开启、该不该停用全由中枢从账本现算。
 */

type ShowData = z.infer<typeof autoApplyShowData>
type SetData = z.infer<typeof autoApplySetData>

const none = z.strictObject({})

export function describeAutoApply(s: AutoApplyStatus): string {
  if (s.state === 'on') return `自动生效已开启。${autoRecentText(s.recent)}。`
  const off = s.last_off
    ? `上次停用：${s.last_off.by === 'hub' ? 'Raindown 自动停的' : '你关的'}${s.last_off.reason ? `，${s.last_off.reason}` : ''}。`
    : ''
  return [
    `自动生效还没开启，知识修改都等你批。${s.missing > 0 ? `攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条看准不准：` : ''}${autoTrialText(s)}。`,
    s.ready ? '开启：raindown kb auto on' : '',
    off,
  ]
    .filter(Boolean)
    .join('\n')
}

const set = async (state: 'on' | 'off', ctx: OpContext) => {
  const denied = requireUser(ctx)
  if (!denied.ok) return denied
  return new HubClient(ctx).request('auto-apply-set', { state })
}

export const kbAutoStatusOp = defineOperation({
  name: 'kb_auto_status',
  cli: 'kb auto status',
  summary: '查看知识修改的自动生效开没开、判了几条、错了几条（只限使用者本人）',
  input: none,
  access: 'read',
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient(ctx).request('auto-apply-show', {})
  },
  human: (d: ShowData) => describeAutoApply(d.auto_apply),
})

export const kbAutoOnOp = defineOperation({
  name: 'kb_auto_on',
  cli: 'kb auto on',
  summary: `开启自动生效（只限使用者本人）：先由你批，攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条、错的不超过 1 条才能开；开启后，范围内的知识补充不用你批`,
  input: none,
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => set('on', ctx),
  human: (d: SetData) => (d.changed ? '' : '本来就开着。\n') + describeAutoApply(d.auto_apply),
})

export const kbAutoOffOp = defineOperation({
  name: 'kb_auto_off',
  cli: 'kb auto off',
  summary: '关闭自动生效（只限使用者本人）：之后的知识修改都等你批，再开启要重新攒够',
  input: none,
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => set('off', ctx),
  human: (d: SetData) =>
    (d.changed ? '已关闭。\n' : '本来就没有开。\n') + describeAutoApply(d.auto_apply),
})
