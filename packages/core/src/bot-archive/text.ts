import { isAbsolute } from 'node:path'
import { listSource } from './lists.ts'
import type {
  BotDetail,
  BotDiffLine,
  BotListChange,
  BotListItem,
  BotListItemChange,
  BotOverview,
  BotRestoreBlock,
  BotRestoreList,
  BotSkip,
  BotSkipReason,
  BotSyncFailure,
} from './types.ts'

/**
 * bot 存档给人看的说明（add-bot-archive D3、D4）：命令行与网页共用，只在这里写一份。
 * 每句说清发生了什么、要他做什么；不带文件内容。
 */

const FAILURE_TEXT: Record<BotSyncFailure, string> = {
  root_unavailable:
    '打不开这个 bot 的文件夹，已有的存档没有动。请看看文件夹是不是被移走、改名，或者所在的磁盘没接上；放回原处后会自动再存。',
  unreadable:
    '文件夹里有一部分读不了，为防把读不到的当成删掉的，这次没有存，已有的存档没有动。请看看里面的文件和子文件夹是不是都允许读取；改好后会自动再存。',
  emptied:
    '文件夹里已经没有能存的文件了，而上一版还有。为防误删，已有的存档没有动。如果是你有意清空的，请选“确认是我清空的”；不是的话，请先把文件找回来。',
  unstable: '检查时文件一直在变，这次没有存，已有的存档没有动。不用处理，下一轮会自动再试。',
  archive_too_large:
    '能存的文件超过了上限（最多 3000 个、合计 32 MiB），这次没有存，已有的存档没有动。请在终端用 raindown bot edit <标识> --exclude <目录>/ 把不需要存的目录加到不存的名单里；这会替换整份名单，原来写过的要一起写上。',
  secret_scan_unavailable:
    '检查密钥的工具（gitleaks）用不了，为防把密钥存进去，这次没有存，已有的存档没有动。请先装好 gitleaks，装好后会自动再存。',
  archive_modified:
    '知识库里放这份存档的文件夹（bots/ 下面）有不是 Raindown 写的改动，为防盖掉它，这次没有存，已有的存档没有动。请把要留的挪到别处、不要的撤销，之后会自动再存。',
  write_failed:
    '存的时候出错了，已有的存档没有动。请看看磁盘是不是满了，然后再存一次；还不行就运行 raindown doctor 检查。',
  restore_failed:
    '存的时候出错了，也没能把知识库里放这份存档的文件夹（bots/ 下面）改回存之前的样子。以前存的各版都还在。请先把这个文件夹，和 Raindown 数据文件夹的 state 里名字以 bot-archive- 开头的文件夹，都另外复制一份；再逐个文件看，你自己改的留好，只处理这一次没存完的。具体步骤见说明文档“bot 存档”里的“没存完时怎么收拾”。',
}

/** 这一轮为什么存档没成功、要做什么。 */
export const botFailureText = (reason: BotSyncFailure): string => FAILURE_TEXT[reason]

const SKIP_TEXT: Record<BotSkipReason, string> = {
  excluded: '你设置了不存',
  hidden: '隐藏文件（名字以点开头），不存',
  link: '是链接，或里面另有一个独立的代码文件夹，不存',
  not_text: '不是能存的文字文件，不存（只存 .md 文件和技能文件夹里的文字文件）',
  too_large: '单个文件超过 256 KiB，太大，没有存；想存的话请拆成几个小文件',
  secret: '像是含有密钥，新内容没有存；请把密钥从文件里拿掉，下一轮会自动存上',
  bad_name: '文件名里有不能用的字符，或和别的文件重名（包括只有大小写不同），没有存；请改个名字',
}

/** 这一项为什么没存；需要处理的写明怎么做。 */
export const botSkipText = (reason: BotSkipReason): string => SKIP_TEXT[reason]

/** 为什么有的文件只能补行；命令行和网页共用。 */
export const BOT_APPEND_ONLY_WHY =
  '平台会把直接删掉的行补回去，所以这些文件不能整份换成旧版，只能补上缺的行'

const RESTORE_BLOCK_TEXT: Record<BotRestoreBlock, string> = {
  excluded: '你设置了不存它，Raindown 不给它留底，所以也不换它',
  hidden: '它在隐藏的文件夹里，现在的内容没有留底',
  link: '这个位置现在是快捷方式（链接），或里面另有一个独立的代码仓库，不能直接换',
  not_text: '现在的文件或那一版不是文字，不能换',
  too_large: '现在的文件或那一版超过 256 KiB，太大了',
  secret:
    '里面像是有密钥。如果是现在的文件里有，先把密钥拿掉就能选了；如果是那一版里有，就不能恢复到那一版',
  bad_name: '文件名里有不能用的字符，或和别的文件重名（包括只有大小写不同），请先改名',
  path_conflict:
    '这个位置被别的东西占着：同名的文件夹、快捷方式（链接），或只有大小写不同的文件。请先到 bot 的文件夹里把它挪开',
}
/** 这个文件为什么不能恢复、要做什么（add-bot-restore D2）；命令行和网页共用。 */
export const botRestoreBlockText = (reason: BotRestoreBlock): string => RESTORE_BLOCK_TEXT[reason]

