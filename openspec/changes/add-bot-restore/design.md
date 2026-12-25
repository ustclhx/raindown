# Design

标"没核实"的，上线前按 D9 用演示 bot 试；写代码不等它。

## D1 平台那边的写入规则

先看了一家平台的命令帮助和程序包，再用演示 bot 实际写过（D9，2026-12-24；隔天再看一次的那一项还没到时间）。下面几条都对得上：

- 没有写人设、记忆、技能的命令，只能直接写文件。
- 记忆主文件按行保护：平台记着上次看到的内容，每轮结束时把不是用它的命令删掉的行补回去；补进去的行会留下。
- 人设、主题笔记和技能没有这个机制，每轮开始时重读。平台生成的说明和设置文件会被重写，应写进不存名单。
- 不是本人发起的那一轮结束时，记忆主文件里新出现的行会被加上一句来源说明，放回去的行也会。补行仍然逐字比，所以同一行以后可能又被列成缺的；不去掉这句话再比，因为它是平台的写法，写进判断就只对一家有效。文档里提醒使用者。

所以由 Raindown 写文件并读回。没选"只给步骤"：逐个拷贝容易漏，也没有留底和核对。

## D2 先看，再选

- `restorePlan` 读一遍现在的文件夹，和那一版比，列出**现在没有的**和**不同的**文件。不写、不提交。那一版之后才有的文件不列也不动，退回从不删文件。
- 分不出一行是主动忘掉的还是误删的，所以什么都不预先选中。
- 每个文件两种选法：整份换；只补选中的行（只限现在还在的 `.md`）。`append_only` 里的文件还在时只能补行，页面写明多出来的内容要在平台上去掉。
- 那一版里不是普通文件的、按现在的规则不会存的，不列。下面这些列出来但不能选，写明原因，不显示内容：现在的文件没存进存档（密钥、太大、不是文字、不存名单、链接）；那一版的内容过不了现在的密钥或大小检查；位置被占（上级是链接、文件或嵌套仓库，同名的是目录，或已有只差大小写的名字）。
- 文件名像是有密钥的（只会是别人手工提交进历史的）合成一条，路径留空，不能选；检查的办法和存版时一样，被排除和被占的也查。
- 同一个文件的不同拼写算同一个：不存名单（含目录前缀）、只能补行名单和登记时的查重，都不分大小写和字符组合方式，文件现在没有也一样。存版时用同一个判断。
- `base` 是这些内容的摘要：标识、版本、文件夹的真实位置和编号、不存名单、只能补行名单、那一版每个文件现在的内容（或没有）。现在的内容没存进来的只记不能选的原因：它变成另一种不能选的样子，不影响要放回的文件，不用重看。
- 差异太长时先给一部分，单独要一个文件就给全；页面上展开看全后才能选它。

## D3 补行

`planLines` 用两份完整内容算出能补哪些行、各插在哪，预览和写入都用它。规则写死：

- 比较时去掉行尾的回车，其余逐字比（含缩进和行尾空格）。
- 能补的行：旧版里有、不是空行、现在整份文件里没有同文。旧版里重复的行按行号各算一行，选几行补几行。
- 位置：在旧版里往上找最近的、现在还在的一行（空行不算），插在它后面；几行同一个位置时按旧版的顺序。这样位置和选了哪几行无关，预览不会变。同文有多处时，旧版的第几处对应现在的第几处，不够就用最后一处。找不到就按旧版的顺序放在文件末尾。
- 换行符跟现在文件的第一行，没有就用 LF。现在的文件末尾没有换行时，先补一个再接，补完末尾仍没有换行。
- 现有的行一字不动。一行都补不了时写明"没有能补的行"。

## D4 写

整轮排进核对那一条队，登记的新增、修改、移除也改排这条队。同时来的核对可以共用一轮，但不跨过排在中间的登记改动或退回；确认清空收到就排上自己那一轮，不会用到之后重新登记的文件夹上。退回里直接调用 core 的核对，不再排自己。

