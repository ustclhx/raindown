# bot 存档

bot 的人设、记忆和技能都是它自己文件夹里的文字，平时没有版本：哪天被改坏、被清掉，就找不回来了。登记一个 bot 以后，Raindown 定时看它的文件夹，有变化就把里面的文字原样存一版到知识库的 `brain/bots/<标识>/`，你可以看每一版改了什么，也可以把任意一版取出来。

Raindown 只读 bot 的文件夹，不写、不删，也不会给 bot 发消息或让它干活。存档只有你本人能看，不算知识：检索、索引、简报和交给角色的任务里都没有它。

## 登记一个 bot

先启动中枢，再在终端里运行（标识和文件夹换成你自己的）：

```sh
raindown bot add demo-bot --name "示例 bot" --root /Users/me/demo-bot \
  --exclude AGENTS.md --exclude cache/
raindown bot sync demo-bot
raindown bot show demo-bot
```

每个 bot 的登记是数据目录里的一个文件 `config/bots/<标识>.yaml`：

```yaml
id: demo-bot
name: 示例 bot
root: /Users/me/demo-bot
exclude:
  - AGENTS.md
  - cache/
append_only:
  - MEMORY.md
roles:
  - demo-role
```

| 设置 | 含义 |
|---|---|
| `id` | 标识，1 到 64 个小写字母、数字或连字符，和文件名一致。**登记后不能改** |
| `name` | 给你看的名字，最多 40 个字 |
| `root` | bot 文件夹的完整路径，从 `/` 开始。**登记后不能改**，搬家见下文。不写就不存档，这时要写 `progress` |
| `exclude` | 不收的文件或目录，相对 `root`，目录以 `/` 结尾，最多 200 条。平台自己生成的说明和配置可以写在这里 |
| `append_only` | 可选，只能补行的文件，相对 `root`，只能是 `.md`，逐个写，不支持通配符，最多 200 个。有的平台会把直接删掉的行补回去，这样的文件不能整份换成旧版，只能补上缺的行。现在只是记下来，不影响存档 |
| `roles` | 可选，这个 bot 对应的角色标识，只用来在网页的存档页上点过去看这个角色 |
| `progress` | 可选，bot 平台上的进度从哪读，见[平台上的进度](#平台上的进度) |

- 文件夹必须已经存在、是普通文件夹（不能是链接），不能在 Raindown 的数据目录里，也不能包含数据目录；两个 bot 的文件夹不能相同，也不能一个套着另一个。
- 不收的名单和只能补行的文件不分大小写：写 `Notes.md` 也管 `notes.md`，两个都写算重复，不会保存。
- 名字、路径、不收的名单、只能补行的文件和 `progress` 里如果像是有密钥，不会保存。
- 每次登记、修改、移除都在 `config/` 里留一次提交，只含这一个文件；没成功就恢复原样。

## 收什么，不收什么

只收两种文件：任何位置的 `.md` 文件，以及 `skills/` 文件夹里的文字文件（包括脚本）。按原来的路径、原来的内容存，不改一个字。其余的不收，每次都记下原因：

| 不收的 | 说明 |
|---|---|
| 登记里写了不收的 | 就是 `exclude` 名单 |
| 隐藏文件 | 名字以点开头的文件和文件夹，只记个数（上次存版时的） |
| 链接，和里面另有一个独立代码仓库的文件夹 | 不会顺着链接去读外面的文件 |
| 不是文字的 | 图片、数据库、日志等，只记个数（上次存版时的） |
| 单个超过 256 KiB 的 | 想存就拆成几个小文件 |
| 像是含有密钥的 | 见下文 |
| 名字不能用的 | 名字里有控制字符或反斜杠；两个名字只差大小写时两个都不收；最外层叫 `archive.json` 的也不收，这个名字留给存档的清单 |

一个 bot 最多存 3000 个文件、合计 32 MiB。超过时这一次整个不存，请把不需要的目录加进不收的名单。

## 什么时候存

中枢每 15 分钟核对一次，启动后也会补一次，`raindown bot sync` 或网页上的"现在核对"是立刻核对。没有变化就不留新版本。两次核对之间改了又改回去的内容不会留下。

下面这些情况宁可不存，已有的存档都不会动：

- **文件夹打不开，或者里面有一部分读不了**：不会当成文件被删了。恢复以后自动再核对。
- **文件夹里一个能存的文件都没有了，而上一版还有**：要你确认才会存成清空。确实是你清空的，运行 `raindown bot sync <标识> --accept-empty`，或在网页上点"确实清空了"。
- **核对时文件一直在变**：等下一次再核对。
- **`brain/bots/` 里有不是 Raindown 写的改动**：不会盖掉。请把要留的挪到别处、不要的撤销。知识库其他地方没提交的改动不受影响，也不会被带进存档。
- **存的时候出错，又没能把 `brain/bots/<标识>/` 恢复原样**：以前的各版都还在。照下面的[没存完时怎么收拾](#没存完时怎么收拾)做。
- **检查密钥的工具（gitleaks）用不了**：装好后自动再核对。

## 没存完时怎么收拾

两种情况会在存档文件夹里留下只存了一半的内容：提示没能恢复原样；或者正在存的时候电脑断电、中枢被强行关掉，之后一直提示有不是 Raindown 写的改动。以前存的各版都还在，Raindown 不会替你猜哪些能删，请这样做：

1. **先留底。** 把整个 `brain/bots/<标识>/` 另外复制一份。再看数据目录的 `state/` 里有没有名字以 `bot-archive-` 开头的文件夹，有就也复制一份：你的文件可能在里面，`paths.txt` 写着每个文件原来在哪。如果你自己用 Git 暂存过这里的改动，也导出一份（在 `brain/` 里运行）：`git diff --cached --binary -- bots/<标识> > ~/暂存的改动.patch`。
2. **看哪些文件和上一版不一样。** 在 `brain/` 里运行 `git status -- bots/<标识>`。
3. **一个一个判断。** 和 bot 自己文件夹里的那份内容相同，或者是 `archive.json`，就是这一次没存完的；不见了的文件也是。其余的当作你自己改的，先挪到别处放好。
4. **只处理看过的这个文件。** 原来就有的，恢复成上一版：`git restore --source=HEAD --staged --worktree -- bots/<标识>/<文件>`。这次新多出来的，先运行 `git restore --staged -- bots/<标识>/<文件>`（提示找不到可以不管），再把文件挪走。
5. 运行 `raindown bot sync <标识>`。存好以后，确认留底里没有要用的，再删掉留底和 `state/` 里那个文件夹。

不要对整个文件夹一次性还原，也不要直接删掉多出来的文件：里面可能有你自己的改动。

## 像是含有密钥的文件

存之前每个变过的文件都会检查有没有密钥。命中的文件不存新内容，存档里保留它的上一版，其他文件照常存；页面上只写文件名和命中了哪条规则，不会显示那段内容。文件名本身像密钥时只记个数，不写名字。

请先把密钥从文件里拿掉，下一次核对会自动存上。确定是误报的，在数据目录的 `brain/.gitleaks.toml` 里按内容放行（写在 `[allowlist]` 的 `regexes` 里）；按文件路径放行对存档不起作用。

## 看版本、取出

```sh
raindown bot list
raindown bot history demo-bot
raindown bot diff demo-bot
raindown bot diff demo-bot --version <版本编号>
raindown bot export demo-bot --to /Users/me/demo-bot-old --version <版本编号>
```

- 版本编号用 `bot history` 查；`diff` 和 `export` 不写版本就是最近一版。
- `export` 只写到还不存在或空的文件夹，而且不能在任何登记过的 bot 文件夹或数据目录里。取出后逐个核对内容；脚本不带执行权限，要用时自己加。它不会替你放回 bot 的文件夹。

## 在网页上看

点**角色**，页面下方有"bot 的存档"一节：每个 bot 存好了没有、最近什么时候有改动、有没有文件没存进去。点进一个 bot，能看到没存进去的文件和原因、现在存着的文件、历史版本，以及某一版逐行改了什么；也能点"现在核对"。文件只按文字显示，不会打开里面的链接和图片。

登记、修改、移除和取出要在终端里做。

## 什么时候提醒你

只写在[日报](inbox.md#日报)里，不会随时打扰。下面四类，新出现的才提醒一次：

- 一版里删掉很多：某个文件删掉的行超过原来的三成且不少于 20 行，或者删掉的文件超过原来的三成且不少于 3 个。
- 技能里多了不是 `.md` 的文件，可能是能运行的脚本。第一次存下时不算。
- 有文件像是含有密钥，没存进去。
- 超过 24 小时没有核对成功。

收件箱和推送只写有几个 bot 要看一眼，名字和文件只在日报里。平常的改动不提醒，想看就到网页上看。

## 修改和移除

```sh
raindown bot edit demo-bot --name 新名字
raindown bot edit demo-bot --exclude AGENTS.md --exclude cache/ --exclude logs/
raindown bot edit demo-bot --append-only MEMORY.md
raindown bot remove demo-bot
```

- `edit` 只改写出来的选项；`--exclude` 会替换整份名单，原来写过的要一起写上。把已经存过的文件加进名单后，下一版里就没有它了，以前的版本还在。`--append-only` 也是整组替换；要清空，用 `--clear-exclude` 或 `--clear-append-only`。
- bot 搬了家：先 `remove`，再用同一个标识登记新的文件夹，会接着原来的历史往下存。登记成功时会告诉你这个标识以前存过几版；如果这其实是另一个 bot，请移除后换一个标识。
- `remove` 只是不再核对，存下的存档和 bot 的文件都不动。
- 只登记了 `progress` 的 bot 没有存档，不会核对。想开始存档，先 `remove`，再写上文件夹重新登记。
- 有一份登记文件写坏了、看不出是哪个文件夹时，不能再登记文件夹，也不能取出，免得撞上它的文件夹；其他 bot 照常核对。改好它，或者提交后用 `remove` 移除。
- 你手工改过登记文件又没提交时，`edit` 和 `remove` 会停下，请先在 `config/` 里提交或撤销。

## 平台上的进度

你直接在 bot 自己的平台上派的活，Raindown 也可以读出来：写清运行哪条只读命令、输出里的每一项对应什么。不经过 bot，也不改平台上的任何东西。登记时先试读一次，告诉你读到几件；之后每分钟读一轮，显示在[看板](observations.md)上，只有你本人能看。

- 等你的事写明去哪个平台处理；在平台上处理完，下一轮看板就跟着变，不用在 Raindown 再点一次。
- 做完的留 7 天。登记之前就做完的，写平台上最后更新的时间。
- 事项里写着 Raindown 的任务编号时，收进那张任务的卡片，不另起一行。
- 哪个 bot 没读到，看板最上面写明原因和最后一次读到的时间，内容先留着上一次的；连续半小时以上没读到，日报提一次。

把写法存成一个文件，例如 `progress.yaml`：

```yaml
platform: 示例平台
open: [/usr/local/bin/demo-platform, items, list, --json]
open_next: [/usr/local/bin/demo-platform, items, list, --json, --cursor, "{cursor}"]
recent: [/usr/local/bin/demo-platform, items, list, --all, --json]
items: result.items
next: result.nextCursor
fields:
  id: uid
  title: title
  status: status
  updated_at: updatedAt
  waiting_for: wait.text
  question: question.text
  links: links[].ref
status:
  planned: todo
  in_progress: doing
  needs_you: needs_owner
  done: done
  canceled: cancelled
```

```sh
raindown bot add demo-bot --name "示例 bot" --root /Users/me/demo-bot --progress-file progress.yaml
raindown bot edit demo-bot --progress-file progress.yaml
raindown bot edit demo-bot --clear-progress
```

只看进度、不存档的，登记时不写 `--root`。

| 设置 | 含义 |
|---|---|
| `platform` | 平台的名字，给你看的 |
| `open` | 列出**全部没关的**事项 |
| `open_next`、`next` | 一页放不下时才写，两个要一起写。`next` 是下一页的标记在输出的哪里，`open_next` 是取下一页的命令，其中一个参数写成 `{cursor}` |
| `recent` | 列出最近变化的一页，**要包括已经关了的** |
| `items` | 事项列表在输出的哪里；输出本身就是列表时写 `""` |
| `fields` | 每个字段在一个事项的哪里。必须写 `id`（不会变的编号）、`title`、`status`、`updated_at`；可以写 `waiting_for`（在等谁、等什么）、`question`、`note`（说明）、`place`（在平台的哪里处理）、`number`、`links` |
| `status` | 平台的每种状态对应哪一种：`todo` 没开始、`doing` 在做、`needs_owner` 等你、`done` 做完、`cancelled` 取消 |

- **命令必须是只读的。** Raindown 拦不住会改东西的命令，请你登记前确认。命令以你的身份运行，要写程序的完整路径；不能用 `|`、`*`、`~` 和终端里设的变量，需要时写一个小程序，登记那个小程序。
- 位置只能写点路径，列表后面加 `[]`，例如 `wait.text`、`links[].ref`。对不上的平台，也用一个只读的小程序先把输出转好。
- 时间要是带时区的写法（例如 `2026-12-20T08:00:00Z`），或者从 1970 年起的秒、毫秒。
- 一条命令最多运行 30 秒；一轮最多 60 秒、`open` 最多 10 页、输出合计最多 4 MiB。
- 有一处对不上就整份不收，并写明是第几个事项的哪一项。平台多了一种没写过的状态也算，请在 `status` 里加上。
- `next` 写错了位置看不出来，会当成没有下一页。登记后请把读到的件数和平台上对一下。
- 读到的文字先遮住像密钥的部分，每项最多留 500 个字。

## 忘掉的内容仍在历史里

你让 bot 忘掉一段内容，下一版存档里就没有了，但**以前的版本里还有**。Raindown 不会把旧内容写回 bot，所以它不会自己"想起来"；目前也没有从历史里彻底清除的功能。不想留底的文件，请在登记时就写进不收的名单。