/** 恢复回来的脚本为什么可能运行不了；命令行和网页共用。 */
export const BOT_NOT_EXECUTABLE_WHY =
  '存档没有记下文件允不允许直接运行。这些要是程序，可能需要在电脑上重新允许它们运行'

/** 恢复好了、也存好了，原件却还留着：换的时候 bot 又写了内容；命令行和网页共用。 */
export const BOT_ORIGINALS_KEPT_WHY =
  '换的时候 bot 又写了内容，所以换之前的原件没有删。请看看里面有没有要留的，看完再删掉这个文件夹'

/** 恢复了、却没存成新的一版时，原件怎么处理：只看有没有新的一版，会漏掉 bot 后来写进旧文件的；命令行和网页共用。 */
export const BOT_ORIGINALS_UNSAVED_HOW =
  'bot 可能还往里面写过内容，请先看看，有要留的另外存好。等这个 bot 存档成功、恢复的文件也都存好了，再删掉这个文件夹'

/** 文件夹里有以前恢复留下的临时文件夹：分不出是没做完还是做完了留着的，两种都照这个处理；命令行和网页共用。 */
export const BOT_LEFTOVER_TITLE = '上次恢复留下了文件，请核对'
export const BOT_LEFTOVER_HOW =
  '里面可能有没换回去的原件，也可能有 bot 后来写的内容。请看看有没有要留的，处理好再删掉这个文件夹。Raindown 不会自动换回去'

/** 原件文件夹只剩名字时怎么找（bot 的文件夹途中被挪动过）；是完整路径时为空。命令行和网页共用。 */
export const botOriginalsHint = (originals: string): string =>
  isAbsolute(originals) ? '' : '（bot 的文件夹刚才被挪动过，请在电脑上按这个文件夹名去找）'

/** 没能全部换回去时，留下的文件夹里有什么；新放的文件本来没有原件。命令行和网页共用。 */
export const BOT_LEFT_FOLDER_WHY =
  '里面 originals 是换下来的原件，undo 是撤下来的新内容；原来没有的文件没有原件'

/** 名字像是有密钥的合成一条，路径是空的；命令行和网页共用。 */
export const BOT_SECRET_NAME_TITLE = '有文件的名字像是有密钥'
export const BOT_SECRET_NAME_WHY = '名字不在这里写出来，也不能恢复'

/** 要本人处理才存得上的原因；其余是按规则本来就不存的，不算"有文件没存"。 */
const NEEDS_ATTENTION: readonly BotSkipReason[] = ['secret', 'too_large', 'bad_name']
export const botSkipNeedsAttention = (skip: Pick<BotSkip, 'reason'>): boolean =>
  NEEDS_ATTENTION.includes(skip.reason)

/** 存档的状态（D6）：只看进度不存档、还没存过、存档没成功、有文件没存、已存好。 */
export type BotState = 'none' | 'never' | 'failed' | 'partial' | 'saved'
export function botState(o: Pick<BotOverview, 'bot' | 'status' | 'skipped'>): BotState {
  if (o.bot.root === undefined) return 'none'
  if (o.status.failure !== null) return 'failed'
  if (o.status.last_success_at === null) return 'never'
  return o.skipped.some(botSkipNeedsAttention) ? 'partial' : 'saved'
}