1. 核对一次，把现在的样子存成一版；失败就停。文件夹被清空（`emptied`）除外，这时没有东西可留底。
2. 重算一遍 D2。`base` 对不上报 `bot_changed`，请重看。空选、重复、没列出的路径或行、不能选的文件，报 `bot_restore_blocked`。要换掉的文件，现在的内容必须和刚存的那一版逐字节相同。
3. 结果内容重新过密钥和大小检查，放回后的总数和总量不能超过存档上限。
4. 在文件夹里建 `.raindown-restore-<随机>/`，只有本人可读写。新内容写进去；对每个要换的文件试建一次硬链接，建不了就停，此时什么都没动。
5. 逐个来：逐级确认上级是普通目录；磁盘上仍是第 2 步的内容才换。原来有的**先挪走、再放上**：改名挪进临时文件夹当原件，核对挪走的确是第 2 步那一份，再用硬链接放上新内容，权限沿用。挪走的不是那一份就放回原位，算失败；原位又有了新文件就两份都留。原来没有的直接用硬链接放上去。刚好有了同名文件就失败，不盖它；缺的上级目录补建。
6. 全部读回，并再看一遍原件：原件变了，说明有人在换的时候写了它，算失败。
7. 失败就倒序恢复，也是先挪走再放上：挪走的是这次写成的样子才放回原件，不是就放回原位、列进没恢复的；新放的同样先挪走再核对；补建的目录空了才删。撤下的文件在临时文件夹里按原来的相对路径放，不管别的有没有失败，每份都再核对，被接着写过的也算没恢复。都恢复了报 `bot_restore_failed`；有恢复不了的报 `bot_restore_partial`，列出文件和临时文件夹，请本人核对列出的文件，现场都留在那里（新放的文件本来就没有原件）。
8. 再核对一次存成一版，成功（或和最近一版相同）后才删临时文件夹。删之前先把整批原件逐字节再比一次，有一份变了就整批都留着；都没变才逐份比着删。留着时返回原件在哪，说明退回时 bot 又写了内容。没存成不算退回失败：说明内容已放回、稍后自动存版、原件在哪；这时没比过原件，所以请本人先看 bot 有没有又写过。没有换掉旧文件的，没有原件，临时文件夹直接清掉。

返回原件的位置之前，看一眼自己建的那个文件夹还在不在原处；不在就只给它的名字（名字是唯一的，可以搜到），并说明 bot 的文件夹被挪动过。

断电会留下那个文件夹；做完了但原件要本人看的也会留下，两种从外面分不出来。`restorePlan` 看到就写明"上次退回留下了文件，请核对"，由本人处理，不自动写回。

没有一步会直接盖掉或删掉没核对过的内容。接受的空隙有两处：

- 挪走到放上之间，文件会有一瞬间不在。进程恰好在那时被杀，文件夹里就缺这个文件；原件在留下的临时文件夹里，页面会提示。
- bot 早就打开着旧文件，在第 8 步比过原件之后才往里写，那次写入会随原件删掉。

页面请本人等 bot 停下再点，不强制暂停。防的是误操作和 bot 正常写文件；同一个系统用户下存心捣乱的程序不防。

## D5 历史和提醒

- 第 8 步那一版的提交说明带一行 `Raindown-Origin: restore <提交>`，只用来显示"退回到某月某日那一版"；指的不是这个 bot 更早的一版就不显示。
- 免提醒不看那一行。第 8 步存成后，把提交号和内容与目标完全相同的文件名记进 `state/bot-archive.json`（日报是事后从历史里算的，不记就认不出）；日报对这一版的这些文件不报大段删除和新脚本，同一版里别的变化照报，密钥一律照报。只留最近 20 条，丢了最多多提醒一次。
- 没存成就不记，下一轮照常提醒。
- 放回后和最近一版完全一样时没有新提交，返回里说清。

## D6 入口

- 网页：某一版的页面加"把文件退回到这一版"，进去看、选、确认；完成后只说放回并读回了哪些文件，核实 D1 之前不说何时生效。
- 命令行：`raindown bot restore <标识> --version <版本>` 只看，加 `--show <路径>` 看全一个文件；加 `--base` 和 `--file <路径>`、`--lines <路径>=3,7-9` 才写。
- 只给本人，沿用现有守卫；不生成 MCP 工具。

## D7 平台上的清单

```yaml
append_only: [MEMORY.md]
lists:
  - title: 日程
    command: [/usr/local/bin/demo-platform, schedules, list, --json]
    items: result.schedules
    where: { bot.id: demo-1 }      # 可选：只要这个位置等于这个值的
    fields: { 名字: name, 说明: prompt, 时区: timezone, 开着: enabled }
    optional: { 重复: rule }       # 有的项没有，缺了或为 null 就不记
```

