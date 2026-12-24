# Design

依据写在括号里；标"没核实"的上线前要用新建的演示 bot 试。

## 现状

- 只收任意位置的 `.md` 和 `skills/` 里的文字（`core/src/bot-archive/collect.ts:169`）；隐藏文件、链接、图片、数据、脚本的执行权限都没有存（`collect.ts`、`write/bot-archive.ts:38`）。
- 含密钥的文件保留旧内容（`archive.ts` `nextVersion`），所以"最近一版"里这一个文件可能是旧的。
- 一个能收的文件都没有时，核对报 `emptied`，不存（`archive.ts:361`）。这恰好是最需要退回的时候，退回不能被它挡住。
- `root` 登记后不能改（`registry.ts` `editBot`），搬家要移除再登记，会丢掉不收名单和进度设置。
- 核对排成一队，一次一个（`hub/src/bot-archive/service.ts:46`）。

照现在的存档重建一个 bot，还缺：

| 缺的 | 怎么办 |
|---|---|
| 日程、触发条件 | 补收成清单（D6），在新平台照着重建，建好先关着 |
| 连着的工具 | 补收名字和地址；登录和密钥由本人重新做 |
| 模型设置 | 平台有只读命令就写进清单，没有就由本人重设 |
| 平台上没关的事项 | 已经每分钟在读（platform-progress），换平台时列出来由本人处理，不搬 |
| 对话记录 | 不搬 |
| 图片、数据、大文件 | 不收；按目录列出个数，要的话本人自己拷 |
| 脚本的执行权限 | 文件原来还在的沿用；找回来的要自己加 |

## D1 平台那边的写入规则

看了一家平台的命令帮助和程序包（只读，没有实际写）：

- 没有写人设、记忆、技能的命令，只有按句删除一条记忆的命令。所以文件只能直接写。
- 记忆主文件按行保护：平台记着上次看到的内容，每轮结束时把"不是用它的命令删掉"的行补回去。两轮之间直接整份换旧版，少掉的行也会被补回；**补进去的行会留下**。
- 人设、主题笔记和技能没有这个机制，每轮开始时重新读。平台生成的说明和设置文件会被平台重写，不该退回。
- 它有正式的导入：新 bot 用模型读一个导出文件夹，列计划给本人确认，日程一律先关着。格式不同时用它。

由此定下：同一格式由 Raindown 写文件并读回；格式不同或文件夹不在这台电脑上，取出来由本人用那边的导入或手工放。没选"只给步骤"：逐个拷贝容易漏，也没有写前留底和写后核对。

以上是读程序得出的，行为没核实。

## D2 退回：先看，再选

- `restorePlan` 读一遍现在的文件夹（不写、不提交），和那一版比，列出两类：**现在没有的**、**和那一版不同的**。那一版之后才有的文件不列也不动，退回从不删文件。
- 每个文件给出逐行差异，并单独标出**会带回来的行**：那一版有、现在整份文件里都没有的非空行。只是换了位置的不算。
- 分不出一行是主动忘掉的还是误删的，所以**一个都不预先选中**，本人逐个选。
- 两种选法：整份换成那一版；只补选中的行（只限 `.md`）。补行按差异里的位置插回，现有的行一字不动。
- `append_only` 里的文件还在时只能补行。页面写明：想去掉后来多出来的内容，请在平台上让 bot 忘掉。
- 不能选的写明原因：现在的内容像是有密钥、太大、不是文字、在不收名单里。它们现在的样子没有留底，盖掉就找不回来。

## D3 退回：写

中枢在核对的同一队里做，期间没有别的核对：

1. 先核对一次，把现在的样子存成一版。失败就停；`emptied` 除外，此时没有可留底的。
2. 再读一遍，指纹和本人看的那次不同就停（`bot_changed`），请重看。
3. 新内容先全部写进 `<root>/.raindown-restore-<随机>/`（同一块盘才能一次换过去；点开头，不会被收）。逐级核对上级都是普通目录，不跟随链接。
4. 逐个换：磁盘上仍是第 2 步读到的内容才换。原来有的用改名覆盖，任何时刻都不会缺文件，权限沿用；原来没有的排他新建。
5. 逐个读回比对。任一步失败，把已换的按第 2 步读到的原字节换回；期间被别人改过的不动，列出名字，报 `bot_restore_partial`。
6. 立刻再核对一次，存成带来由的一版。

