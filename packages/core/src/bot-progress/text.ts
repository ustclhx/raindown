import type { ProgressFailure, ProgressFailureReason, ProgressField } from './types.ts'

/**
 * 没读成的说明（add-platform-progress D3）：命令行、网页与登记时的试读共用，只在这里写一份。
 * 说清哪里对不上、要做什么；不带命令的输出。
 */

const COMMAND_TEXT: Record<ProgressFailure['command'], string> = {
  open: '读没关的事项（open）时',
  open_next: '读下一页没关的事项（open_next）时',
  recent: '读最近变化的事项（recent）时',
}

const FIELD_TEXT: Record<ProgressField, string> = {
  id: '编号（id）',
  title: '标题（title）',
  status: '状态（status）',
  updated_at: '更新时间（updated_at）',
  waiting_for: '在等什么（waiting_for）',
  question: '问题（question）',
  note: '说明（note）',
  place: '在哪处理（place）',
  number: '显示用的编号（number）',
  links: '链接（links）',
}

/** 哪个事项的哪个字段。 */
const where = (f: ProgressFailure): string =>
  `第 ${f.item} 个事项${f.field === undefined ? '' : `的${FIELD_TEXT[f.field]}`}`

const REASON_TEXT: Record<ProgressFailureReason, (f: ProgressFailure) => string> = {
  command_not_started: () => '，程序没能运行起来。请看看登记里写的程序还在不在、有没有执行权限',
  command_failed: () =>
    '，平台的程序报错退出了。请看看平台开着没有、登录过期没有，或者在终端里运行一次登记的命令',
  timeout: () => '，等太久没有结果。请看看平台是不是卡住了',
  output_too_large: () => '，输出太多（一轮最多 4 MiB）。请让登记的命令少输出一些',
  too_many_pages: () => '，超过 10 页还没读完。请让登记的命令一页多给一些',
  output_invalid: () => '，输出不是 JSON。请看看登记的命令是不是少写了输出 JSON 的选项',
  items_missing: () => '，在登记的位置（items）没有找到事项列表。请对照命令的输出改 items',
  cursor_invalid: () =>
    '，下一页的游标（next）不能用，或者又转回了读过的一页。请检查 next 和 open_next',
  field_missing: (f) => `，${where(f)}没有值，而它必须有。请对照命令的输出改 fields`,
  field_invalid: (f) =>
    `，${where(f)}写法对不上。${
      f.field === 'updated_at'
        ? '时间要是带时区的 ISO 8601 文字，或从 1970 年起的秒、毫秒'
        : f.field === 'id'
          ? '编号要是文字或整数，最多 200 个字；太大的整数请让命令按文字输出'
          : '要是文字或数字'
    }。请对照命令的输出改 fields`,
  status_unknown: (f) =>
    `，${where(f)}的状态是“${f.status}”，登记里没有写它对应哪一种。请在 status 里加上`,
  duplicate_conflict: (f) =>
    `，${where(f)}和前面的事项编号相同、内容却不同。偶尔一次可能是读的时候正好变了；一直这样请检查 id 是不是写对了`,
  stopped: () => '停下了，没有读完',
}

/** 这一轮为什么没读成、要做什么。 */
export const progressFailureText = (f: ProgressFailure): string =>
  `${COMMAND_TEXT[f.command]}${REASON_TEXT[f.reason](f)}。`

/** 没读成时该改登记里的哪一项。 */
export function progressFailurePath(f: ProgressFailure): string {
  switch (f.reason) {
    case 'items_missing':
      return 'progress.items'
    case 'cursor_invalid':
      return 'progress.next'
    case 'status_unknown':
      return 'progress.status'
    case 'duplicate_conflict':
      return 'progress.fields.id'
    case 'field_missing':
    case 'field_invalid':
      return `progress.fields.${f.field}`
    default:
      return `progress.${f.command}`
  }
}

const RECORDS_TEXT: Record<ProgressFailureReason, string> = {
  command_not_started: '程序没能运行起来。请看看登记里写的程序还在不在、有没有执行权限',
  command_failed:
    '平台的程序报错退出了。请看看这个事项还在不在、平台开着没有、登录过期没有，或者在终端里运行一次登记的命令',
  timeout: '等太久没有结果。请看看平台是不是卡住了',
  output_too_large: '输出太多（一轮最多 4 MiB）。请让登记的命令少输出一些',
  too_many_pages: '记录太多，这一轮运行了 20 条命令还没读完',
  output_invalid: '输出不是 JSON。请看看登记的命令是不是少写了输出 JSON 的选项',
  items_missing: '在登记的位置（answers.records）没有找到记录列表。请对照命令的输出改它',
  cursor_invalid:
    '接着读的时候又给出了读过的记录。请检查 answers.read_after 是不是从某条记录之后开始、旧的在前',
  field_missing: '有一条记录缺了必须有的值。请对照命令的输出改 answers.fields',
  field_invalid:
    '有一条记录的写法对不上，或者事项、记录的编号不能用（例如像密钥）。请对照命令的输出改 answers.fields',
  status_unknown: '有一条记录的写法对不上。请对照命令的输出改 answers.fields',
  duplicate_conflict: '同一页里有两条记录编号相同。请检查 answers.fields.id 是不是写对了',
  stopped: '停下了，没有读完',
}

/** 一个事项的记录（`answers`）为什么没读成、要做什么。 */
export const recordsFailureText = (reason: ProgressFailureReason): string =>
  `读这个事项的记录时，${RECORDS_TEXT[reason]}。`
