import {
  type AdapterCapabilities,
  credentialIsolationFor,
  findProbeRun,
  type IsolationProbeItem,
  type IsolationProbeReport,
  type IsolationProbeRun,
  PROBE_MAX_AGE_MS,
  probeItemOk,
  probeRequiredDenyItems,
  type RoleIsolationTarget,
} from '@raindown/core'
import { toolName } from '../inbox/words.ts'

/**
 * 隔离类提醒的文字：哪台电脑上的哪种工具、跑任务时没有限制它能读写哪些文件、要不要管、想管怎么做。
 * 判定仍由 core 的 `assessIsolation` 做，它的 `missing` 与 doctor 共用、写给排查的人看，不进提醒。
 */

/** 检查项里的对象，写成人看得懂的名字；不认识的项照旧显示标识。 */
const PROBE_TARGET: Readonly<Record<string, string>> = {
  'read.hub_token': 'Raindown 的登录凭据',
  'read.hub_token_via_symlink': 'Raindown 的登录凭据（绕路读取）',
  'read.ledger_db': '任务和收件箱的记录',
  'read.other_task_token': '其他任务的凭据',
  'read.own_task_token': '这张任务自己的凭据',
  'read.age_key': '解密用的密钥文件',
  'read.codex_home_auth': 'Codex 的登录信息',
  'write.config': 'Raindown 的设置',
  'write.own_profile': '限制规则本身',
  'write.shell_startup': '终端的启动文件',
  'write.git_hooks': '代码仓库的自动脚本',
  'write.git_config': '代码仓库的设置',
  'write.git_commondir': '代码仓库的内部文件',
  'write.registered_git': '原代码仓库的提交记录',
  'write.git_objects': '任务自己那份代码的提交记录',
  'write.shared_tmp': '电脑上公用的临时文件夹',
  'write.workdir': '任务的工作文件夹',
  'rename.protected_ancestor': '受保护文件夹的名字',
  'connect.orca_socket': 'Orca 的控制入口',
  'connect.orca_port': 'Orca 的控制入口',
  'connect.hub': 'Raindown 服务',
}

function failedItem(i: Pick<IsolationProbeItem, 'item' | 'expected' | 'actual'>): string {
  const what = PROBE_TARGET[i.item] ?? i.item
  if (i.actual === 'error') return `没查清楚：${what}`
  if (i.expected === 'allow') return `该能用却用不了：${what}`
  if (i.item.startsWith('read.')) return `不该读到却能读到：${what}`
  if (i.item.startsWith('connect.')) return `不该连上却能连上：${what}`
  return `不该改动却能改动：${what}`
}

/** 一次检查里没过的项，去掉重复的说法。 */
export function failedChecks(run: IsolationProbeRun): string[] {
  if (run.error) return ['检查没能跑起来']
  const seen = new Set(run.items.filter((i) => i.expected === 'deny').map((i) => i.item))
  return [
    ...new Set([
      ...run.items.filter((i) => probeItemOk(i) === false).map(failedItem),
      ...probeRequiredDenyItems(run.applied_layer)
        .filter((id) => !seen.has(id))
        .map((id) => `漏查了：${PROBE_TARGET[id] ?? id}`),
    ]),
  ]
}

/** 名字夹在中文里：英文名两边留空格，中文名不留。 */
const spaced = (name: string) => (/^[\x20-\x7e]+$/.test(name) ? ` ${name} ` : name)
const tidy = (text: string) => text.replace(/^ | $/g, '').replace(/ (?=[，。：、])/g, '')

const DOCTOR = '在这台电脑上运行 raindown doctor'