核对到换过去之间有极短的空隙，平台恰好此时写同一个文件会被盖掉；补回那次写入做不到，只能提示。页面请本人等 bot 停下再点，不强制暂停：强制会让每次退回多两次操作。中途断电最多留下换了一部分的文件和那个临时文件夹，写前那一版还在，再退回一次即可。

## D4 历史不乱

提交说明末尾加一行 `Raindown-Origin: restore <提交>` 或 `move`，读历史时解析成 `origin`。页面显示"退回到某月某日那一版"。有来由的一版不报大段删除和新脚本，疑似密钥照报。第 6 步没存成（例如文件正在变）不算退回失败，说明"内容已放回，稍后自动存版"；那一版就没有来由。

## D5 入口

- 网页：某一版的页面加"把文件退回到这一版"，进去看、选、确认；完成后回到 bot 页写明放回了几个、下一轮对话起生效。
- 命令行：`raindown bot restore <标识> --version <版本>` 只看；加 `--base <指纹>` 和 `--file <路径>`、`--lines <路径>=3,7-9` 才写。
- 都只给本人，沿用现有守卫；不生成 MCP 工具。

## D6 平台上的清单

```yaml
lists:
  - title: 日程
    command: [/usr/local/bin/demo-platform, schedules, list, --json]
    items: result.schedules        # 列表在哪，写法同 progress
    where: { bot.id: demo-1 }      # 可选：位置 → 必须等于的值
    fields: { 名字: name, 说明: prompt, 重复: rule, 时区: timezone, 开着: enabled }
stopped:                           # 第 3 块才用
  command: [/usr/local/bin/demo-platform, bots, list, --json]
  items: result.bots
  where: { id: demo-1 }            # 要恰好对上一项
  field: paused                    # 值恰好是 true 才算停了
```

- 最多 5 份；每次核对时读，运行沿用 `local-command`，取值沿用 `bot-progress/paths.ts`。登记时试读，写明读到几项。
- 结果写进 `archive.json` 的 `lists`，不另建文件。只存写了的字段，按内容排序；会自己变的字段（下次运行时间）不要写。只有清单变了也存一版。
- 先过密钥扫描。读不到、太大（合计 256 KiB）或命中密钥时保留上一份，文件照常存；页面写明原因和上次读到的时间，超过 24 小时日报提一次。
- 不放进 `progress`：那边每分钟读、只留当前一份，这里要跟着版本留历史。

## D7 换平台的步骤

先在新平台建好 bot、别开日程，写一份新端的登记（`root`、`exclude`、`append_only`、`lists`、`stopped`、`progress`，标识、名字和角色沿用旧的），然后 `raindown bot move start <标识> --to-file new.yaml`，之后反复 `raindown bot move next <标识>`。

| 步骤 | 谁做 | 怎么算做完 |
|---|---|---|
| 1 停旧端 | 本人在平台上暂停 | `stopped` 读到停了；没登记时本人加 `--old-stopped` |
| 2 最后收一次 | 程序 | 核对成功，记下这一版。旧端打不开时本人加 `--use-archive`，用最近一版并写明是什么时候的 |
| 3 装到新端并读回 | 程序；文件夹不在这台电脑或格式不同时由本人 | 每个文件读回相同，只能补行的包含全部行；本人装的加 `--installed` |
| 4 换凭据 | 程序撤旧、签新；本人把新凭据和工具连到新端、改叫醒地址 | 开始之前签发的都已撤销；叫醒设置变过，或本人加 `--keep-wake` |
| 5 试单 | 程序建，本人把一句话贴给新 bot | 试单通过，用的是新凭据。没有对应角色的 bot 由本人加 `--works` |
| 6 启用 | 程序 | 登记换成新端，存下新端第一版 |
| 7 逐条开日程 | 本人 | 程序列出旧端日程、工具、没关的事项和没带走的文件，不跟踪是否开完 |

