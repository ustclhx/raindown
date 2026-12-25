import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { botLists } from '../bot-archive/list-schema.ts'
import {
  BOT_APPEND_ONLY_WHY,
  BOT_LEFTOVER_HOW,
  BOT_LEFTOVER_TITLE,
  BOT_NOT_EXECUTABLE_WHY,
  BOT_ORIGINALS_KEPT_WHY,
  BOT_ORIGINALS_UNSAVED_HOW,
  BOT_RESTORE_LISTS_WHY,
  BOT_SECRET_NAME_TITLE,
  BOT_SECRET_NAME_WHY,
  botAgoText,
  botFailureText,
  botListChangeText,
  botListGoneText,
  botListItemLines,
  botListValueText,
  botListViews,
  botMinuteText,
  botOriginalsHint,
  botRestoreBlockText,
  botSkipNeedsAttention,
  botSkipText,
  botStatusText,
} from '../bot-archive/text.ts'
import {
  BOT_SYNC_FAILURES,
  type BotAdded,
  type BotDetail,
  type BotFileDiff,
  type BotList,
  type BotListItem,
  type BotRegistration,
  type BotRestoreChoice,
  type BotRestored,
  type BotRestoreFile,
  type BotRestoreList,
  type BotRestorePlan,
  type BotSkip,
  type BotSyncFailure,
  type BotSyncOutcome,
  type BotVersion,
  type BotVersionFile,
} from '../bot-archive/types.ts'
import { botProgressInput } from '../bot-progress/schema.ts'
import type { AnswersState, BotProgressConfig } from '../bot-progress/types.ts'
import { HubClient } from '../daemon/client.ts'
import { issuesToProblems, parseYaml } from '../deliverables/load.ts'
import { SIGN_OFF_CHECKS, type SignOffCheck } from '../ledger/platform-signoff.ts'
import type {
  CheckBotAnswersData,
  ExportBotData,
  ListBotsData,
  ShowBotVersionData,
  TryBotListsData,
} from '../ledger/protocol.ts'
import { redactThenClip } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * bot 的存档（add-bot-archive D9）：全部经中枢接口，不直接读数据目录，由接口的本人守卫判定身份。
 * 都只给使用者本人：MCP 不列出，命令行在 `run` 开头 `requireUser`，接口在定义上 `userOnly: true`。
 * 标识与各字段的取值由 core 的存档模块逐项核对（`invalid_bot`），这里只核对类型。
 */

const client = (ctx: OpContext) => new HubClient(ctx)
/** 核对要列两遍文件夹、扫描密钥再提交；登记、修改、移除要等正在做的那一轮，登记和修改还可能试读平台进度；历史、差异与取出要读很多文件：最多等这么久。 */
export const BOT_CLI_TIMEOUT_MS = 10 * 60_000
const slowClient = (ctx: OpContext) => new HubClient({ ...ctx, timeoutMs: BOT_CLI_TIMEOUT_MS })
/** 历史一次取多少版；命令行会一直取到最早。 */
const HISTORY_PAGE = 200

const botId = z.string().min(1).max(200).meta({ description: 'bot 标识' })
const name = z.string().max(1000).meta({ description: '显示名' })
const exclude = z.array(z.string().max(4096)).max(1000)
const appendOnly = z.array(z.string().max(4096)).max(1000)
const role = z
  .array(z.string().max(200))
  .max(200)
  .meta({ description: '对应的角色标识，可以写多次' })
const version = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .meta({ description: '版本编号，用 bot history 查；不写就是最近一版' })

/** 终端里显示的文字来自 bot 的文件：控制字符换成 �，免得改动终端。 */
const plain = (text: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要替换控制字符
  text.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, '�')

const sizeText = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} 字节`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`

const describeBot = (bot: BotRegistration): string[] => [
  `${plain(bot.name)}（${bot.id}）`,
  bot.root === undefined ? '没有登记文件夹，不存档' : `文件夹：${plain(bot.root)}`,
  ...(bot.exclude.length > 0 ? [`你设置了不存：${bot.exclude.map(plain).join('、')}`] : []),
  ...(bot.append_only.length > 0
    ? [`只能补行的文件：${bot.append_only.map(plain).join('、')}（${BOT_APPEND_ONLY_WHY}）`]
    : []),
  ...(bot.lists.length > 0
    ? [`平台上的清单：${bot.lists.map((l) => plain(l.title)).join('、')}`]
    : []),
  ...(bot.roles.length > 0 ? [`对应的角色：${bot.roles.join('、')}`] : []),
  ...(bot.progress === undefined ? [] : [`平台进度：从 ${plain(bot.progress.platform)} 读取`]),
]