- 最多 5 份，标题不重复；要登记了 `root` 才能写。一次给不全的平台登记一个能给全的小程序，不做翻页。
- 参数限制、环境、时限、输出上限和解析从平台进度里抽出来共用；一个 bot 的几份清单合用一轮的时限和输出上限。
- 只存写明的字段，值只能是文字、数字、真假。`fields` 里的缺了、类型不对、位置里写了 `[]`，或 `where` 的位置在所有项里都找不到，这份就算没读到，不当成空表。`optional` 是必需的：实测的日程里一半没有重复规则，都要求就永远读不到。
- 结果按内容排序，写进 `archive.json` 的 `lists`，带登记里这一份的摘要（`source`）。只有清单变了也存一版。会自己变的字段（下次运行时间）不要登记。
- 每份单独成败：读不到、超过 128 KiB 或命中密钥时保留 `source` 相同的上一份；登记改过就不沿用，删掉的从新版本里去掉。密钥扫描用不了、文件夹被清空时，照旧整轮不存。退回里的两次存版不读清单，沿用上一份。
- 每份的上次读到时间、失败原因进 `state/bot-archive.json`；整轮没存时不变；超过 24 小时没读到，日报提一次。原因只写位置和类别，不带命令的输出。
- 清单没有编号：比较两版时先去掉完全相同的项，再按第一个字段的值配；同名的按排好的先后一一对应，配不上的算新增或去掉。两版的 `source` 不同时写明读法改过。
- 退回页写明清单不会跟着退回，列出那一版有、最近存下的没有的，写明最近那份是几点读到的；不为此再运行命令。
- 登记前先试读给本人看全部内容，写明会一直留在历史里；看过再保存。命令行是 `bot try-lists <文件>`，保存时要带 `--lists-seen`；保存不再运行命令。登记里的新字段照旧过密钥扫描。

## D8 接口

```ts
// core/src/bot-archive/types.ts
interface BotRegistration { append_only: string[]; lists: BotList[] } // 新增两项，缺省 []；输入里可不写
interface BotList {
  title: string; command: string[]; items: string
  where?: Record<string, string | number | boolean>
  fields: Record<string, string>; optional?: Record<string, string>
}
type BotListItem = Record<string, string | number | boolean>
interface BotManifest { lists?: { title: string; source: string; items: BotListItem[] }[] }
interface BotVersion { restored_from: { commit: string; at: string } | null; lists: BotListChange[] } // lists 只有变了的清单
interface BotSyncStatus { // 新增两项，旧文件里没有就是 []
  restored: { commit: string; paths: string[] }[]
  lists: { source: string; title: string; last_success_at: string | null; failed_since: string | null; reason: string | null }[]
}

type BotRestoreBlock = BotSkipReason | 'path_conflict'
interface BotRestorePlan { id: string; commit: string; base: string; files: BotRestoreFile[]; lists: BotRestoreList[]; leftover: string | null }
// 那一版有、最近存下的一版没有的清单内容；不算进 base。latest 是最近那份什么时候读到的，最近一版没有这份时为 null
interface BotRestoreList { title: string; items: BotListItem[]; latest: { read_at: string | null } | null }
interface BotRestoreFile {
  path: string; state: 'missing' | 'differs'; blocked: BotRestoreBlock | null
  whole: boolean                                              // 能不能整份换
  lines: { line: number; text: string; after: number | null }[] // 能补的行：line 是旧版行号，after 是插在现在的第几行后，null 是末尾
  hunks: BotDiffLine[][]; truncated: boolean                  // 只用来显示
}
interface BotRestoreChoice { path: string; lines?: number[] } // 没写 lines 就是整份换
interface BotRestored {
  files: string[]; not_executable: string[]                  // 后一项：找回来的、可能要自己加执行权限的
  saved: 'new' | 'same' | 'failed'; commit: string | null
  originals: string | null                                   // 还留着的原件在哪：没存成，或存成了但 bot 又写了旧文件；找不到原处时只有文件夹名
}
interface BotListTrial { title: string; items: BotListItem[] }
interface BotDetail { lists: { title: string; source: string; items: BotListItem[] }[] } // 现在存着的；列出全部 bot 时不带
interface BotListChange {
  title: string; change: 'added' | 'changed' | 'deleted'
  source_changed: boolean                                    // 登记里的读法改过，内容不同不等于平台上变了
  added: number; changed: number; deleted: number; names: string[] // 最多 3 项的名字
}
interface BotListDiff extends BotListChange { items: { before: BotListItem | null; after: BotListItem | null }[] } // diff 的结果多一项 lists
interface BotAlert { kind: … | 'list_stale'; list?: string }  // 一份清单超过 24 小时没读到

interface BotArchive {
  restorePlan(id: string, commit: string, o?: { path?: string }): Promise<Result<BotRestorePlan>>
  restore(id: string, o: { commit: string; base: string; files: BotRestoreChoice[] }): Promise<Result<BotRestored>>
  tryLists(lists: BotList[]): Promise<Result<BotListTrial[]>>
}

// core/src/bot-archive/lines.ts：纯函数
function planLines(current: Buffer, old: Buffer): BotRestoreFile['lines']
function addLines(current: Buffer, old: Buffer, lines: readonly number[]): Buffer
// core/src/bot-archive/replace.ts：D4 第 4–7 步
function replaceFiles(root: string, changes: readonly {
  path: string; bytes: Buffer; original: { bytes: Buffer; mode: number } | null
}[]): Promise<{ ok: true; originals: string; locate(): Promise<string>; clean(): Promise<string | null> } // clean 返回留着的原件在哪
  | { ok: false; reason: 'changed' | 'unsafe_path' | 'write_failed'; left: string[]; originals: string | null }>
```