- 每次 `next` 先重查旧端：又开了，或读不出来且本人没确认，就停下。第 4 步之前一定先过第 1 步。
- 每步都看事实再决定做不做，重跑不会多签凭据、多写文件。中途失败停在原步骤，写明原因和下一条命令。
- 第 3 步用 D3 的写法，差别是目标在新端。新端已有的不同文件先列出来，加 `--replace` 才换，原件先复制到 `state/bot-move-<标识>/`，启用后删。旧内容的文件（现状第 2 条）、旧新两边不收的都不装，列出来。到第 4 步前再读回一次。
- 新端在第 4 步之前没有凭据、没有日程，叫醒也还指向旧端，不会自己动起来。这期间来的活，通知发不到就照旧超时转给本人。
- 旧端领了没做完的 Raindown 任务仍归这个角色，新端用新凭据能接着做（同一角色的凭据共享领取，`docs/delivery-tasks.md:231`）。
- 旧凭据按角色全部撤销；同一角色还接着别的工具时也会断，开始时就写明。
- 旧端在第 2 步之后又写的内容照常存成历史里的一版，不带到新端；启用前提示有几个文件，本人看过加 `--accept-late`。启用后不再看旧文件夹。
- 进行中不能退回、改登记或移除（`bot_moving`）。
- 状态放 `state/bot-moves.json`。文件坏了时换平台的命令停下说明，不当成没在换；丢了就从头 `start`，各步按事实重认。

**退回旧端**：启用前 `raindown bot move cancel`。先确认新端停了（同第 1 步，`--new-stopped`），撤掉新凭据；旧凭据已撤的给旧端签新的，提示改回叫醒地址，最后由本人在平台上重新打开旧端。新端试用期间写的内容不带回，列出文件名。启用后想回去，就反方向再换一次，旧文件夹还在原处。

## D8 两种情形

**同一平台换一台机器**

- 中枢读不到那台机器：新端登记不写 `root`。第 3 步取到空文件夹，旁边写一份校验清单，本人拷过去，在那边核对后加 `--installed`。图片和数据按目录提示自己拷。
- 换完后**不再存新版**，直到能从别的机器收（另立变更）；页面写明。以前的版本都在。没有 `progress` 时登记会移除。
- 中枢和 bot 一起搬：先拷整个数据目录，再在新机器上用 `move` 换文件夹位置，旧端加 `--use-archive`。
- 会丢：对话、登录、工具授权、脚本执行权限。文件格式不用改。

**换到另一种平台**

- 文件名和写法一样：程序直接写。不一样：第 3 步加 `--export-to <空文件夹>`，用那边的导入或人工改；程序无法核对改写后的内容，只能本人确认，并用试单看它能不能接活。
- 要人工改：人设里写着旧平台命令、路径和工具名的地方；技能里调用旧平台的部分；日程的写法；工具和聊天软件要重新连。
- 会丢：对话、平台事项的编号和状态、平台自己的记忆历史。
- 身份、权限、任务、知识在 Raindown，不变。

## D9 接口

先提交类型，三块都照它写。`Result` 与错误码沿用现有写法。