const skipLine = (s: BotSkip): string => {
  const byDir = s.reason === 'hidden' || s.reason === 'not_text'
  const where = byDir
    ? `${s.path === '' ? '最外层' : plain(s.path)}（上次存版时 ${s.count} 个）`
    : s.path === ''
      ? `${s.count} 个文件（名字本身像密钥，不显示）`
      : plain(s.path)
  const rules = s.rules && s.rules.length > 0 ? `（命中的规则：${s.rules.join('、')}）` : ''
  return `  ${where}：${botSkipText(s.reason)}${rules}`
}

const SHOWN_ITEMS = 20
const SHOWN_VALUE = 200
const itemLines = (items: readonly BotListItem[]): string[] => [
  ...items.slice(0, SHOWN_ITEMS).map(
    (item) =>
      `  - ${Object.entries(item)
        .map(([k, v]) => `${plain(k)}：${plain(redactThenClip(botListValueText(v), SHOWN_VALUE))}`)
        .join('\n    ')}`,
  ),
  ...(items.length > SHOWN_ITEMS
    ? [`  还有 ${items.length - SHOWN_ITEMS} 项没有列出，看全请到网页上这个 bot 的存档页`]
    : []),
]

function describeOverview(o: BotDetail, now: number): string {
  // 要处理的排在前面。
  const skipped = [
    ...o.skipped.filter(botSkipNeedsAttention),
    ...o.skipped.filter((s) => !botSkipNeedsAttention(s)),
  ]
  return [
    // 清单在后面连内容一起写。
    ...describeBot({ ...o.bot, lists: [] }),
    `状态：${botStatusText(o, now)}`,
    ...(o.head === null
      ? o.bot.root === undefined
        ? []
        : ['还没有存下任何一版']
      : [
          `存了 ${o.head.files} 个文件，共 ${sizeText(o.head.bytes)}；最近一次有改动：${botAgoText(o.head.at, now)}（${botMinuteText(o.head.at)}）`,
        ]),
    ...o.files.map((f) => `  ${plain(f.path)}（${sizeText(f.bytes)}）`),
    ...(skipped.length > 0 ? ['没存的：', ...skipped.map(skipLine)] : []),
    ...botListViews(o, now).flatMap((l) => [
      `平台上的“${plain(l.title)}”：${plain(l.text)}`,
      ...itemLines(l.items ?? []),
    ]),
  ].join('\n')
}

const HOW_TO_ADD =
  '登记后，Raindown 每 15 分钟检查一次它的文件夹，文字有变就存一版。登记的写法：raindown bot add <标识> --name <名字> --root <文件夹的完整路径>'
const NO_BOTS = `还没有登记 bot。${HOW_TO_ADD}`

const progressFile = z.string().min(1).max(4096)
const listsFile = z.string().min(1).max(4096)
const listsSeen = z
  .boolean()
  .optional()
  .meta({ description: '写 --lists-file 时要带上：已经用 bot try-lists 看过会存下什么' })

/** 清单存下后一直留在历史里：没看过会存什么的，先不保存。 */
const listsToSave = async (file: string | undefined, seen: boolean | undefined) => {
  if (file === undefined) return ok(undefined)
  const lists = await readListsFile(file)
  if (!lists.ok || seen) return lists
  return fail(
    'usage',
    'invalid_arguments',
    `没有保存。请先运行 raindown bot try-lists ${file} 看会存下什么，存下的内容会一直留在历史里；看过没问题，再加上 --lists-seen`,
  )
}

/** 读进度文件：写 `progress` 这一节的内容，也可以照抄登记文件写成 `progress:` 下面一节。 */
const readProgressFile = (path: string): Promise<Result<BotProgressConfig>> =>
  readSection(path, 'progress', '进度文件', botProgressInput)
/** 读清单文件：`lists` 这一节，写法同上。 */
const readListsFile = (path: string): Promise<Result<BotList[]>> =>
  readSection(path, 'lists', '清单文件', botLists.min(1, '至少写一份清单'))

async function readSection<T>(
  path: string,
  section: string,
  what: string,
  schema: z.ZodType<T>,
): Promise<Result<T>> {
  const bad = (message: string) => fail('usage', 'invalid_arguments', message)
  let text: string
  try {
    text = await readFile(resolve(path), 'utf8')
  } catch {
    return bad(`读不了${what} ${path}：请确认文件存在`)
  }
  const yaml = parseYaml(text, what)
  if (!yaml.ok) return bad(`${what}有问题：${problemsText(yaml.problems)}`)
  let value = yaml.value
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === section)
      value = (value as Record<string, unknown>)[section]
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const problems = issuesToProblems(parsed.error.issues, value, schema)
    return bad(`${what}有问题：${problemsText(problems)}`)
  }
  return ok(parsed.data)
}