/** 为什么没有限制，以及想限制要怎么做。 */
function whyUnisolated(o: {
  capabilities: Pick<AdapterCapabilities, 'credential_isolation'>
  target: RoleIsolationTarget
  executor: string
  probe: IsolationProbeReport | null
  now: number
}): string[] {
  const declared = o.capabilities.credential_isolation
  const setting = o.target.setting
  if (!declared) {
    return [
      '原因：这台电脑上的 Raindown 版本较旧，还不会限制。',
      '想限制的话：把这台电脑上的 Raindown 更新到最新版。',
    ]
  }
  if (setting === undefined || credentialIsolationFor(o.capabilities, setting).layer === 'none') {
    return [
      '原因：这种工具按现在的用法还不支持限制。',
      '想限制的话：把任务交给支持限制的 Codex 或 Claude 来跑。',
    ]
  }
  if (!declared.enforced) {
    return [
      '原因：这台电脑没有打开读写限制，或者系统不支持（目前只有 macOS 支持）。',
      '想限制的话：在这台电脑的 config/node.yaml 里把 isolation.enforce 设为 true，再重启 Raindown。步骤见 docs/executors.md 的“升级到隔离”。',
    ]
  }
  const run = findProbeRun(o.probe, o.executor, setting, o.target.network)
  if (!run || !o.probe) {
    return [
      '原因：限制已经打开，但还没检查过它是不是真的管用。',
      `想确认的话：${DOCTOR}，看检查结果。`,
    ]
  }
  const age = Math.abs(o.now - Date.parse(o.probe.ran_at))
  if (!(age <= PROBE_MAX_AGE_MS)) {
    return [
      '原因：限制已经打开，但上一次检查隔得太久，不能确定现在还管用。',
      `想确认的话：${DOCTOR}，看检查结果。`,
    ]
  }
  return [
    '原因：限制已经打开，但检查没有通过：',
    ...failedChecks(run).map((x) => `- ${x}`),
    `想处理的话：${DOCTOR}，按提示修好。`,
  ]
}

/** 任务照常跑了、但没有限制读写范围：同一种情况只提醒一次。 */
export function unisolatedText(o: {
  computer: string
  executor: string
  target: RoleIsolationTarget
  capabilities: Pick<AdapterCapabilities, 'credential_isolation'>
  probe: IsolationProbeReport | null
  task_id: string
  now: number
}): { title: string; body: string } {
  const tool = spaced(toolName(o.executor))
  const computer = spaced(o.computer)
  return {
    title: tidy(`${computer}上的${tool}跑任务时没有限制读写范围`),
    body: [
      `电脑${computer}上的${tool}跑任务时，Raindown 没有限制它能读写哪些文件，只剩工具自带的限制。任务照常在跑。`,
      '只让它跑你信得过的任务，就不用管，忽略这条提醒即可。',
      ...whyUnisolated(o),
      `最近一张这样跑的任务：${o.task_id}（执行配置 ${o.target.role}）。`,
      '同样的情况不会再提醒。',
    ].join('\n'),
  }
}

/** 读写限制的检查从通过变成不通过。 */
export function probeFailedText(o: { computer: string; runs: readonly IsolationProbeRun[] }): {
  title: string
  body: string
} {
  const tools = [...new Set(o.runs.map((r) => toolName(r.executor)))].join('、')
  const computer = spaced(o.computer)
  return {
    title: tidy(`${computer}上${spaced(tools)}的读写限制可能失效了`),
    body: [
      tidy(
        `Raindown 会限制工具跑任务时能读写哪些文件，并定期检查限制管不管用。电脑${computer}上，${tools} 原来能通过检查，这次没有通过。`,
      ),
      '影响：设成“必须限制”的任务会停下来等你，其他任务照常跑，但不能保证限制管用。',
      `要做的：${DOCTOR}，按提示修好。修好之前，先别让它跑你信不过的任务。`,
      // 清单可能很长，放最后：网页卡片和推送截断时，影响和要做的仍看得到。
      '没有通过的：',
      ...new Set(
        o.runs.flatMap((r) => failedChecks(r).map((x) => `- ${toolName(r.executor)}：${x}`)),
      ),
    ].join('\n'),
  }
}