```ts
// core/src/bot-archive/types.ts
interface BotRegistration { append_only: string[]; lists: BotList[]; stopped?: BotStopped } // 新增三项，前两项缺省 []
interface BotListSource { command: string[]; items: string; where?: Record<string, string | number | boolean> }
interface BotList extends BotListSource { title: string; fields: Record<string, string> }
interface BotStopped extends BotListSource { field: string }
interface BotVersion { origin: { kind: 'restore'; from: string } | { kind: 'move' } | null }
interface BotManifest { lists?: { title: string; items: Record<string, unknown>[] }[] }

interface BotRestorePlan { id: string; commit: string; base: string; files: BotRestoreFile[] }
interface BotRestoreFile {
  path: string
  state: 'missing' | 'differs'
  whole: boolean                              // 能不能整份换
  lines_back: { line: number; text: string }[] // 行号是那一版里的，从 1 数
  hunks: BotDiffLine[][]; truncated: boolean
  blocked: BotSkipReason | null
}
interface BotRestoreChoice { path: string; lines?: number[] } // 没写 lines 就是整份换
interface BotRestored { files: string[]; not_executable: string[]; commit: string | null }

interface BotArchive {
  restorePlan(id: string, commit: string): Promise<Result<BotRestorePlan>>
  restore(id: string, o: { commit: string; base: string; files: BotRestoreChoice[] }): Promise<Result<BotRestored>>
}

// core/src/bot-archive/replace.ts：退回和装到新端共用
function replaceFiles(root: string, changes: readonly {
  path: string; bytes: Buffer; original: { bytes: Buffer; mode: number } | null
}[]): Promise<{ ok: true } | { ok: false; reason: 'changed' | 'unsafe_path' | 'write_failed'; left: string[] }>
// core/src/bot-archive/lines.ts：纯函数
function addLines(current: Buffer, old: Buffer, lines: ReadonlySet<number>): Buffer

// core/src/bot-archive/platform-list.ts
function readPlatformList(s: BotListSource, o?: ReadProgressOptions): Promise<Result<unknown[]>>
function readStopped(s: BotStopped, o?: ReadProgressOptions): Promise<'stopped' | 'running' | 'unknown'>

// core/src/bot-archive/registry.ts：一次提交换成新端，标识、名字、角色不变
function moveBot(o: RegistryOptions, id: string, to: BotMoveTarget): Promise<Result<BotRegistration | null>>
type BotMoveTarget = Omit<BotRegistration, 'id' | 'name' | 'roles'>

// hub/src/bot-move/service.ts
type BotMoveStep = 'stop_old' | 'collect' | 'install' | 'credential' | 'trial' | 'enable'
interface BotMoveView { id: string; step: BotMoveStep; started_at: string; final: string | null; todo: string[]; left: string[] }
interface BotMoveNext { old_stopped?: true; use_archive?: true; installed?: true; export_to?: string
  replace?: true; keep_wake?: true; works?: true; accept_late?: true }
interface BotMoveService {
  show(id: string): Promise<Result<BotMoveView | null>>
  start(id: string, to: BotMoveTarget): Promise<Result<BotMoveView>>
  next(id: string, o: BotMoveNext): Promise<Result<BotMoveView>>
  cancel(id: string, o: { new_stopped?: true }): Promise<Result<{ todo: string[] }>>
}
// 依赖：BotArchiveService、PrincipalService 的 revokeCredential / issueCredential、TrialService 的 start / show、进度快照
```

| 接口 | 路径 |
|---|---|
| `bots-restore-plan` | `GET /v1/bots/:id/versions/:commit/restore` |
| `bots-restore` | `POST /v1/bots/:id/restore` |
| `bots-move-show` / `-start` | `GET` / `POST /v1/bots/:id/move` |
| `bots-move-next` / `-cancel` | `POST /v1/bots/:id/move/next`、`/cancel` |

全部 `userOnly`，加进守卫表。新错误码：`bot_changed`、`bot_restore_blocked`、`bot_restore_failed`、`bot_restore_partial`、`bot_moving`、`bot_move_not_started`、`bot_move_state_unreadable`。凭据明文不进换平台的返回，只给编号和文件位置。

## D10 验证

- **演示数据能验完**：假 bot 文件夹加一个假平台程序（会补回删掉的行、能暂停、能列日程），覆盖退回的每种失败、断在每一步后重跑、两种情形、取消。
- **必须用真的**：写回之后平台下一轮是否照 D1 说的处理；新凭据、工具和试单在真平台上走通。
- **降低风险**：本人在平台上新建一个演示 bot，只放编的内容。先退回一次并和它说一句话，看文件有没有被改回；再拿它换一次平台。通过后才对一个不要紧的真 bot 退回一个文件。真 bot 换平台由本人点名。

## 风险

- 平台升级后 `append_only` 之类的规则可能变：读回只能证明当时写对了，下一次核对的版本里能看到后来的变化。
- 日程常变的平台会多出一些版本；实测再看要不要少写几个字段。
- 使用者没登记 `stopped` 又误报旧端已停：旧凭据已撤，旧端领不到 Raindown 的活，但它平台自己的日程仍会跑。