/** 距现在多久：刚刚、几分钟前、几小时前、几天前。 */
export function botAgoText(at: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

/** 状态的一句话；存档没成功时带原因和上次成功的时间。 */
export function botStatusText(
  o: Pick<BotOverview, 'bot' | 'status' | 'skipped'>,
  now: number,
): string {
  if (o.bot.root === undefined) return '只看平台进度，不存档'
  const { failure, last_success_at: success } = o.status
  if (failure !== null) {
    const last = success === null ? '还没有成功存过。' : `上次成功：${botAgoText(success, now)}。`
    return `存档没成功。${botFailureText(failure)}${last}`
  }
  if (success === null) return '还没存过'
  const left = o.skipped.filter(botSkipNeedsAttention).reduce((n, s) => n + s.count, 0)
  const what = left > 0 ? `有 ${left} 个文件没存，其余已存好` : '已存好'
  return `${what}（${botAgoText(success, now)}检查过）`
}

const pad = (n: number) => String(n).padStart(2, '0')
/** 本机时间 `2026-12-23 20:15`。 */
export function botMinuteText(at: string): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ---------- 平台上的清单（add-bot-restore D7） ----------

/** 登记的一份清单现在怎样：存着什么，和读得怎样的一句话。 */
export interface BotListView {
  title: string
  state: 'waiting' | 'read' | 'failed'
  /** 没读到时，第一句写从什么时候起。 */
  text: string
  /** 还没存下过为 null。 */
  items: BotListItem[] | null
}
export function botListViews(o: BotDetail, now: number): BotListView[] {
  return o.bot.lists.map((list) => {
    const source = listSource(list)
    // 登记改过的，旧读法读到的不算这一份的。
    const items = o.lists.find((l) => l.source === source)?.items ?? null
    const status = o.status.lists.find((l) => l.source === source)
    const read = status?.last_success_at ?? null
    const view = { title: list.title, items }
    if (status?.failed_since) {
      const at = read === null ? '以前' : ` ${botMinuteText(read)} `
      const kept =
        items === null
          ? '还没有存下过内容。'
          : items.length === 0
            ? `${at.trimStart()}读到时是空的，平台上现在可能已经变了。`
            : `下面 ${items.length} 项是${at}读到的，平台上现在可能已经变了。`
      const text = `从 ${botMinuteText(status.failed_since)} 起一直没读到。${status.reason ?? ''}${kept}`
      return { ...view, state: 'failed', text }
    }
    if (items === null) return { ...view, state: 'waiting', text: '还没读过，下次存档时会读。' }
    const when = read === null ? '读到的时间没有记录' : `${botAgoText(read, now)}读到`
    return {
      ...view,
      state: 'read',
      text: `${items.length > 0 ? `${items.length} 项` : '现在是空的'}，${when}`,
    }
  })
}

/** 一版里一份清单变了什么，一句话；`names` 按改了、多了、少了的先后排。 */
export function botListChangeText(c: BotListChange): string {
  let from = 0
  const part = (verb: string, count: number) => {
    const names = c.names.slice(from, from + count)
    from += count
    if (count === 0) return []
    const more = names.length < count ? ' 等' : ''
    return [`${verb} ${count} 项${names.length > 0 ? `（${names.join('、')}${more}）` : ''}`]
  }
  const parts = [part('改了', c.changed), part('多了', c.added), part('少了', c.deleted)].flat()
  const title = `“${c.title}”`
  const all = (count: number) => part('共', count)[0] ?? '是空的'
  if (c.change === 'added') {
    from = 0
    return `从这一版起存了${title}，${all(c.added)}`
  }
  if (c.change === 'deleted') {
    from = 0
    return `从这一版起没有${title}了，原来${all(c.deleted)}`
  }
  if (!c.source_changed) return `${title}${parts.join('、')}`
  return parts.length === 0
    ? `改过${title}的读取设置，内容没变`
    : `改过${title}的读取设置，读到的内容也不同：${parts.join('、')}。不一定是平台上变了`
}

/** 清单里的一个值；真假写成是、否。 */
export const botListValueText = (value: BotListItem[string]): string =>
  typeof value === 'boolean' ? (value ? '是' : '否') : String(value)

/** 一项的前后写成差异的行：第一个字段是名字，没变也写上；其余只写变了的。 */
export function botListItemLines({ before, after }: BotListItemChange): BotDiffLine[] {
  const fields = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
  return fields.flatMap((name, i): BotDiffLine[] => {
    const line = (kind: BotDiffLine['kind'], item: BotListItem | null): BotDiffLine[] =>
      item !== null && Object.hasOwn(item, name)
        ? [{ kind, text: `${name}：${botListValueText(item[name] as string)}` }]
        : []
    if (before !== null && after !== null && before[name] === after[name])
      return i === 0 ? line('same', after) : []
    return [...line('deleted', before), ...line('added', after)]
  })
}

/** 恢复时那一版的清单是和哪一份比的。 */
export const botListGoneText = (l: BotRestoreList): string =>
  l.latest === null
    ? '最近存下的一版里没有这份清单'
    : l.latest.read_at === null
      ? '拿来比的是最近存下的内容，什么时候读到的没有记录，平台上现在可能又变了'
      : `拿来比的是 ${botMinuteText(l.latest.read_at)} 读到的内容，平台上现在可能又变了`

export const BOT_RESTORE_LISTS_WHY = '恢复只换文件，平台上的日程、工具这些不会跟着变'