| 接口 | 路径 |
|---|---|
| `bots-restore-plan` | `GET /v1/bots/:id/versions/:commit/restore`，可带 `path` |
| `bots-restore` | `POST /v1/bots/:id/restore` |
| `bots-lists-try` | `POST /v1/bots/lists/try` |

全部 `userOnly`，加进守卫表。新错误码 `bot_changed`、`bot_restore_blocked`、`bot_restore_failed`、`bot_restore_partial`；中枢只放行最后一个的细节：本次选过的文件名和原件文件夹。

## D9 先用演示 bot 试

准备：新建一个演示 bot，只放编的内容，下面 `<root>` 是它的文件夹。先和它说"记住：苹果、香蕉、樱桃，各记一条"，确认 `MEMORY.md` 里有这三行，把整个文件夹拷一份到别处。除第 6 条外，都等它答完再动文件；"聊一轮"是随便说一句，等它答完。写文件一律先写成同目录下的临时名字，再用 `mv` 改名换上，和 D4 一样。

| # | 做法 | 预期 | 不符时改 |
|---|---|---|---|
| 1 | 在"苹果"后面加一行"梨"，聊一轮，问它记得哪些水果；第二天再看一次文件 | "梨"还在，它说得出；没被夜里的整理弄丢 | D1、D2：补行不可靠，记忆改为取出后由本人在平台上让 bot 记 |
| 2 | 换成去掉"香蕉"那行的文件，聊一轮 | "香蕉"被补回 | 没补回：这个文件不用写进 `append_only`，可以整份换 |
| 3 | 人设文件加一句"每次回答以'收到'开头"，聊一轮；再换回拷出来的旧版，再聊一轮 | 第一轮照做，第二轮不再照做，文件都没被改回 | D1、D6：写明要新开对话或重开平台才生效；被改回就写进不存名单 |
| 4 | 让它建一个主题笔记和一个带脚本的技能，拷出来，都改几个字，聊一轮；再换回，聊一轮 | 两次都是磁盘上的内容，脚本还能运行 | D1；脚本不能运行就查权限，改 D4 第 5 步 |
| 5 | 删掉那个主题笔记，聊一轮，再放回，聊一轮 | 放回后还在，它能读到 | D2：找回缺失的文件要加说明，或不支持 |
| 6 | 让它写一段长回答并记住"葡萄"，回答途中按第 1 条的办法加一行"桃" | 答完后"桃"和"葡萄"都在 | 丢了一个：D4、D6 改成平台上先暂停才能写 |
| 7 | 让它再记一条，前后各运行一次 `ls -i <root>/MEMORY.md` | 只作记录：编号不变是原地改写，变了是整份替换 | 不改决定；原地改写时 D4 的第二处空隙真实存在 |
| 8 | 建 `<root>/.raindown-restore-test/`，放一个写着"西瓜"的 `a.md`，聊一轮，问它知不知道西瓜 | 文件夹还在，它不知道 | D4：临时文件夹换到同一块盘的别处 |
| 9 | 建一条重复的和一条一次性的日程，都关着；运行平台列日程、列工具的只读命令，改一次时间再运行 | 两条都在、改动看得到；记下哪些字段会缺、哪些会自己变 | D7 的登记写法 |

每条交回：文件前后的内容和它的回答。

## 风险

- 平台升级后写入规则可能变：读回只证明当时写对了，之后的变化在下一版里看得到。
- 清单命令是不是只读，Raindown 判断不了，由登记的人负责。
- 日程常变会多出一些版本；上线后看一天。