export const botListOp = defineOperation({
  name: 'bot_list',
  cli: 'bot list',
  summary: '列出登记过的 bot，和每个的存档存好了没有（只限使用者本人）',
  input: z.strictObject({}),
  access: 'read',
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('bots-list')
  },
  human: ({ bots, invalid }: ListBotsData) =>
    bots.length + invalid.length === 0
      ? NO_BOTS
      : [
          ...bots.map((o) => `${o.bot.id}  ${plain(o.bot.name)}  ${botStatusText(o, Date.now())}`),
          ...invalid.map((b) => `${plain(b.id)}  登记文件有问题，没有存档：${plain(b.message)}`),
        ].join('\n'),
})

export const botShowOp = defineOperation({
  name: 'bot_show',
  cli: 'bot show',
  summary: '查看一个 bot 的登记、存档状态，存了哪些文件，没存哪些、为什么（只限使用者本人）',
  input: z.strictObject({ id: botId }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('bots-show', undefined, { id: input.id })
  },
  human: (o: BotDetail) => describeOverview(o, Date.now()),
})

export const botAddOp = defineOperation({
  name: 'bot_add',
  cli: 'bot add',
  summary:
    '登记一个 bot：写 --root 就每 15 分钟检查一次它的文件夹，文字有变存一版；写 --progress-file 就从它的平台读进度。都只读，至少写一个（只限使用者本人）',
  input: z.strictObject({
    id: z
      .string()
      .min(1)
      .max(200)
      .meta({ description: 'bot 标识：小写字母、数字或短横线（-），建好后不能改' }),
    name,
    root: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .meta({ description: 'bot 文件夹的完整路径，以 / 开头，建好后不能改；不写就不存档' }),
    exclude: exclude.optional().meta({
      description: '不存的文件或目录，相对 bot 的文件夹，目录以 / 结尾，可以写多次',
    }),
    append_only: appendOnly.optional().meta({
      description:
        '只能补行的 .md 文件，相对 bot 的文件夹，不支持通配符，可以写多次。平台会把直接删掉的行补回去的文件写在这里',
    }),
    lists_file: listsFile.optional().meta({
      description: '平台上的清单（日程、工具）从哪读（YAML 文件），随存档按版本保存',
    }),
    lists_seen: listsSeen,
    role: role.optional(),
    progress_file: progressFile.optional().meta({
      description:
        '平台进度从哪读（YAML 文件，写法见说明文档"bot 存档"）；会先试读一次，读不通就不登记',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name: string
      root?: string
      exclude?: string[]
      append_only?: string[]
      lists_file?: string
      lists_seen?: boolean
      role?: string[]
      progress_file?: string
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { role: roles, progress_file: file, lists_file, lists_seen, ...rest } = input
    if (rest.root === undefined && file === undefined) {
      return fail(
        'usage',
        'invalid_arguments',
        '请写 --root（存档哪个文件夹）或 --progress-file（平台进度从哪读），至少一个',
      )
    }
    const progress = file === undefined ? undefined : await readProgressFile(file)
    if (progress && !progress.ok) return progress
    const lists = await listsToSave(lists_file, lists_seen)
    if (!lists.ok) return lists
    return slowClient(ctx).request('bots-add', {
      ...rest,
      ...(lists.data === undefined ? {} : { lists: lists.data }),
      ...(roles === undefined ? {} : { roles }),
      ...(progress === undefined ? {} : { progress: progress.data }),
    })
  },
  human: ({ bot, earlier, progress }: BotAdded) =>
    [
      '已登记：',
      ...describeBot(bot),
      ...(earlier === null
        ? []
        : [
            `这个标识以前存过 ${earlier.versions} 版，最近一版是 ${botMinuteText(earlier.last_at)} 存的，之后会接着往下存。如果这其实是另一个 bot，请运行 raindown bot remove ${bot.id}，再换一个标识登记`,
          ]),
      ...(progress === null
        ? []
        : [
            `试读了一次平台进度：没关的 ${progress.open} 件，最近关了的 ${progress.closed} 件。请和平台上对一下，少了就检查进度文件里的命令和 next`,
          ]),
      ...(bot.root === undefined
        ? []
        : [`15 分钟内会存第一次；想马上存，运行 raindown bot sync ${bot.id}`]),
    ].join('\n'),
})

export const botEditOp = defineOperation({
  name: 'bot_edit',
  cli: 'bot edit',
  summary:
    '改一个 bot 的名字、不存的名单、只能补行的文件、平台上的清单、对应的角色或平台进度从哪读；没写的不变，写了的整组替换。文件夹的位置不能改（只限使用者本人）',
  input: z.strictObject({
    id: botId,
    name: name.optional(),
    exclude: exclude.optional().meta({
      description: '不存的文件或目录，整组替换原来的名单，目录以 / 结尾，可以写多次',
    }),
    clear_exclude: z.boolean().optional().meta({ description: '清空不存的名单' }),
    append_only: appendOnly.optional().meta({
      description: '只能补行的 .md 文件，整组替换原来的，不支持通配符，可以写多次',
    }),
    clear_append_only: z.boolean().optional().meta({ description: '清空只能补行的文件' }),
    lists_file: listsFile.optional().meta({
      description: '平台上的清单从哪读（YAML 文件），整节替换',
    }),
    lists_seen: listsSeen,
    clear_lists: z.boolean().optional().meta({
      description: '不再读平台上的清单；以前的版本里还有',
    }),
    role: role.optional(),
    clear_role: z.boolean().optional().meta({ description: '清空对应的角色' }),
    progress_file: progressFile.optional().meta({
      description: '平台进度从哪读（YAML 文件），整节替换；会先试读一次，读不通就不保存',
    }),
    clear_progress: z.boolean().optional().meta({ description: '不再读平台进度' }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name?: string
      exclude?: string[]
      clear_exclude?: boolean
      append_only?: string[]
      clear_append_only?: boolean
      lists_file?: string
      lists_seen?: boolean
      clear_lists?: boolean
      role?: string[]
      clear_role?: boolean
      progress_file?: string
      clear_progress?: boolean
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    for (const key of ['exclude', 'append_only', 'role'] as const) {
      if (input[`clear_${key}`] && input[key] !== undefined) {
        const flag = key.replace('_', '-')
        return fail('usage', 'invalid_arguments', `--clear-${flag} 与 --${flag} 不能同时使用`)
      }
    }
    if (input.clear_progress && input.progress_file !== undefined) {
      return fail('usage', 'invalid_arguments', '--clear-progress 与 --progress-file 不能同时使用')
    }
    if (input.clear_lists && input.lists_file !== undefined) {
      return fail('usage', 'invalid_arguments', '--clear-lists 与 --lists-file 不能同时使用')
    }
    const excludes = input.clear_exclude ? [] : input.exclude
    const append_only = input.clear_append_only ? [] : input.append_only
    const roles = input.clear_role ? [] : input.role
    const file =
      input.progress_file === undefined ? undefined : await readProgressFile(input.progress_file)
    if (file && !file.ok) return file
    const progress = input.clear_progress ? null : file?.data
    const read = await listsToSave(input.lists_file, input.lists_seen)
    if (!read.ok) return read
    const lists = input.clear_lists ? [] : read.data
    if (
      input.name === undefined &&
      excludes === undefined &&
      append_only === undefined &&
      lists === undefined &&
      roles === undefined &&
      progress === undefined
    ) {
      return fail(
        'usage',
        'invalid_arguments',
        '请写上要改什么：--name、--exclude、--clear-exclude、--append-only、--clear-append-only、--lists-file、--clear-lists、--role、--clear-role、--progress-file 或 --clear-progress',
      )
    }
    return slowClient(ctx).request(
      'bots-edit',
      {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(excludes === undefined ? {} : { exclude: excludes }),
        ...(append_only === undefined ? {} : { append_only }),
        ...(lists === undefined ? {} : { lists }),
        ...(roles === undefined ? {} : { roles }),
        ...(progress === undefined ? {} : { progress }),
      },
      { id: input.id },
    )
  },
  human: ({ bot }: { bot: BotRegistration }) => ['已修改：', ...describeBot(bot)].join('\n'),
})

export const botTryListsOp = defineOperation({
  name: 'bot_try_lists',
  cli: 'bot try-lists',
  summary: '照清单文件读一次平台上的清单，看会存下什么；不保存任何东西（只限使用者本人）',
  input: z.strictObject({
    file: listsFile.meta({ description: '写着 lists 这一节的 YAML 文件' }),
  }),
  positional: ['file'],
  userOnly: true,
  run: async (input: { file: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const lists = await readListsFile(input.file)
    if (!lists.ok) return lists
    return slowClient(ctx).request('bots-lists-try', { lists: lists.data })
  },
  human: ({ lists }: TryBotListsData) =>
    [
      ...lists.map(({ title, items }) =>
        [
          `${plain(title)}，${items.length} 项：`,
          ...items.map(
            (item) =>
              `- ${Object.entries(item)
                .map(([k, v]) => `${plain(k)}：${plain(String(v))}`)
                .join('\n  ')}`,
          ),
        ].join('\n'),
      ),
      '还没有保存。登记后，上面的内容会一直留在历史里，以后改了登记也还在；有不想留的，先把那个字段从清单文件里去掉。没问题就用 bot edit <标识> --lists-file <文件> --lists-seen 保存',
    ].join('\n\n'),
})

export const botRemoveOp = defineOperation({
  name: 'bot_remove',
  cli: 'bot remove',
  summary: '移除一个 bot 的登记，之后不再存档；已经存下的存档和 bot 的文件都不动（只限使用者本人）',
  input: z.strictObject({ id: botId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return slowClient(ctx).request('bots-remove', {}, { id: input.id })
  },
  human: ({ id }: { id: string }) =>
    `已移除 bot ${id} 的登记，之后不再存档。已经存下的存档还在，bot 自己的文件没有动。`,
})

const isSyncFailure = (code: string): code is BotSyncFailure =>
  (BOT_SYNC_FAILURES as readonly string[]).includes(code)

/** 存档没成的说明；清空时写明怎么确认。 */
const syncFailureText = (id: string, error: { code: string; message: string }): string => {
  if (!isSyncFailure(error.code)) return error.message
  const how = error.code === 'emptied' ? `确认的命令：raindown bot sync ${id} --accept-empty` : ''
  return `${botFailureText(error.code)}${how}`
}

const outcomeLine = (r: BotSyncOutcome): string =>
  r.commit === null
    ? `${r.id}：检查过了，没有变化，不用存新的一版。`
    : `${r.id}：存了新的一版，改了 ${r.changed} 个文件，新增 ${r.added} 个，删掉 ${r.deleted} 个。`

export const botSyncOp = defineOperation({
  name: 'bot_sync',
  cli: 'bot sync',
  summary: '现在就存档：检查一遍，有变化就存一版；不写标识就逐个检查全部 bot（只限使用者本人）',
  input: z.strictObject({
    id: botId.optional(),
    accept_empty: z.boolean().optional().meta({
      description: '确认 bot 的文件夹确实是你清空的，把清空也存成一版；要写明是哪个 bot',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: { id?: string; accept_empty?: boolean },
    ctx,
  ): Promise<Result<{ synced: BotSyncOutcome[] }>> => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    if (input.accept_empty && input.id === undefined) {
      return fail(
        'usage',
        'invalid_arguments',
        '--accept-empty 要写明是哪个 bot，例如 raindown bot sync demo-bot --accept-empty',
      )
    }
    const hub = slowClient(ctx)
    const syncOne = (id: string) =>
      hub.request('bots-sync', input.accept_empty ? { accept_empty: true } : {}, { id })
    if (input.id !== undefined) {
      const r = await syncOne(input.id)
      if (r.ok) return ok({ synced: [r.data] })
      const { kind, code } = r.error
      return fail(kind, code, syncFailureText(input.id, r.error))
    }
    const listed = await hub.request('bots-list')
    if (!listed.ok) return listed
    const synced: BotSyncOutcome[] = []
    const failed = listed.data.invalid.map((b) => ({
      id: b.id,
      code: 'invalid_bot',
      message: `登记文件有问题，没有存档：${b.message}`,
    }))
    for (const { bot } of listed.data.bots) {
      // 只看平台进度的没有文件夹可存档。
      if (bot.root === undefined) continue
      const r = await syncOne(bot.id)
      if (r.ok) synced.push(r.data)
      // 中枢连不上或正在停：后面的也不会成，直接报这个错。
      else if (r.error.code === 'hub_unavailable' || r.error.code === 'hub_busy') return r
      else {
        failed.push({ id: bot.id, code: r.error.code, message: syncFailureText(bot.id, r.error) })
      }
    }
    if (failed.length === 0) return ok({ synced })
    return fail(
      'failure',
      'bot_sync_incomplete',
      [
        `有 ${failed.length} 个 bot 存档没成功：`,
        ...failed.map((f) => `${plain(f.id)}：${plain(f.message)}`),
        ...(synced.length > 0 ? ['其余的：', ...synced.map(outcomeLine)] : []),
      ].join('\n'),
      { synced, failed },
    )
  },
  human: ({ synced }: { synced: BotSyncOutcome[] }) =>
    synced.length === 0
      ? `没有要存档的：还没有登记 bot 的文件夹。${HOW_TO_ADD}`
      : synced.map(outcomeLine).join('\n'),
})

const CHANGE_LABEL: Record<BotVersionFile['change'], string> = {
  added: '新增',
  changed: '改了',
  deleted: '删掉',
}

const restoredFrom = (v: BotVersion): string =>
  v.restored_from === null ? '' : `恢复到 ${botMinuteText(v.restored_from.at)} 那一版；`

/** 只有"没存哪些"变了时，一版里没有文件和清单的改动。 */
const ONLY_SKIPS = '文件没变，只更新了没存的名单'

const versionSummary = (v: BotVersion): string => {
  const shown = v.files.slice(0, 5).map((f) => `${CHANGE_LABEL[f.change]} ${plain(f.path)}`)
  const more = v.files.length > 5 ? ` 等 ${v.files.length} 个文件` : ''
  const parts = [
    ...(shown.length > 0 ? [`${shown.join('、')}${more}`] : []),
    ...v.lists.map((l) => plain(botListChangeText(l))),
  ]
  return `${restoredFrom(v)}${parts.length > 0 ? parts.join('；') : ONLY_SKIPS}`
}

export const botHistoryOp = defineOperation({
  name: 'bot_history',
  cli: 'bot history',
  summary: '列出一个 bot 存过的全部版本，新的在前：时间、版本编号、改了哪些文件（只限使用者本人）',
  input: z.strictObject({ id: botId }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string }, ctx): Promise<Result<{ versions: BotVersion[] }>> => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const hub = slowClient(ctx)
    const versions: BotVersion[] = []
    for (;;) {
      const before = versions.at(-1)?.commit
      const page = await hub.request(
        'bots-versions',
        { limit: HISTORY_PAGE, before },
        { id: input.id },
      )
      if (!page.ok) return page
      versions.push(...page.data.versions)
      if (!page.data.more || page.data.versions.length === 0) return ok({ versions })
    }
  },
  human: ({ versions }: { versions: BotVersion[] }) =>
    versions.length === 0
      ? '还没有存下任何一版。'
      : versions.map((v) => `${botMinuteText(v.at)}  ${v.commit}  ${versionSummary(v)}`).join('\n'),
})

const hunkLines = (hunks: BotFileDiff['hunks']): string[] => {
  const mark = { same: ' ', added: '+', deleted: '-' } as const
  return hunks.flatMap((lines, i) => [
    ...(i > 0 ? ['  ……'] : []),
    ...lines.map((l) => `${mark[l.kind]} ${plain(l.text)}`),
  ])
}

const diffText = (f: BotFileDiff): string =>
  [
    `${CHANGE_LABEL[f.change]} ${plain(f.path)}（加 ${f.added_lines} 行，删 ${f.deleted_lines} 行）`,
    ...hunkLines(f.hunks),
    ...(f.truncated ? ['  （太长，后面的没有显示）'] : []),
  ].join('\n')

export const botDiffOp = defineOperation({
  name: 'bot_diff',
  cli: 'bot diff',
  summary: '看某一版相对它上一版逐行改了什么，不写版本就看最近一版（只限使用者本人）',
  input: z.strictObject({ id: botId, version }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string; version?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return slowClient(ctx).request('bots-version-show', undefined, {
      id: input.id,
      commit: input.version ?? 'latest',
    })
  },
  human: ({ version: v, files, lists }: ShowBotVersionData) =>
    [
      `${restoredFrom(v)}${botMinuteText(v.at)} 存的一版（${v.commit}）`,
      ...(files.length + lists.length === 0 ? [ONLY_SKIPS] : files.map(diffText)),
      ...lists.map((l) =>
        [
          `平台上的清单：${plain(botListChangeText({ ...l, names: [] }))}`,
          ...hunkLines(l.items.map(botListItemLines)),
        ].join('\n'),
      ),
    ].join('\n\n'),
})

/** 路径中间有 `..`（开头的几个不算）。 */
const hasInnerParent = (path: string): boolean => {
  const parts = path.split('/').filter((p) => p !== '' && p !== '.')
  const first = parts.findIndex((p) => p !== '..')
  return first >= 0 && parts.includes('..', first)
}

export const botExportOp = defineOperation({
  name: 'bot_export',
  cli: 'bot export',
  summary:
    '把某一版取到一个空文件夹，不写版本就取最近一版；不会动 bot 自己的文件夹（只限使用者本人）',
  input: z.strictObject({
    id: botId,
    to: z
      .string()
      .min(1)
      .max(4096)
      .meta({ description: '取到这台电脑上的哪个文件夹：要么不存在，要么是空的' }),
    version,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; to: string; version?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    // 中间的 .. 前面如果是链接，按文字化简会指到别处去，说不清是哪里就不取。
    if (hasInnerParent(input.to)) {
      return fail(
        'usage',
        'export_target_invalid',
        '取到哪个文件夹的写法里不要在中间用 ..，请直接写完整路径',
      )
    }
    // 相对路径按运行命令的目录算；写文件的是中枢，要给它完整路径。
    const to = resolve(input.to)
    const r = await slowClient(ctx).request(
      'bots-export',
      { to, ...(input.version === undefined ? {} : { commit: input.version }) },
      { id: input.id },
    )
    return r.ok ? ok({ ...r.data, to }) : r
  },
  human: (r: ExportBotData & { to: string }) =>
    `已把 ${r.files} 个文件（共 ${sizeText(r.bytes)}）取到 ${r.to}，每个都核对过，和存下的一致。版本编号：${r.commit}`,
})

/** 一次最多补多少行：一个文件最大 256 KiB，不会更多。 */
const RESTORE_LINES_MAX = 256 * 1024

/** `MEMORY.md=3,7-9` → 路径和行号；写错了返回 null。路径里可以有等号，按最后一个分。 */
function parseLines(text: string): { path: string; lines: number[] } | null {
  const at = text.lastIndexOf('=')
  if (at < 1) return null
  const lines = new Set<number>()
  for (const part of text.slice(at + 1).split(',')) {
    const m = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(part.trim())
    if (!m) return null
    const from = Number(m[1])
    const to = Number(m[2] ?? m[1])
    if (from < 1 || to < from || to > RESTORE_LINES_MAX) return null
    for (let n = from; n <= to; n++) lines.add(n)
  }
  return { path: text.slice(0, at), lines: [...lines] }
}

const restoreFileText = (f: BotRestoreFile): string => {
  if (f.path === '') return `${BOT_SECRET_NAME_TITLE}\n  ${BOT_SECRET_NAME_WHY}`
  // 不能选的没有比过内容，不说它和那一版同不同。
  if (f.blocked !== null) return `${plain(f.path)}\n  不能恢复：${botRestoreBlockText(f.blocked)}`
  return [
    `${plain(f.path)}（${f.state === 'missing' ? '现在没有' : '和那一版不同'}）`,
    ...hunkLines(f.hunks),
    ...(f.truncated ? [`  （太长，没有显示全。看全：加上 --show ${plain(f.path)}）`] : []),
    ...(f.whole ? [`  整份换成那一版：--file ${plain(f.path)}`] : []),
    ...(f.lines.length > 0
      ? [
          `  只补缺的行：--lines ${plain(f.path)}=<行号>，可以补的有：`,
          ...f.lines.map(
            (l) =>
              `    ${l.line}：${plain(l.text)}（${l.after === null ? '放在文件末尾' : `放在现在的第 ${l.after} 行后面`}）`,
          ),
        ]
      : []),
    ...(f.whole ? [] : [`  ${BOT_APPEND_ONLY_WHY}；多出来的内容要在平台上去掉`]),
    ...(!f.whole && f.lines.length === 0 ? ['  没有能补的行'] : []),
  ].join('\n')
}

const restorePlanText = (p: BotRestorePlan): string =>
  [
    ...(p.leftover === null
      ? []
      : [`${BOT_LEFTOVER_TITLE}：${plain(p.leftover)}。${BOT_LEFTOVER_HOW}`]),
    ...(p.files.length === 0
      ? ['那一版里的文件现在都在，内容也一样，没有要恢复的']
      : [
          '行首“+”是那一版有、现在没有的，“-”是现在有、那一版没有的。还什么都没有换',
          ...p.files.map(restoreFileText),
          `选好以后，等 bot 停下手上的活，再运行（--file 和 --lines 可以写多次）：\nraindown bot restore ${p.id} --version ${p.commit} --base ${p.base} --file <路径> --lines <路径>=3,7-9`,
        ]),
    ...(p.lists.length > 0
      ? [
          `${BOT_RESTORE_LISTS_WHY}。下面是那一版里有、最近存下的没有的，需要的话照着到平台上改：`,
          ...p.lists.map(goneText),
        ]
      : []),
  ].join('\n\n')

const goneText = (l: BotRestoreList): string =>
  [`“${plain(l.title)}”（${botListGoneText(l)}）：`, ...itemLines(l.items)].join('\n')

const originalsText = (at: string) => `${plain(at)}${botOriginalsHint(at)}`

const restoredText = (r: BotRestored): string =>
  [
    `已恢复 ${r.files.length} 个文件，每个都读出来核对过：`,
    ...r.files.map((f) => `  ${plain(f)}`),
    ...(r.not_executable.length > 0
      ? [`${BOT_NOT_EXECUTABLE_WHY}：${r.not_executable.map(plain).join('、')}`]
      : []),
    r.saved === 'new'
      ? `恢复后的样子已经存成新的一版：${r.commit}`
      : r.saved === 'same'
        ? '恢复后和最近存的一版一样，没有另存'
        : `恢复后的样子还没存成一版，稍后会自动再存。${
            r.originals === null
              ? ''
              : `换之前的原件在 ${originalsText(r.originals)}。${BOT_ORIGINALS_UNSAVED_HOW}`
          }`,
    ...(r.saved !== 'failed' && r.originals !== null
      ? [`${BOT_ORIGINALS_KEPT_WHY}：${originalsText(r.originals)}`]
      : []),
  ].join('\n')

export const botRestoreOp = defineOperation({
  name: 'bot_restore',
  cli: 'bot restore',
  summary:
    '把 bot 的文件恢复到某一版：先不带 --base 看会恢复什么，再带上 --base 和选中的文件或行才会换（只限使用者本人）',
  input: z.strictObject({
    id: botId,
    version: z.string().min(1).max(100).meta({
      description: '恢复到哪一版，用 bot history 查版本编号',
    }),
    show: z.string().min(1).max(4096).optional().meta({
      description: '看全这一个文件',
    }),
    base: z.string().min(1).max(200).optional().meta({
      description: '看的时候给出的编号；之后内容变了会停下，请你重看',
    }),
    file: z.array(z.string().min(1).max(4096)).optional().meta({
      description: '整份换成那一版的文件，可以写多次',
    }),
    lines: z.array(z.string().min(1).max(100_000)).optional().meta({
      description: '只补缺的行，写成 <路径>=3,7-9，行号是那一版里的，可以写多次',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      version: string
      show?: string
      base?: string
      file?: string[]
      lines?: string[]
    },
    ctx,
  ): Promise<Result<BotRestorePlan | BotRestored>> => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const bad = (message: string) => fail('usage', 'invalid_arguments', message)
    const files: BotRestoreChoice[] = (input.file ?? []).map((path) => ({ path }))
    for (const text of input.lines ?? []) {
      const parsed = parseLines(text)
      if (parsed === null) return bad('--lines 要写成 <路径>=3,7-9：等号后面是行号，用逗号隔开')
      files.push(parsed)
    }
    if (input.base === undefined) {
      if (files.length > 0) {
        return bad('请先不带 --file 和 --lines 运行一次，看过会恢复什么，再带上它给出的 --base')
      }
      return slowClient(ctx).request(
        'bots-restore-plan',
        input.show === undefined ? {} : { path: input.show },
        { id: input.id, commit: input.version },
      )
    }
    if (input.show !== undefined) return bad('--show 只用来看，不能和 --base 一起写')
    if (files.length === 0) return bad('请用 --file 或 --lines 写明要恢复哪些文件')
    if (new Set(files.map((f) => f.path)).size < files.length) {
      return bad('同一个文件只能写一次：要么整份换，要么把要补的行写在一起')
    }
    return slowClient(ctx).request(
      'bots-restore',
      { commit: input.version, base: input.base, files },
      { id: input.id },
    )
  },
  human: (r: BotRestorePlan | BotRestored) => ('base' in r ? restorePlanText(r) : restoredText(r)),
})

const ANSWERS_STATE = {
  off: '没有登记答复从哪读，或和另一个 bot 对应了同一个角色',
  unconfirmed: '还没启用',
  on: '已启用，只认启用之后交的结果单',
} satisfies Record<AnswersState, string>
const CHECK_LABEL = {
  owner: '是本人答的',
  question: '答的是这道题，题面和选项一字不差',
  order: '先交单、再提问、再答复',
  current: '还是在等签收的那一版',
  answer: '写了答复',
} satisfies Record<SignOffCheck, string>
const DECISION_LABEL = { accept: '通过', return: '退回' }

export const botCheckAnswersOp = defineOperation({
  name: 'bot_check_answers',
  cli: 'bot check-answers',
  summary:
    '试读你在 bot 平台上的答复，逐项核对算不算你的签收；只看，不会签收任何任务。看过没问题，再加上 --confirm 启用（只限使用者本人）',
  input: z.strictObject({
    id: botId,
    task: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .meta({ description: '哪张等你签收的任务：给出这一版该问的题面' }),
    item: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .meta({ description: '平台上的事项编号：逐条核对里面的答复，要和 --task 一起写' }),
    confirm: z.string().min(1).max(200).optional().meta({
      description:
        '确认启用：写试读结果最后给出的摘要，要和 --task、--item 一起写；会再核对一遍，逐项都过才启用',
    }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    { id, ...input }: { id: string; task?: string; item?: string; confirm?: string },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return slowClient(ctx).request('bots-check-answers', input, { id })
  },
  human: (r: CheckBotAnswersData) =>
    [
      `平台签收：${ANSWERS_STATE[r.state]}`,
      ...(r.question === null
        ? []
        : [
            `该问的题：${plain(r.question.prompt)}`,
            `选项：${r.question.options.map(plain).join('、')}`,
          ]),
      ...r.answers.flatMap((a) => [
        `${botMinuteText(a.at)} 的答复 ${plain(a.answer)}：${a.decision === null ? '不采用' : `会当成${DECISION_LABEL[a.decision]}`}`,
        ...SIGN_OFF_CHECKS.map((c) => `  ${a.checks[c] ? '过' : '没过'}：${CHECK_LABEL[c]}`),
      ]),
      ...(r.problem === null ? [] : [plain(r.problem)]),
      ...(r.digest === null ? [] : [`这份登记的摘要：${r.digest}`]),
    ].join('\n'),
})
