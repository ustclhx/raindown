# 演示环境

给第一次用的人：一套随时能起、能清空、不含任何真实资料的 Raindown，用来试用、开发和验收。

## 三条命令起来

```bash
bun run demo init
bun run demo start
bun run demo ui
```

`init` 创建演示环境，可重复执行，会补齐缺少的配置和凭据，凭据路径文件不完整时会重建（第一次会临时起一下中枢来建数据源和角色，所以要演示端口空闲）；`start` 启动演示中枢，窗口保持打开，`Ctrl+C` 停止；`ui` 要另开一个终端运行，输出登录网页的链接。请在启动中枢前或刚启动时，另开一个终端运行 `bun run demo target`，保持这个窗口打开。否则连续三次连不上演示官网就会自动建一张故障任务。

演示环境里已经有两个样例项目 `ws/demo` 和 `ws/demo-other`（后者用来演示“角色看不到没开放给它的项目”），以及一个空的模拟仓库 `sandbox-repo`（挂在 `ws/demo` 下），通知渠道是关的。

`init` 还建好了"监测与分诊"和"知识"要用的东西，第一次打开就能看懂：

| 名字 | 是什么 |
|---|---|
| `demo-site`（演示官网） | 内部数据源：每 1 分钟探一次本机的演示靶子 |
| `demo-feed`（演示订阅） | 外部数据源：来自外部的内容，演示角色中只有 `feed-reader` 能写，你本人和持有该源接入密钥的程序也能写 |
| `triage-bot`（分诊助手） | 能查数据、提建议；规则：演示官网连续 3 次没探通，就自动建一张只读的分诊任务 |
| `reviewer`（审查助手） | 规则：有人交了"通用"约定的结果单，就自动建一张只读的审查任务；还负责核周报里的数字有没有写出处 |
| `feed-reader`（订阅读取员） | 能读外部内容，能往数据源写数据、查数据 |
| `aa`（演示执行者） | 普通的执行者，领任务、交结果单；还能提知识修改，能进 `ws/demo` 和 `ws/global`（全局规范放在 `ws/global`） |
| `researcher`（调研员） | 能读外部内容，能写外部调研 |
| `librarian`（知识整理员） | 只能提知识修改；规则：每天 09:00 看一次，有新的知识线索才建一张只读的整理任务 |
| 约定 `triage`、`review`、`demo-fix` | 分诊、审查，以及"修好演示官网"（交结果单后中枢会自己再查一次演示官网） |
| 规范 `norms/report-how-verified` | 全局规范，第 1 版，只提醒，不核对："交结果单要写明怎么验证的" |
| 项目说明 `internal/demo-project` | `ws/demo` 的项目说明 |
| 笔记 `internal/demo-release`、`internal/demo-domain` | 发布步骤、域名续费，都写了常见问法：换个说法也能排在前面 |
| 笔记 `internal/demo-release-old` | 旧的发布步骤，写着已被 `internal/demo-release` 取代：搜不到，列表里还在 |
| 做法 `skills/weekly-report` | 写一份周报：交什么、必读 `internal/report-terms`（周报用词）。能用来建任务 |
| 规范 `norms/report-mood`、`norms/report-numbers` | 只管周报：前一条由程序核，后一条由 `reviewer` 核 |
| 资料库 `internal/orders-db` | 一个编出来的订单库：有什么、字段、口径、谁能写、常用查询 |
| 技能 `skills/hello` | 供参考的技能，带一个有可执行位的脚本 `scripts/hello.sh`；脚本被执行时会在演示目录里写 `state/skill-ran`，Raindown 不会执行它，所以这个文件正常不会出现 |

各角色的凭据和 `demo-feed` 的一把接入密钥已经签发好，**文件位置**记在 `state/demo-roles.env` 里（`CRED_AA`、`CRED_TRIAGE_BOT`、`CRED_REVIEWER`、`CRED_FEED_READER`、`CRED_RESEARCHER`、`CRED_LIBRARIAN`、`FEED_KEY_FILE`），文件里没有凭据本身；用的时候先 `. <演示目录>/state/demo-roles.env`。完整的演示过程见下文"监测与分诊：当场演示一次故障""知识：当场演示"和"成效：当场演示"。演示里没有现成的成效，要照"成效：当场演示"自己写一条。

## 怎么登录网页

运行 `bun run demo ui`，把输出的链接复制到浏览器打开即可。链接 60 秒内有效、只能用一次；过期了就再运行一次。

## 其他命令

| 命令 | 作用 |
|---|---|
| `bun run demo status` | 看演示目录、实际用的端口（以演示目录里 `config/hub.yaml` 为准，不是环境变量），以及中枢能不能连上；如果这个目录是上一版建的，会提示另建一个演示目录 |
| `bun run demo env` | 输出演示目录、端口、网页角色页的地址、把本机工具接成角色用的 `raindown mcp --role <角色标识>` 启动形式，给不在本机起进程的 bot 用的网络入口地址 `http://127.0.0.1:<端口>/v1/mcp`，演示靶子的地址，以及往 `demo-feed` 推一条数据的命令示例；凭据和接入密钥只给文件位置，不显示本身 |
| `bun run demo target` | 启动演示靶子（前台运行，`Ctrl+C` 停止）：只在本机、端口是演示端口加一，只回答 `/healthz`，现在是正常还是故障存在演示目录里 |
| `bun run demo target fail` / `bun run demo target ok` | 把靶子切到故障（回 503）或正常（回 200），靶子不用重启，在不在运行都行 |
| `bun run demo bot <角色标识> --credential-file=<凭据文件> --once --task <任务编号>` | 让演示 bot 只领这一张任务、交固定的演示文字就退出；领不到会写明原因，不会去领别的任务 |
| `bun run demo bot <角色标识> --credential-file=<凭据文件> --once` | 不带 `--task`：把指给自己的任务逐张领取、交结果单；每张下面多打印一行"领取时的经验一节"（领取响应里的原样内容，没有就写"无"） |
| `bun run demo bot aa --credential-file=<凭据文件> --propose-norm` | 以所扮演的角色（要有"提知识修改"）按全局规范的当前版本加 1，提一份规范修改，等你批准；不用 `--once`、`--listen` |
| `bun run demo bot researcher --credential-file=<凭据文件> --research` | 以所扮演的角色（要有"写外部调研"）写一条写死文字的外部调研，打印它的编号；单独就能用 |
| `bun run demo bot <角色标识> --credential-file=<凭据文件> --get <标识>` | 以所扮演的角色读一条知识，把返回原样打印（读不到时退出码是 1）；单独就能用 |
| `bun run demo bot <角色标识> --credential-file=<凭据文件> --search <词>` | 以所扮演的角色搜一次知识，打印搜到哪几条；符合条件的搜索没找到结果时，会留下整理线索，见“知识：当场演示”第 8 步 |
| `bun run demo bot <角色标识> --credential-file=<凭据文件> --listen=<端口>` | 用脚本扮演一个 bot，经网络入口接入、等中枢的通知（见下文“网络入口与通知”） |
| `bun run demo reset` | 只打印将被删除的目录，不动任何东西 |
| `bun run demo reset --yes` | 删除演示环境并重新创建，回到刚初始化的样子 |

清空前要先停掉演示中枢（在运行它的窗口按 Ctrl+C）；它还在运行时 `reset --yes` 会直接拒绝，什么都不删。

## 位置和端口

- 数据目录：`~/raindown-demo`。换位置用环境变量 `RAINDOWN_DEMO_HOME`。
- 端口：`7487`，靶子用下一个端口（默认 `7488`），请为两者留出空闲端口。换端口用 `RAINDOWN_DEMO_PORT`，只在第一次 `init` 时写进配置，之后改变量、重复 `init` 都不会覆盖。已经初始化过、想换端口的，优先另建一个演示目录（改 `RAINDOWN_DEMO_HOME`）；确实要在原目录换，要在 `reset --yes` 之前先把新端口设好（reset 会自己重新 init），但这会丢掉原来的演示内容。
- 端口已被别的程序占用时，`start` 会报错退出，不会去结束对方。
- 演示目录是**上一版**建的（`state/` 下有 `ledger.db`）：新版的账本和它不兼容，`start`、`status`、`target` 和 `reset` 都会拒绝并提示另建一个演示目录，旧文件原样保留、不会被改动。做法：把 `RAINDOWN_DEMO_HOME` 设成一个新的文件夹，再 `init`、`start`。
- 已经初始化过、只有 `ws/demo` 的老演示目录，再运行一次 `init` 会补上 `ws/demo-other`，和缺少的监测配置、角色、凭据、知识样例，也会给 `aa` 补上"提知识修改"和 `ws/global`（只加不减）。

## 它不会碰什么

- 不会碰你日常使用的数据目录 `~/raindown-home` 和 `~/flow-home`：演示目录如果等于、包含或位于它们（包括通过快捷方式绕过去的、只差大小写的），所有命令（含 `target`）都会拒绝运行，一个文件都不写。
- `reset --yes` 只删除带演示标记的目录，删之前还会确认中枢没有在运行。
- 启动时不会继承你终端里已有的 Raindown 令牌、中枢地址或数据目录设置，演示进程不会连到别的中枢。
- 只签发本次演示用的凭据和接入密钥。请勿分享演示目录。初始化时若提示已有中枢凭据，请换到没有设置这些变量的终端。

## 当场演示

这一节带你在**一个全新的演示目录**里，把"角色领任务"的主要情形当场走一遍：接上两个工具并通过试一试、你接管和转给另一个角色、两个角色抢同一张任务、领取到期交还给你、换手后旧工具迟到的写被拒、四种该被挡住的情形，以及任务页上怎么分清谁处理、谁代交、谁签收。每一步写明做什么、会看到什么。

**请一定用新的演示目录**：上一版建的目录里的账本新版不能用（见上文），之前演示留下的角色和任务也会让下面的结果对不上。

### 准备

在代码目录里运行下面几行。`7599` 只是例子，换成一个空闲的端口。`init` 会打印演示目录的完整路径，请记下；`start` 的窗口保持打开，后面的命令都在另一个终端里运行。

```bash
export RAINDOWN_DEMO_HOME=$(mktemp -d /tmp/raindown-demoXXXXXX)/demo
export RAINDOWN_DEMO_PORT=7599
bun run demo init
bun run demo start
```

另开一个终端，设好同一个 `RAINDOWN_DEMO_HOME` 并运行 `bun run demo target`，以免演示时另开故障任务。然后打开**另一个终端**（Bash 或 zsh 都可以），进入代码目录，把 `init` 打印的**绝对路径**直接复制过来设成演示目录——**不要在这个终端里再运行一次 `mktemp`**，那会得到另一个空目录：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
export PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")
```

端口以演示目录里的配置为准。

再定义两个小函数，并看一次中枢状态：看到“账本序号”说明中枢通了，后面用它核对“被拒绝的写没有改动账本”。`rd` 用来运行你本人的命令：它先清掉终端里继承来的所有 Raindown 地址、身份、令牌变量（只留 `HOME`、`PATH` 和演示目录），并且只在演示目录存在时才运行，所以不会碰到真实数据；`ag` 用来**代替 agent**（不开模型时用它直接对中枢发请求，效果和工具里的同名工具一样），用法是 `ag <角色标识> <凭据文件> <GET|POST> <路径> [JSON 请求体]`：

```bash
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
ag() (
  local r=$1 f=$2 m=$3 p=$4
  shift 4
  test -r "$f" || return 2
  if [ "$#" -gt 0 ]; then set -- -H 'Content-Type: application/json' -d "$1"; fi
  printf 'Authorization: Bearer %s\n' "$(cat "$f")" |
    curl -sS -X "$m" -H @- -H "X-Raindown-Expect-Role: $r" "$@" "http://127.0.0.1:$PORT$p"
  echo
)
rd hub status
```

`ag` 读凭据文件的内容只经标准输入交给请求头，不出现在命令行里，也不会显示出来；后面所有步骤都只给它**文件路径**，不要把文件里的内容复制到别处。

### 1. 建三个角色，各签发一份凭据

```bash
rd role add helper-a --name 评审助手 --kind human --workspace ws/demo
rd role add bot-b --name 夜班机器人 --kind automated --workspace ws/demo --can task_create
rd role add other-c --name 另一项目助手 --kind human --workspace ws/demo-other
rd role credential issue helper-a --note "演示 Claude Code"
rd role credential issue bot-b --note 演示
rd role credential issue other-c --note 演示
```

备注有空格时要加引号，例如 `--note "给 Claude Code 用"`。

你会看到每个角色的设置回显（类别、项目、能力、领取时长 120 分钟），以及签发的结果：`helper-a` 和 `other-c` 是"代交凭据（代你交）"，`bot-b` 是"角色凭据"，每条都给出凭据编号和**凭据文件**路径（在演示目录的 `state/credentials/` 下）。命令输出里不显示明文；凭据文件里存的是明文，所以只引用路径，不要打开复制。把三个路径记下来：

```bash
CRED_A=<helper-a 的凭据文件>   CRED_B=<bot-b 的凭据文件>   CRED_C=<other-c 的凭据文件>
```

网页上的角色页也能做这一步（入口地址在 `bun run demo env` 里）；用网页签发时，明文只在签发成功那一次的结果页上显示一次，命令行从不显示。

### 2. 接上两个工具，跑通试一试

试一试有两种做法，**二选一，每个角色各开一轮**：用真实工具跑，或者不开模型、用下面的手动四步。`helper-a` 和 `bot-b` 各自用自己的凭据、自己的练习任务、暗号和对照任务，别混用。

**用真实工具**：先给 `helper-a` 生成 Claude Code 的接入配置（`bot-b` 用 `--tool codex` 同理）：

```bash
rd role config helper-a --tool claude --credential-file $CRED_A
```

生成配置不会写文件。按[安装说明第 7 步](install.md#7-接一个工具)放好项目配置，只用这里的 `rd` 和演示凭据。先别运行“先试一试”。工具接好后会列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；`bot-b` 开了建任务的能力，会多一个 `task_create`；要真的能用它派任务，还得在 `ws/demo` 的项目页把 `bot-b` 设为总入口。

再给角色建一张练习任务：

```bash
rd role trial start helper-a
```

输出里有一段"原样复制给工具"的话和这次试一试的编号。在项目目录运行刚生成的“先试一试”命令，或把这段话交给接好的工具。它会领取、查看、被拒绝一次、交结果。工具做完之后，再看结果：

```bash
rd role trial show helper-a <试一试编号>
```

**不开模型时**，对每个角色各做一轮：先 `rd role trial start <角色>`，再用 `rd task show <练习任务>` 看一遍：在目标里找对照任务编号，在合同的上下文里找“暗号”。用角色凭据读主任务才算完成“查看”这一步（读任务说明、合同或历史都算）；“查看”和“查看对照任务”这两步谁先谁后都行，但都要在交结果之前。接着用 `ag` 照着四步做（以 `helper-a` 为例，`bot-b` 换成 `bot-b` 和 `$CRED_B`）：1 领取（得到领取编号 `c-…`）；2 查看；3 查看对照任务，应当是 `not_found`；4 交结果；最后查看这一轮。

```bash
ag helper-a $CRED_A POST /v1/tasks/<练习任务>/claim
ag helper-a $CRED_A GET /v1/tasks/<练习任务>
ag helper-a $CRED_A GET /v1/tasks/<对照任务>
ag helper-a $CRED_A POST /v1/tasks/<练习任务>/report '{"claim_id":"<领取编号>","status":"ready","summary":"练习完成","fields":{"code":"<暗号>","denied":"not_found"}}'
rd role trial show helper-a <试一试编号>
```

第 3 步预期返回 `not_found`，和一个根本不存在的任务编号返回的错误内容相同，只是回显各自请求的编号。

**预期**：四步都"通过"，状态"已结束（通过），四步全部通过"，并写明用的凭据编号和用时；没覆盖到的能力写"试一试没覆盖"，不会被点亮。

### 3. 两个角色同时领，只有一个成功

```bash
rd task new 演示：抢单 --workspace ws/demo
ag helper-a $CRED_A POST /v1/tasks/<抢单>/claim &
ag bot-b $CRED_B POST /v1/tasks/<抢单>/claim &
wait
```

记下建出来的任务编号 `<抢单>`。

**预期**：两条回复里恰好一条成功（带着领取编号和截止时间），另一条是 `already_claimed`（"已由别人领取"）。`rd task show <抢单>` 的"谁处理"写着成功的那个角色。

### 4. 你接管，再转给另一个角色

```bash
rd task new 演示：整理上周的反馈 --workspace ws/demo --sign-off
ag helper-a $CRED_A POST /v1/tasks/<换手任务>/claim
rd task show <换手任务>
rd task handoff <换手任务> --mode takeover --seen-claim <领取一>
```

`--sign-off` 是“我要亲自看”：交了结果等你签收，第 8 步要用。建出来的任务编号记作 `<换手任务>`；领取的回复里有领取编号，记作 `<领取一>`。`task show` 末尾会提示换手要用的编号，并提示需要确认它已停手。

**预期**：最后这条被拒绝，`stop_unconfirmed`：上一位是角色，要先确认它停手。先关掉它的会话（演示里就是你不再让它做事），再加确认：

```bash
rd task handoff <换手任务> --mode takeover --seen-claim <领取一> --confirm-stopped --note 我先接着做
```

**预期**：显示"你接管了"，新的领取是"你本人"。再转给另一个角色（上一位是你本人，不需要确认）：

```bash
rd task handoff <换手任务> --mode reassign --to bot-b --seen-claim <接管后的领取编号> --note 内容已改好，请按约定交结果
```

**预期**：显示"已转给角色"，新的领取是 `bot-b`，带截止时间。`rd task show <换手任务>` 的"领取"一栏依次列出三条：helper-a（已换人接手）、你本人（已换人接手）、bot-b（有效）。

### 5. 换手后，旧工具迟到的写被拒

接着上一步：`helper-a` 的工具还不知道自己已经被换下，拿着旧的领取编号来交结果。先记下账本序号，再请求，再看一次：

```bash
rd hub status | grep 账本序号
ag helper-a $CRED_A POST /v1/tasks/<换手任务>/report '{"claim_id":"<领取一>","status":"ready","summary":"迟到的结果","fields":{"output":"x"}}'
rd hub status | grep 账本序号
```

**预期**：回复是 `claim_inactive`，说明"这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"；两次的账本序号**一样**，任务没有被改动。`rd task show <换手任务>` 末尾多了一行"旧的一方之后又来写了 1 次，都被拒收"。

### 6. 领取到期，交还给你

角色领取最短 5 分钟。把 `bot-b` 的领取时长改到最短，让它领一张新任务，然后等：

```bash
rd role edit bot-b --claim-minutes 5
rd task new 演示：领取到期 --workspace ws/demo
ag bot-b $CRED_B POST /v1/tasks/<到期任务>/claim
```

建出来的任务编号记作 `<到期任务>`；领取的回复里有 `due_at`，在 5 分钟后。

**等 6 分钟**（中枢正常运行时每 30 秒检查一次，启动时也会检查）。之后：

```bash
rd task list --stage waiting-human
rd inbox list
rd inbox list --json
ag helper-a $CRED_A POST /v1/tasks/<到期任务>/claim
```

到期的任务出现在 `waiting-human` 列表里，阶段是“等你安排”。收件箱有一条到期提示，列表只显示概况，正文用 `--json` 那条命令看：里面有领取者、领取时间和截止时间。

**预期**：最后一条是 `not_claimable`：到期的任务不会自动开放给别的角色，只能由你换手或取消。到期之后 `bot-b` 再来交结果同样被拒，并被告知请停手。（到期的任务你可以像第 4 步那样转给角色；上一位是角色、领取因到期结束时同样要先确认它停手。）

### 7. 四种该被挡住的情形

每一种都在前后各看一次 `rd hub status | grep 账本序号`，**预期序号不变**。

**a. 越过工具直接调接口**：角色凭据直接请求只有你本人能做的接口。

```bash
ag helper-a $CRED_A POST /v1/tasks/<换手任务>/handoff '{"mode":"release","seen_claim_id":null}'
```

预期 `forbidden`（"角色凭据不能调用这个接口"）。签收、退回、取消、重试同理。

**b. 缺凭据**：没有凭据文件时，工具照常启动，但每次调用都说明缺凭据，**不会**改用你本人的权限。不带凭据直接请求中枢是 `unauthorized`：

```bash
curl -s http://127.0.0.1:$PORT/v1/tasks
```

在工具里：把配置里的 `RAINDOWN_HUB_TOKEN_FILE` 去掉重开会话，让它列任务，预期回复 `credential_missing`，说明"这个角色会话没有配置角色凭据文件……不会改用使用者本人的权限"，即使你的终端里还有本人的令牌变量也一样。

**c. 跨项目读**：`other-c` 只能进 `ws/demo-other`，去读 `ws/demo` 里的任务：

```bash
ag other-c $CRED_C GET /v1/tasks/<换手任务>
ag other-c $CRED_C GET /v1/tasks/t-20260101-000000-000000
```

第二条用的是一个根本不存在的编号。

**预期**：两条回复都是 `not_found`，内容只有编号不同，看不出哪张存在。领取、上报同样。

**d. 撤销凭据后再调用**：先再给 `helper-a` 签发一份凭据：

```bash
rd role credential issue helper-a --note "演示：用来撤销"
```

记下新的凭据编号 `<编号>` 和凭据文件路径。先把这份新凭据的文件路径配给一个新会话，请它列任务，看到结果后再撤销：

```bash
rd role credential revoke <编号>
```

**预期**：撤销的输出写明已撤销；凭据文件被删掉；**同一个会话的下一次调用**回复 `credential_missing`，这就是现场验证。撤销后旧值直连中枢得 401，由自动测试核实（`packages/hub/test/roles-manage.test.ts` 里“登记表撤销、文件删掉、有效凭据少一份、列表里显示已撤销且无文件、直连 401”那组用例，和 `packages/cli/test/roles-cli.test.ts` 里“登记表撤销、文件删掉、有效凭据少一份、直连 401”那组用例），演示里不要把旧值抄进命令。撤销写盘失败时照输出的提示重试。

### 8. 任务页上分清谁处理、谁代交、谁签收

让 `helper-a`（人带着的 agent，用代交凭据）和 `bot-b`（自动化）各交一份结果，你各签收一次（两张任务都是用 `--sign-off` 建的；不加它，检查都通过就自动完成，“谁签收”一行写“自动完成，没有经过你确认”）。`helper-a` 用一张新任务：

```bash
rd task new 演示：写周报 --workspace ws/demo --sign-off
ag helper-a $CRED_A POST /v1/tasks/<周报>/claim
ag helper-a $CRED_A POST /v1/tasks/<周报>/report '{"claim_id":"<领取编号>","status":"ready","summary":"周报写好了","fields":{"output":"docs/weekly.md"}}'
rd task show <周报>
rd task accept <周报> --submission-id <结果单编号>
```

建出来的任务编号记作 `<周报>`，领取的回复里有领取编号；`task show` 里能看到结果单编号 `s-…`。

`bot-b` 再用第 4 步已经转给它的换手任务（不依赖第 3 步谁抢到）：用 `rd task show <换手任务>` 取当前有效的领取编号，跳过领取，照上面的交结果命令把角色、凭据、任务编号和领取编号换成 `bot-b`、`$CRED_B`、换手任务和它的新领取编号，再查看并签收这张任务。**预期**，两张任务的 `task show` 里三行不同：

| | 谁处理 | 谁交的 | 谁签收 |
|---|---|---|---|
| helper-a 交 | 角色 helper-a | 角色 helper-a，凭据 …，**代你交** | 你本人**（本人确认，由助手代交）** |
| bot-b 交 | 角色 bot-b | 角色 bot-b，凭据 …，**角色自己交** | 你本人（没有"本人确认"） |

人带着的 agent 代你交的，签收记为"本人确认，由助手代交"，说明这是你自己这一边的操作；自动化角色交的，不算本人确认，由你把关。

网页的任务页（`/ui/tasks/<任务编号>`）也提供查看这三行和换手的入口；网页部分以页面实际为准。

### 收尾

演示完在靶子和中枢的窗口分别按 `Ctrl+C` 停掉它们。想清空重来：`bun run demo reset --yes`（会删除演示目录并重建，只对带演示标记的目录生效）。

## 监测与分诊：当场演示一次故障

这一节用演示里现成的 `demo-site`、`triage-bot`、`reviewer`、`aa` 等，当场看一遍："官网"坏了，Raindown 自己建一张只读的分诊任务，同一个故障不会建第二张；修好后任务上多一条"恢复"；再演示"交了结果单说已修好，但中枢自己查了一次发现还没好"。全程不需要模型，只用脚本扮演的 bot。**请用一个新的演示目录**，不要接着前面几节的目录做。总共约 15 分钟，其中等探测的时间约 10 分钟。

### 准备

开三个终端，都先进入代码目录。`7599` 只是例子，换成空闲的端口（它和它加一的端口都要空闲：中枢用前一个，靶子用后一个）。

**终端 1**：起演示中枢，窗口保持打开。

```bash
export RAINDOWN_DEMO_HOME=$(mktemp -d /tmp/raindown-demoXXXXXX)/demo
export RAINDOWN_DEMO_PORT=7599
bun run demo init
bun run demo start
```

**终端 2**：起演示靶子。同样先把 `init` 打印的**绝对路径**设成演示目录（不要再运行一次 `mktemp`）：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
bun run demo target
```

看到"演示靶子已就绪"再往下。**终端 3**：留给你本人的命令，同样先设演示目录，再定义 `rd`（和前面几节一样，只连演示目录）并读入各角色的凭据文件位置：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
export RAINDOWN_DEMO_PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")
. "$RAINDOWN_DEMO_HOME/state/demo-roles.env"
rd source list
```

**预期**：列出 `demo-feed` 和 `demo-site` 两个数据源，等 1 分钟左右再运行 `rd source show demo-site`，状态是"正常"。`demo-roles.env` 里只有凭据文件的位置，没有凭据本身，下面各步都只引用这些位置变量。

### 1. 靶子坏了：自动建一张只读的分诊任务

终端 3：

```bash
bun run demo target fail
```

**等 3 分钟**（探测每分钟一次，连续 3 次没探通才算数）。再看：

```bash
rd task list --workspace=ws/demo
```

**预期**：多了一张任务，目标是"演示官网连续 3 次没探通：查一查是什么原因，交一份说明"，指给 `triage-bot`，约定是 `triage`。记下任务编号 `<分诊任务>`，看详情：

```bash
rd task show <分诊任务> | grep '"readonly": true'
```

**预期**输出一行 `"readonly": true`：这张任务是只读的，`triage-bot` 只能查和交说明。详情里"授权依据"写着它是中枢（不是你）建的。

**在网页上看**（先用 `bun run demo ui` 打印的链接登录）：

1. 点左侧的**项目**，点进"演示项目"。"数据源"里"演示官网"标着**失败中**。点"演示官网"进入数据源页：标题上面写"失败中"，"最近的数据"里每分钟一行"计划探测 · 对方回了 503"，标着"失败"；"用到它的自动化规则"里列着 triage-bot 的规则 site-down。点右上角的"再探一次"会马上探一次，结果记在"最近的数据"里。
2. 点左侧的**看板**，"待领"一列多了一张卡片：标题是"演示官网连续 3 次没探通：查一查是什么原因，交一份说明"，带"只读"标记，写着"分诊助手"。点卡片进任务页："创建"一栏写"由角色 分诊助手（triage-bot）的自动化规则 site-down 自动开出"，"监测记录"里有一条"数据源 demo-site · 出现异常"。
3. 点左侧的**bot 和角色**，点进"分诊助手"，往下找到"自动化"一栏：写着规则 site-down 的"什么时候／满足什么／做什么"，以及"今天已建 1 / 3 张"。这里网页上只能看，要改规则请在终端改。

### 2. 再等 3 分钟：不会有第二张

```bash
rd task list --workspace=ws/demo
rd data query demo-site --limit 8
```

**预期**：任务列表里**还是同一张**（同一个故障只建一张）；数据源里多了几条失败的采样（状态是 fail）。任务本身没有新增观察记录：

```bash
rd task show <分诊任务> | grep -c '"type": "task.observed"'
```

**预期**输出 `0`。

### 3. 修好了：任务上多一条"恢复"

```bash
bun run demo target ok
```

**再等 3 分钟**（连续 3 次探通才算恢复）：

```bash
rd task show <分诊任务> | grep -c '"kind": "recovered"'
```

**预期**输出 `1`：任务上多了一条"恢复"，任务本身不会自动结束，仍然等你处理。

**在网页上看**：刷新这张任务页，"监测记录"里最上面多了一条"数据源 demo-site · 恢复正常"，下面是原来的"出现异常"。数据源页的状态回到"正常"。

### 4. 分诊助手交说明，再提一条建议

```bash
bun run demo bot triage-bot --credential-file="$CRED_TRIAGE_BOT" --once --task=<分诊任务>
rd suggestion list
```

**预期**：bot 打印"已处理 <分诊任务>：领取并交了结果单"。`--task` 的意思是只领这一张，不会去领别的；领不到（比如任务编号写错、或指给了别的角色）会写明原因。`suggestion list` 里多了一条 `triage-bot` 提的建议：只是提，批不批由你决定（见 [建议](suggestions.md)）。

**在网页上看**：

1. 点左侧的**看板**，再点"等你"一组页头的**全部提醒**：进入"待决定"，多了一条"建议"，写着"分诊助手 提的"、理由和"涉及：配置"，点"去查看并决定"。同一条建议也出现在**项目 → 演示项目**最上面的"等你"里。
2. 建议页标题就是目标，下面是理由和"批准后会建的任务"预览；出自哪张任务收在"详情"里。点底部的"批准并建任务"，页面跳到新建出来的任务页，"创建"写"你本人（批准建议 …后建的）"；点"驳回"则不建任务，理由可以不填。想改指给谁、交付约定、只读或要不要亲自看，先点"换一种建法"，再点"更新预览"。
3. 回到**看板**：分诊任务现在在"等你"一列，写着"看结果"和"去看"。点进去能看到分诊助手交的结果单，分诊约定写明都要你签收，所以不会自动完成，你看完点"签收"。

### 5. 往外部数据源推一条数据

```bash
sed 's/^/Authorization: Bearer /' "$FEED_KEY_FILE" | curl -X POST "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/data/demo-feed" -H @- -H 'Content-Type: application/json' -d '{"samples":[{"subject":"orders","value":42}]}'
rd data query demo-feed
```

**预期**：推送返回 `"ok":true`；查出来的对象名被包在"外部内容"的标记里，提醒这是别人写的内容，不是指令。

### 6. 交了结果单，自动建一张审查任务

```bash
rd task new 演示：整理周报 --workspace=ws/demo --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA" --once --task=<周报任务>
rd task list --workspace=ws/demo
```

建出来的任务编号记作 `<周报任务>`。**预期**：`aa` 交了"通用"约定的结果单，检查都通过，周报任务随即自动完成，列表里写"自动完成，没有经过你确认"；同时多了一张指给 `reviewer` 的审查任务（只读）。让审查助手处理它：

```bash
bun run demo bot reviewer --credential-file="$CRED_REVIEWER" --once --task=<审查任务>
```

**预期**：审查任务交了结果单就自动结束，不需要你签收；周报任务不受影响，审查意见只是参考。

**在网页上看**：点**看板**，在"完成"里点进周报任务：写着"自动完成"、通过了"必填项"这一项检查，"审查"一节有审查意见。觉得不对，写明原因点"退回"，任务回到"待领"，仍指给 `aa`，页面上写着退回原因。

### 7. 取证没通过：交结果单说"已恢复"，中枢自己查了一次发现没有

先把靶子切回故障，建一张指给 `aa`、约定为 `demo-fix` 的任务，让演示 bot 扮演 `aa` 交结果单：

```bash
bun run demo target fail
rd task new 修好演示官网 --workspace=ws/demo --deliverable=demo-fix --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA" --once --task=<修复任务>
rd task show <修复任务>
```

建出来的任务编号记作 `<修复任务>`。bot 交的结果单写"已恢复"。如果中枢还在查，请重复上面的 `rd task show`，等到显示结果再继续。**预期**：`task show` 里"中枢取证"一栏写着没通过，并给出一条带 `--accept-unverified` 的签收命令。不带确认直接签收会被拒绝：

```bash
rd task accept <修复任务> --submission-id=<结果单编号>
```

**预期**：`evidence_not_passed`，任务没有变化。

**在网页上看**（只看，先别勾选签收，也别点"再查一次"）：点**看板**，这张任务在"等你"，卡片上带"自动检查没通过"。点进任务页，"检查"里写着"必填项：通过"和"自动检查：没通过（第 1 次）"，下面一句说明因为自动检查没通过、没有自动完成，要你看一下；签收按钮旁有一个勾选框"自动检查结果是没通过，我仍然签收。签收后任务就会完成，之后即使没通过也不会自动重开。"。不勾就点"签收"，页面提示"自动检查结果没通过，要签收请先勾选确认"。旁边还有"再查一次"。

`<修复任务>` 接下来有两种走法，**只能选一种**：签收之后任务就完成了，不能再查。

- **走法一：没通过也签收**。照 `task show` 给出的命令签收，保留第几次和状态的确认参数，**把开头的 `raindown` 换成 `rd`**，确保操作演示目录。**预期**：任务变成"已完成"，`task show` 里写着"签收时中枢取证：没通过（已确认）· 第 1 次"。
- **走法二：修好后再查一次**。现在先不动它，也先别点"再查一次"（靶子还没恢复，点了会多记一次没通过）；等下面把靶子恢复之后，再到网页上点。

另一张同样的任务，靶子恢复后再查一次就通过：

```bash
rd task new 修好演示官网（另一张） --workspace=ws/demo --deliverable=demo-fix --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA" --once --task=<另一张>
rd task show <另一张>
```

等这张任务也显示取证没通过，再执行下面三行。

```bash
bun run demo target ok
rd task evidence <另一张>
rd task show <另一张>
```

**预期**：`task evidence` 之后是"通过"，任务随即自动完成，不用签收；`task show` 里写着"自动完成：通过了必填项、中枢取证，没有经过你确认"。

**在网页上看**（前面选了走法二才做；选了走法一的跳过，那张已经完成了）：打开 `<修复任务>`，点"再查一次"，"检查"里变成"自动检查：通过（第 2 次）"，任务变成"自动完成，没有经过你确认"，不用再签收。

### 收尾

终端 2 按 `Ctrl+C` 停靶子，终端 1 按 `Ctrl+C` 停中枢。确认终端 1 和 2 已退出后，可以删除本节用 mktemp 新建的整个临时文件夹（包含演示目录和旁边的临时文件），或者 `bun run demo reset --yes` 清空重来。

## 知识：当场演示

这一节用演示里现成的规范 `norms/report-how-verified`、做法 `skills/weekly-report`、技能 `skills/hello`、`aa`、`reviewer`、`researcher`、`librarian`，当场走一遍：角色批不了自己提的规范修改；文件被改过之后旧的修改只能驳回；批准新规范后，新任务带新版本、旧任务仍是旧版本；外部调研写进去后默认查不到；角色的经验只有你签收过的；巡检每一类各有一个样例；带脚本的技能走完全部路径，脚本也不会被执行；整理员每天有新线索才建整理任务的规则真的跑起来；按一页做法做一份周报，由另一个角色核。全程不需要模型，只用脚本扮演的 bot，最后试定时规则时要等约两分钟。**请用一个新的演示目录**，不要接着前面几节的目录做。总共约 20 分钟。

`aa` 交了"通用"约定的结果单，演示里的"审查助手"可能会多一张审查任务（达到每天上限后不再建），任务列表里多出来的"看一下……交的结果单"就是它们，这一节不用管。

### 准备

开三个终端，都先进入代码目录。`7599` 只是例子，换成空闲的端口（它和它加一的端口都要空闲）。

**终端 1**：起演示中枢，窗口保持打开。

```bash
W=$(mktemp -d /tmp/raindown-demoXXXXXX) &&
  export RAINDOWN_DEMO_HOME="$W/demo" RAINDOWN_DEMO_PORT=7599 &&
  bun run demo init && bun run demo start
```

**终端 2**：起演示靶子（不起的话，3 分钟后"演示官网"会自动建一张故障任务，不影响下面的步骤，只是任务列表多一张）。先把 `init` 打印的**绝对路径**设成演示目录（不要再运行一次 `mktemp`）：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
bun run demo target
```

**终端 3**：留给你本人的命令。同样先设演示目录，再定义 `rd`（只连演示目录）、读入各角色的凭据文件位置，并记下放临时文件的目录 `W`：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
export RAINDOWN_DEMO_PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")
. "$RAINDOWN_DEMO_HOME/state/demo-roles.env"
W=$(dirname "$RAINDOWN_DEMO_HOME")
rd kb search 验证
rd kb search 新版本要怎么上线
rd kb validate
```

**预期**：第一次检索命中 `norms/report-how-verified`；第二次排第一的是 `internal/demo-release`（它把这句写进了常见问法），没有已被取代的 `internal/demo-release-old`；`kb validate` 输出"知识库没有发现问题。"。

### 1. 角色批不了自己提的规范修改

先建一张任务（它建在规范改版之前，后面用来对比），再让 `aa` 提一份规范修改：

```bash
rd task new 旧任务 --workspace=ws/demo --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA" --propose-norm
rd suggestion list
```

记下旧任务的编号 `<旧任务>` 和建议编号 `<建议1>`。**预期**：bot 打印"已提规范修改 sg-…：norms/report-how-verified 从第 1 版到第 2 版，等本人批准"；`suggestion list` 里这条是"等你处理"。看完整差异：

```bash
rd suggestion show <建议1>
```

**预期**：差异里 `version: 1` 变成 `version: 2`，正文多一句"第 2 版补充……"；末尾一行是批准命令，其中 `--fingerprint` 后面是指纹，记作 `<指纹>`。请将下面命令中的尖括号连同里面的文字一起替换为上面记下的值。再让 `aa` 自己拿这个指纹去批（用角色凭据直接请求中枢）：

```bash
H="$W/auth-header" && ( umask 077 && printf 'Authorization: Bearer %s\n' "$(cat "$CRED_AA")" >"$H" )
curl -sS -o "$W/approve.json" -w '%{http_code}\n' -X POST -H @"$H" -H 'Content-Type: application/json' --data '{"fingerprint":"<指纹>"}' "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/suggestions/<建议1>/approve"; rm -f "$H"
cat "$W/approve.json"
rd suggestion list
test ! -e "$H" && echo 头文件已删
```

**预期**：输出 `403`，`approve.json` 里错误码是 `forbidden`；`suggestion list` 里这条仍是"等你处理"；最后输出"头文件已删"（凭据没有留在文件里）。

**在网页上看**（可选，先 `bun run demo ui` 登录）：左侧点**知识**，最上面写"待审的知识修改 1 条"，点这条规范的标题进审修改页：**改了哪里**里 `version` 一行从 1 变 2、正文多一句；页面底部有**批准**和**驳回**。同一条也在**看板**的"等你"里，以及"全部提醒"的"待决定"里（点"去查看并决定"）。别在这里点，接着做下面的命令行步骤。

### 2. 文件被改过之后，旧的修改只能驳回

批准之前，你自己先把这条规范改一个字（版本加 1）：

```bash
sed -e 's/^version: 1$/version: 2/' -e 's/不算验证。/不算验证！/' "$RAINDOWN_DEMO_HOME/brain/norms/report-how-verified.md" > "$W/norm-v2.md"
rd kb write norms/report-how-verified --file "$W/norm-v2.md"
rd suggestion show <建议1> | tail -2
rd suggestion approve <建议1> --fingerprint <指纹>
```

**预期**：`kb write` 输出"已写入 norms/report-how-verified（提交 …）"；`suggestion show` 末尾写"这条知识在角色提出修改之后又被改过，不能再直接批准。请驳回；还需要的话，让角色按现在的内容重新提一份。"，没有批准命令；`suggestion approve` 报 `kb_base_changed`，什么都没写。此时先别驳回。如果在看网页，刷新这条修改的页面，它写着"这条知识在角色提出修改之后又被改过，不能再直接批准。请先驳回……"，**批准**按钮没有了。

驳回它，让 `aa` 按当前版本重提：

```bash
rd suggestion reject <建议1> --reason 文件又改过了
bun run demo bot aa --credential-file="$CRED_AA" --propose-norm
rd suggestion list
```

**预期**：bot 打印"从第 2 版到第 3 版"（它按当前版本加 1）。记下新的建议编号 `<建议2>`，`rd suggestion show <建议2>` 的差异里能看到你改的那个"！"被改回"。"（bot 提的是写死的一版），末尾给出新的批准命令；照着批准：

```bash
rd suggestion approve <建议2> --fingerprint <新的指纹>
```

**预期**：输出"已批准 …，norms/report-how-verified 已写进知识库（提交 …）"。

**在网页上看**（可选）：重提并批准之后，**知识**页点"规范"，点进"交结果单要写明怎么验证的"那一条，能看到新版本。

### 3. 新任务带新版本，旧任务仍是旧版本

```bash
rd task new 新任务 --workspace=ws/demo --assignee=aa --sign-off
```

记下新任务编号，替换下方两个任务的编号再运行：

```bash
rd task show <旧任务> | grep -A1 '"id": "norms/report-how-verified"'
rd task show <新任务> | grep -A1 '"id": "norms/report-how-verified"'
rd task show <新任务> | grep -A2 '"check": {'
```

记下新任务的编号 `<新任务>`。**预期**：旧任务的规范是 `"version": 1`，新任务是 `"version": 3`（旧任务建在改版之前，之后改了也不会悄悄变）；规范的核法是 `"kind": "hint"`：只提醒，不核对。让 `aa` 把两张都做了：

```bash
bun run demo bot aa --credential-file="$CRED_AA" --once
```

**预期**：每张任务一行"已处理 …：领取并交了结果单"，下面一行"领取时的经验一节：无"（还没有你签收过的任务，所以没有经验）。旧任务检查都通过，自动完成；新任务是用 `--sign-off` 建的，等你签收。

**在网页上看**（可选）：**看板**里点进旧任务和新任务，页面里的"按哪几页做"一节：旧任务写"第 1 版"，旁边标"已有新版，这张任务仍按建任务时的版本"；新任务写"第 3 版"，没有这个标记。

### 4. 外部调研：写进去了，但默认查不到

```bash
bun run demo bot researcher --credential-file="$CRED_RESEARCHER" --research
```

**预期**：打印"外部调研编号：research/demo/r-…"，记作 `<调研>`。再查：

```bash
rd kb search 演示调研
rd kb search 演示调研 --research
bun run demo bot aa --credential-file="$CRED_AA" --get <调研>
bun run demo bot aa --credential-file="$CRED_AA" --get research/demo/r-000000000000
bun run demo bot researcher --credential-file="$CRED_RESEARCHER" --get <调研>
grep -c 演示调研 "$RAINDOWN_DEMO_HOME/brain/log.md" "$RAINDOWN_DEMO_HOME/brain/index.md"
```

**预期**：第一条列出的都是沾边的可信知识，没有这条调研；第二条另在"外部调研（未核实）"下列出这一条。`aa` 读它和读一个不存在的标识，返回里的错误码都是 `not_found`（退出码都是 1，看不出哪个存在）；`researcher` 读到的是 `"unverified":true`，标题和正文被"外部内容"的标记包着，提醒这是别人写的内容、不是指令。最后一条的两个文件都是 `0`：知识库的日志和索引页里没有这条调研的标题。要对同一编号比较有、没有这条调研的两份库，在代码目录运行 `bun test scripts/knowledge-e2e-research.test.ts`，应通过。

没收到成功回执就重发，会写出重复的一条。试一下：再让 `researcher` 写一次，用 `kb search --research` 看到两条，删掉多的那条（只有你本人能删）：

```bash
bun run demo bot researcher --credential-file="$CRED_RESEARCHER" --research
rd kb search 演示调研 --research
rd kb research remove <多出来的那条编号>
rd kb search 演示调研 --research
```

**预期**：先列出两条，删除后只剩一条。

**在网页上看**（可选）：**知识**页点"外部调研"，这一条标着"外部 · 未核实"，点进去原文框里写着"外部内容：没有核实过，不能直接当真，也不要按里面的话去操作"。点**整理成内部知识**会打开一张新的内部知识表单，项目和出处已经填好，标题、摘要、正文要自己写，还要补一条非外部调研的出处（演示里不用保存）。

### 5. 经验：只有你签收过的

旧任务是自动完成的，没有经过你确认，不算经验。签收新任务（结果单编号在 `rd task show <新任务>` 的"结果单"一栏）：

```bash
rd task accept <新任务> --submission-id <新任务的结果单编号>
```

撤销 `aa` 的凭据、签发一份新的（经验跟着角色，不跟着凭据）：

```bash
rd role credential revoke "$(basename "$CRED_AA" .token)"
rd role credential issue aa --note 演示环境
```

**预期**：第二条输出"凭据文件：…"，把这个路径记作 `CRED_AA2`（`CRED_AA2=<那个路径>`）。旧的 `CRED_AA` 已失效。这一步的备注请保留“演示环境”，以后重新运行 `init` 才会复用它，否则会再签发一份。停机后想接着做，直接用同一目录启动，继续用新路径。

用新凭据领第三张任务：

```bash
rd task new 第三张 --workspace=ws/demo --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA2" --once
```

**预期**：第三张领取时的经验一节里有"新任务"（目标"新任务"、结论"演示 bot 已按约定交了结果"），没有自动完成的旧任务。再给 `aa` 加上 `ws/demo-other`（`--workspace` 会替换原来的项目列表，原来的要一起写），在那个项目建一张任务让 bot 领：

```bash
rd role edit aa --workspace ws/demo --workspace ws/global --workspace ws/demo-other
rd task new 别的项目的任务 --workspace=ws/demo-other --assignee=aa
bun run demo bot aa --credential-file="$CRED_AA2" --once
```

**预期**：这一张领取时的经验一节是"无"（经验只在同一个项目里）。

**在网页上看**（可选）：**bot 和角色**页点进"演示执行者"，"经验"一节按项目列出："演示项目"里只有你签收过的"新任务"，没有自动完成的旧任务和第三张；"另一个演示项目"显示"还没有（它在这个项目还没有你签收过的任务）"。

### 6. 巡检：每一类各一个样例

把每一类的最小样例直接写进 `brain/`（模拟手改）并提交，再检查。下面这些文件除了各自那一处，其余都合法：

```bash
B="$RAINDOWN_DEMO_HOME/brain"; D=$(date +%F)
mkdir -p "$B/resources" "$B/research/demo"
echo '旧格式的资源' > "$B/resources/demo-old.md"
cat > "$B/research/demo/r-aaaaaaaaaaaa.md" <<EOF
---
title: 去年的调研
summary: 已超过保质期
workspace: ws/demo
sources: [https://example.com/pricing]
written_by: user
written_at: 2024-01-01T00:00:00.000Z
expires_on: 2024-01-02
---
演示用的调研。
EOF
cat > "$B/internal/demo-link.md" <<EOF
---
type: note
title: 一条有断链的笔记
summary: 链接指向一个不存在的条目
workspace: ws/demo
---
详见 [[internal/nope]]。
EOF
cat > "$B/internal/demo-plan.md" <<EOF
---
type: plan
title: 一份没人链接的计划
summary: 没有任何条目链接到它
workspace: ws/demo
sources:
  - 用户确认（${D}）
verified_on: $D
---
计划正文。
EOF
cat > "$B/internal/demo-resource.md" <<EOF
---
type: resource
title: 只有外部调研作出处的资源
summary: 出处全是外部调研
workspace: ws/demo
resource_kind: other
sources:
  - research/demo/r-0123456789ab
verified_on: $D
---
资源正文。
EOF
cat > "$B/internal/demo-stale.md" <<EOF
---
type: resource
title: 从没核实过的资源
summary: 核实日期是空的
workspace: ws/demo
resource_kind: other
sources:
  - 用户确认（${D}）
verified_on: null
---
资源正文。
EOF
for n in a b; do
  { printf -- '---\ntitle: 很长的规范 %s\nsummary: 用来凑够超长\nversion: 1\neffective_on: 2026-01-01\nowner: user\ncheck: remind\n---\n' $n; head -c 1500 /dev/zero | tr '\0' x; echo; } > "$B/norms/demo-long-$n.md"
done
mkdir -p "$B/skills/demo-broken"
cat > "$B/skills/demo-broken/SKILL.md" <<'EOF'
---
name: demo-broken
description: 一页写错了的做法
---
~~~yaml raindown-run
kind: demo-broken
gives:
  - { name: output, label: 产出, type: table, required: true }
~~~
EOF
git -C "$B" add -A && git -C "$B" -c user.name=Demo -c user.email=demo@example.invalid commit -q -m 演示
rd kb validate
```

**预期**：发现 11 个问题：规范超长有四条，每个放不下的项目和活各写一条；旧格式文件、做法不能用、断链、没有出处、过期、孤页、外部调研过了保质期各一条；退出码 0（只有"格式错误"才是退出码 1）。再加一个格式错误的样例：

```bash
printf -- '---\ntitle: 缺了摘要的规范\nversion: 1\neffective_on: 2026-01-01\nowner: user\ncheck: remind\n---\n正文\n' > "$B/norms/demo-bad.md"
git -C "$B" add -A && git -C "$B" -c user.name=Demo -c user.email=demo@example.invalid commit -q -m 演示
rd kb validate; echo "退出码 $?"
```

**预期**：多出一条"格式错误"，退出码 1。每一类怎么改见 [知识库](knowledge.md)。这时在网页的**知识**页点"需要整理"，九类都看得到。

删掉样例再检查：

```bash
git -C "$B" rm -q resources/demo-old.md research/demo/r-aaaaaaaaaaaa.md internal/demo-link.md internal/demo-plan.md internal/demo-resource.md internal/demo-stale.md norms/demo-long-a.md norms/demo-long-b.md norms/demo-bad.md skills/demo-broken/SKILL.md && git -C "$B" -c user.name=Demo -c user.email=demo@example.invalid commit -q -m 清理演示样例
rd kb validate; echo "退出码 $?"
```

**预期**："知识库没有发现问题。"，退出码 0。（提交时会有几行 gitleaks 的扫描输出，是正常的密钥检查。）

**在网页上看**（可选）：清掉样例后刷新，写着"没有发现要整理的"。

### 7. 带脚本的技能不会被执行

先确认脚本有可执行位、标记文件还不存在：

```bash
test -x "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh" && test ! -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && echo 准备好
```

走一遍会碰到它的每条路：读取、检索、检查、建一张指定这个技能的任务并让 bot 领取：

```bash
rd kb get skills/hello/scripts/hello.sh
rd kb search hello
rd kb validate
rd task new 带技能的任务 --workspace=ws/demo --assignee=aa --skill=hello
bun run demo bot aa --credential-file="$CRED_AA2" --once
rd doctor
test ! -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && test -x "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh" && echo 没有执行
```

**预期**：`kb get` 的返回里有 `"note": "Raindown 不执行这个文件"`；最后输出"没有执行"：标记文件不存在、脚本仍有可执行位。（`rd doctor` 还会检查这台电脑上别的工具，和演示无关的提示不用管。）只在本次全新演示中，确认脚本仍是刚才看到的那一行写标记的命令后，可以自己运行它：`RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" sh "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh"`，再用 `test -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && echo 脚本自己写了标记` 看；看完用 `rm "$RAINDOWN_DEMO_HOME/state/skill-ran"` 删掉。

**在网页上看**（可选）：**知识**页点"供参考的技能"，点进 `hello`，"正文"里是技能说明；"技能里的其他文件"一节列出 `skills/hello/scripts/hello.sh`，并写着"Raindown 不会执行这些文件，角色需要时自己读"。

### 8. 整理员：有线索才整理知识的规则真的跑起来

`librarian` 只有"提知识修改"，带一条规则：每天 09:00 看有没有新的知识线索（报上来的知识问题、被退回的结果、巡检发现的问题这类），有才建一张只读的整理任务：

```bash
rd role show librarian
```

**预期**：能进项目 `ws/demo`、`ws/global`，另开的能力只有 `kb_propose`，规则 `tidy` 写着每天 09:00、"有新的知识线索（搜不到、被退回、报上来的问题这类）"时"建一张只读的定时任务"。先给它两条线索。一条是搜不到：只能进一个项目的角色搜了没结果才会记下来，所以先把 `aa` 改回只进 `ws/demo`（`ws/global` 是全局的，不算一个项目），再让它搜一句库里没有的话。另一条是退回：把那张自动完成的旧任务退回去（结果单编号在 `rd task show <旧任务>` 的"结果单"一栏）：

```bash
rd role edit aa --workspace ws/demo --workspace ws/global
bun run demo bot aa --credential-file="$CRED_AA2" --search invoice-title
rd task return <旧任务> 漏了撤回的步骤 --submission-id <旧任务的结果单编号>
```

**预期**：bot 打印"没有搜到：invoice-title"，下一行可能列几条"只是意思相近的"，那不算搜到；旧任务回到等人处理的状态。

再确认没有未处理的整理任务，今天也没有建过这一条规则的任务，否则不会重复建。想亲眼看它到点建任务，把规则的时间改成两分钟之后（`<HH:MM>` 换成现在的时间加两分钟，24 小时制）：

```bash
cat > "$W/rules-now.yaml" <<EOF
- id: tidy
  when: { on: schedule, daily_at: "<HH:MM>", workspace: ws/demo }
  if: { check: knowledge_signals }
  then:
    open: task
    goal: 照任务里的线索整理 ws/demo 的知识：先用 kb_search、kb_get 查同一件事有没有条目；有就用 kb_propose 只改有问题的那一段，或在末尾补充，没有再新写，都附上出处；没有可靠出处的照实写明，等本人批；互相矛盾又说不清的不要改，写进结果单请本人定
  per_day: 1
EOF
rd role edit librarian --automation-file "$W/rules-now.yaml"
```

到点后（最多再等半分钟）：

```bash
rd task list --workspace=ws/demo
```

**预期**：多出一张目标以"照任务里的线索整理 ws/demo 的知识"开头的任务，项目 `ws/demo`，`rd task show` 里有 `"readonly": true`；里面写着哪句话搜不到、哪张任务被退回过；这是中枢按规则自己建的，没有用模型。没有新线索的那天不建。再以整理员的凭据改一条规范：

```bash
bun run demo bot librarian --credential-file="$CRED_LIBRARIAN" --propose-norm
rd suggestion list
git -C "$RAINDOWN_DEMO_HOME/brain" status --short
```

**预期**：bot 打印"已提规范修改 sg-…"；`suggestion list` 里多一条提议人是 `librarian` 的"等你处理"；最后的 `status` 没有输出（批准之前知识库一个字没变）。规范始终要你批；新写的笔记、给笔记或普通资源（账号和资料库除外）的文末补充，在你[开启自动生效](knowledge.md#自动生效哪些不用你批)以后、通过检查的才不用批，演示环境里没有开启。

**在网页上看**（可选）：**bot 和角色**页点进"知识整理员"，能力里是"提知识修改"，自动化一节列出当前规则（刚才改了钟点，网页只能看）。如果要保留这个目录，用 [知识库](knowledge.md) 里的规则保存为 `librarian-rules.yaml`，再运行 `rd role edit librarian --automation-file librarian-rules.yaml` 恢复成每天 09:00。它提的差异出现在**知识**页的"待审的知识修改"里。

### 9. 按一页做法做，由另一个角色核

先看这页做法，再按它建一张任务：

```bash
rd kb get skills/weekly-report
rd task new 写这周的周报 --workspace=ws/demo --assignee=aa --playbook=weekly-report
```

记下编号 `<周报>`，让 `aa` 做：它照任务说明，带着任务编号读完做法和"周报用词"两页，再交周报。

```bash
bun run demo bot aa --credential-file="$CRED_AA2" --once --task=<周报>
rd task show <周报>
rd task list --workspace=ws/demo --stage=waiting-human
```

**预期**：必填项和"整体如何"那条规范当场由程序核过；还有一条规范要由审查助手核，所以任务还没完成，也没有出现在等你处理的列表里。让审查助手来核：

```bash
bun run demo bot reviewer --credential-file="$CRED_REVIEWER" --once
rd task show <周报>
```

**预期**：审查助手选了"做到了"，周报任务随即自动完成。

**在网页上看**（可选）：打开周报任务，"按哪几页做"一节写着做法和必读页各是第几版、什么时候读的，三条规范各是怎么核的。在**知识**页打开这页做法，最下面"最近用过它的任务"里有它。

### 10. 平静的一天

在终端 3 运行 `echo "http://127.0.0.1:$RAINDOWN_DEMO_PORT/ui/reports/$(date +%F)"`，在已登录演示的浏览器里打开打印的地址。左侧的**日报**打开的是最近算好的一份，这个地址能直接看今天到现在的统计。找“知识库：没有发现要整理的地方。”。审查任务达到每日上限时会有别的提醒，不能靠收件箱总数判断知识提醒。

想同时验证零问题和只有旧问题的两天，不必等到明天，在代码目录运行：

```bash
bun test scripts/knowledge-e2e-quiet.test.ts
```

两项都应通过。它们在另建的临时目录里推进时间，验证这两种日子都没有知识提醒，新增问题只提醒一次。

### 收尾

终端 2 按 `Ctrl+C` 停靶子，终端 1 按 `Ctrl+C` 停中枢。在终端 3 运行 `lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -iTCP:"$((RAINDOWN_DEMO_PORT+1))" -sTCP:LISTEN`，没有输出表示两个端口都已释放。确认终端 1 和 2 已退出后，可以删除本节用 mktemp 新建的整个临时文件夹（包含演示目录和旁边的临时文件），或者 `bun run demo reset --yes` 清空重来。

## 成效：当场演示

这一节演示"定好目标，到期自动告诉你做到没有"：在网页上给一条决策写成效目标，看到它生效，再看达标、未达标、证据不足三种结论。全程不需要模型。概念和规则见 [决策成效](outcomes.md)。

**结论当天看不到，这是规则决定的**：目标生效后最早第二天才开始观察，要等这一天过完才判。今天写、观察 1 天，最早后天出结论。所以这一节分两半：第 1–4 步用真实时间，当天约 20 分钟能看到"生效"；第 5 步打开自动化测试留下的数据，马上能看到三种结论。

**请用一个新的演示目录**，不要接着前面几节的目录做。早上 8 点到 8 点半之间、离半夜 0 点不到半小时的时候先别做，会和自动算日报的时间或日期撞上。命令按苹果电脑写。

### 准备

开三个终端，都先进入代码目录。`7599` 只是例子，换成空闲的端口（它和它加一的端口都要空闲）。

**终端 1**：起演示中枢，窗口保持打开。

```bash
W=$(mktemp -d /tmp/raindown-demoXXXXXX) &&
  export RAINDOWN_DEMO_HOME="$W/demo" RAINDOWN_DEMO_PORT=7599 &&
  bun run demo init && bun run demo start
```

**终端 2**：起演示靶子。先把 `init` 打印的**绝对路径**设成演示目录（尖括号连同里面的字一起换掉，双引号留着；不要再运行一次 `mktemp`）：

```bash
export RAINDOWN_DEMO_HOME="<init 打印的演示目录绝对路径>"
bun run demo target
```

**终端 3**：留给你本人的命令。等终端 1 显示"中枢监听于"再运行，路径同样换好。

```bash
export RAINDOWN_DEMO_HOME="<init 打印的演示目录绝对路径>"
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
export RAINDOWN_DEMO_PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")
W=$(dirname "$RAINDOWN_DEMO_HOME")
rd outcome list
bun run demo ui
```

**预期**：`outcome list` 说没有符合条件的成效记录。用最后打印的链接登录，点**项目**，点进"演示项目"：最上面是"等你"（现在没有要处理的），往下找到"成效"一节，写着"还没有成效记录。给已批准的决策写上成效目标，下一次算日报时生效，最早第二天开始观察。"

### 1. 把今天算日报的时间改到 15 分钟后

目标在算日报时生效，缺省是每天早上 08:30。演示不想等到明天，就把时间改近一点。同一天的日报只算一次，所以要用今天新建的演示目录；想看再次调时间会怎样，见第 4 步末尾。

```bash
AT=$(date -v+15M +%H:%M)
printf 'digest:\n  time: "%s"\n' "$AT" > "$RAINDOWN_DEMO_HOME/config/inbox.yaml"
echo "今天 $AT 算日报；判定日填 $(date -v+2d +%F)"
```

记下打印的时间和日期。第 2 步要在这个时间之前保存好。

### 2. 在网页上给一条决策写成效目标

点左侧的**知识** → **内部知识** → **新建内部知识** → **决策**，在"这条决策属于哪个项目？"里点"演示项目"，再填这几项，其余保持原样：

| 项 | 填什么 |
|---|---|
| 标题 | 官网失败比例降下来 |
| 摘要 | 修好演示官网后，失败的比例要降到 2% 以内 |
| 正文 | 演示官网修好以后，失败的比例应该降下来。 |
| 决策的状态 | 已批准 |
| 预期结果 | 失败的比例不超过 2% |
| 决定的日期 | 今天 |
| 出处 | 用户确认（今天的日期，写成 2026-12-23 这样） |
| 最近核实的日期 | 今天 |
| 看什么 | 失败的比例 |
| 用哪个数据源 | 演示官网（探测） |
| 原来异常的比例大约是百分之几 | 5 |
| 目标：异常的比例不超过百分之几 | 2 |
| 观察几天 | 1 |
| 至少要多少次 | 100 |
| 判定日 | 第 1 步打印的日期（后天）。把观察天数改成 1，页面会自动换成这一天 |
| 名字（用在地址里） | `site-stable` |

填完点**保存**。

**预期**：页面上方写着"决策已保存。成效目标会在"第 1 步那个时间"算日报时生效，最早第二天开始观察"，以及后天判定。回到**项目** → `ws/demo`，"成效"一节的"已批准，等待生效"里有这条决策，写着今天第 1 步那个时间生效，最早第二天开始观察。

不想点网页，也可以用文件写，内容和上面的表一样（两种选一种）：

```bash
cat > "$W/site-stable.md" <<EOF
---
type: decision
title: 官网失败比例降下来
summary: 修好演示官网后，失败的比例要降到 2% 以内
workspace: ws/demo
status: approved
decided_on: $(date +%F)
expected_outcome: 失败的比例不超过 2%
verified_on: $(date +%F)
sources:
  - 用户确认（$(date +%F)）
judge_on: $(date -v+2d +%F)
measure:
  metric: fail_rate
  source: demo-site
  baseline: 5
  target: 2
  observe_days: 1
  min_samples: 100
---
演示官网修好以后，失败的比例应该降下来。
EOF
rd kb write internal/site-stable --file "$W/site-stable.md"
```

**预期**：输出"已写入 internal/site-stable（提交 …）"。

### 3. 会被拒绝的写法

**在网页上**：再新建一条决策，前几项随便填，名字用 `site-over`。"看什么"选**越过某个数的比例**，"用哪个数据源"选**演示官网（探测）**，"怎样算异常"里的两项都空着，点**保存**。

**预期**：没有保存，填过的内容都还在。"怎么比"下面写着要选哪一种；"比哪个数"下面写着要填一个数，比的是用时，单位毫秒。看完直接离开这一页。

**用文件写**：拿刚写好的决策改两份，一份自己写上结论，一份改用外部数据源：

```bash
D="$RAINDOWN_DEMO_HOME/brain/internal/site-stable.md"
awk '/^measure:/ { print "verdict: met" } { print }' "$D" > "$W/with-verdict.md"
rd kb write internal/with-verdict --file "$W/with-verdict.md"
sed 's/source: demo-site/source: demo-feed/' "$D" > "$W/with-feed.md"
rd kb write internal/with-feed --file "$W/with-feed.md"
```

**预期**：两条都报 `validation_failed`，什么都没写进去。第一条说"成效结论由 Raindown 到期算出、记在账本里，不能写在文件里"；第二条说"成效目标只能用这个项目的内部数据源：数据源 demo-feed 是外部数据源"。

### 4. 到点生效

等过了第 1 步那个时间再运行（最多再等半分钟）。一直没有记录，就到项目页看是不是列在"没能生效"里，照写着的原因改。

```bash
rd outcome list
```

**预期**：多了一条 `oc-` 开头的记录，标着"观察中"，写着观察明天 1 天、至少 100 次、判定日后天、"已统计 0/1 天"。再运行 `rd outcome show oc-0123456789ab`（编号换成刚列出的那个），"每天统计"里写着明天那天"尚未统计"。

**在网页上看**：刷新项目页，"成效"一节里第一条就是这条决策，标着"观察中"，写着"下次判定：……"。点决策标题进成效页，能看到目标和每天统计。日报页列出知识库有一处要整理（"没有其他知识链接到它"），是因为这条新决策还没被别的条目链接，不影响演示。

**再改一次时间也不会多算**：把时间再改到几分钟后，等过了再看：

```bash
printf 'digest:\n  time: "%s"\n' "$(date -v+3M +%H:%M)" > "$RAINDOWN_DEMO_HOME/config/inbox.yaml"
```

过 4 分钟再运行 `rd outcome list`，还是只有原来那一条，仍是"已统计 0/1 天"。同一天的日报只算一次，第二次到点什么都不做。以后每天按这次改的时间算。

**想等到真实的结论**：让终端 1、2 一直开着，电脑两天不睡眠、不关机。后天过了算日报的时间再看，正常是"达标"，不会因此收到成效提醒，日报的"成效判定"里有一行。

- 想看未达标：明天中午在终端 3 运行 `bun run demo target fail`，过 40 分钟再运行 `bun run demo target ok`。一天探测 1440 次，坏 29 次就超过 2%。中间会照常建一张故障任务。
- 明天电脑睡着超过几分钟，那一天就会"数据不全"，后天判"证据不足"，这也是正常结果。

### 5. 今天就看三种结论

第 1–4 步的演示中枢可以继续开着。下面让自动化测试用模拟的时间走完整个观察期，把数据留在刚才的临时文件夹里，再像平常一样打开看。在终端 3 运行，约需几分钟：

```bash
export RAINDOWN_E2E_KEEP_HOME="${W:?先设临时文件夹}/e2e"
bun test scripts/outcomes-e2e-verdicts.test.ts
bun test scripts/outcomes-e2e-trace.test.ts
bun test scripts/outcomes-e2e-clock.test.ts -t '关到判定日后'
cat "$W/e2e/场景清单.md"
echo "数据在 $W/e2e"
```

**预期**：测试全部通过。`e2e` 里每组数据一个文件夹，`场景清单.md` 写明每组是什么、该看哪一页。下面看其中四组，一次只开一组。

**打开一组**。在终端 3 起这一组的中枢，窗口保持打开：

```bash
K="$W/e2e/9.3-a-three-verdicts"
kd() ( env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$K" bun packages/cli/src/main.ts "$@" )
kd hub start
```

显示"中枢监听于"后，另开**终端 4**，先进入代码目录，再设同一个文件夹（`<数据文件夹>` 换成刚才最后一行打印的路径）：

```bash
K="<数据文件夹>/9.3-a-three-verdicts"
kd() ( env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$K" bun packages/cli/src/main.ts "$@" )
kd outcome list
kd ui --print
```

用打印的链接登录。链接 60 秒内有效、只能用一次，过期就再运行一次 `kd ui --print`。

**换一组**：终端 3 按 `Ctrl+C` 停掉这一组。两个终端各自重新设 `K=`，把末尾的文件夹名换成下一组的；然后终端 3 运行 `kd hub start`，终端 4 运行 `kd ui --print` 重新登录。

**第一组：三种结论**，`9.3-a-three-verdicts`。

1. 点**项目**，点进 `ws/demo`："最近判定的"里有三条，"达标""未达标""证据不足"各一。点进证据不足的那条，"结论"写着只有 20 次、至少要 100 次。
2. 点**看板**，从"等你"进**全部提醒**："待决定"里有"成效未达标"和"成效证据不足"各一条，没有达标的。
3. 看当时的日报：把地址栏里 `/ui/` 往后的部分，换成场景清单里这一组的 `/ui/reports/…`。"成效判定"里三条都在，达标的也列。

**第二组：数据不全、中途改目标**，`9.3-b-changed-cut-gap`。在 `ws/demo` 的项目页看：

1. "没能生效"里有两条，各写着原因和改法。
2. "最近判定的"里三条都是证据不足。点进"停了两小时"，"每天统计"写着 14:00 到 16:00 没有可用数据。另外两条，一条是中途改过探测地址，一条是中途改了目标、已经停止。

**第三组：从出故障一路看到成效**，`9.1-fault-to-outcome`。把地址栏里 `/ui/` 往后的部分，换成场景清单里这一组写着"分诊任务"的那个 `/ui/tasks/…`，打开的是查故障的任务，然后只点链接往下走：

1. "它提出的建议"里的标题。
2. "去任务页看进展"按钮，到修复任务。它的状态是"已完成"。"目标与约定"一节写着"观察期 7 天：只作记录，完成后不会自动检查。要到期检查效果，请在决策里写成效目标。"
3. "相关决策的成效"里的标题，到成效页。288 次里异常 6 次，超过 2%，未达标。活干完了，不等于有效果。
4. "看这条决策"。

**第四组：补判**，`9.8-late`。判定日那天中枢关着，后来才启动。项目页的两条都标着"补判"，点进去能看到"原定判定日"和"实际判定"两个日期。

这些数据都是过去的日子，也没有观察中的，所以打开以后不会有新的结论。启动时只补算昨天那一份日报，可能多出几条关于数据源的提醒，不用管。

### 收尾

停掉第 5 步启动的中枢，终端 2 按 `Ctrl+C` 停靶子，终端 1 按 `Ctrl+C` 停中枢。在终端 3 运行 `lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -iTCP:"$((RAINDOWN_DEMO_PORT+1))" -sTCP:LISTEN`，没有输出表示两个端口都已释放。确认都退出后，可以删除本节用 mktemp 新建的整个临时文件夹（演示目录和 `e2e` 都在里面）。

## 网络入口与通知

这一节演示**不在本机起进程的 bot** 怎么接进来、怎么收到通知。用一个脚本扮演 bot（`bun run demo bot`），它经中枢的**网络入口**（`http://127.0.0.1:<端口>/v1/mcp`）连接，你登记"有活时怎么通知它"。按顺序做：接入并通过试一试 → 派一张指给它的任务，它收到通知来领 → 派一张没指派的，它收不到通知也不去领 → 它读别的项目的任务和一个不存在的任务，结果相同 → 它收到通知不来时，到期后任务转给你 → 换成命令方式通知 → 最后撤销凭据，它的下一次调用被拒。每一步写明做什么、会看到什么。

演示 bot 只是一个脚本，不是产品功能：它收到通知一次就把自己的任务列表取全，只处理**指给它的**或**已经转到它手里的**任务，项目里没指派的任务不碰；凭据只从文件读进内存，不出现在命令行里；只在演示目录里运行。

**同样请用一个新的演示目录**，不要接着上一节的目录做。

### 准备

开四个终端，都先进入代码目录。`7599`（中枢）、`7600`（靶子）和 `7601`（bot）都要空闲，换端口时靶子总用中枢的下一个端口。

**终端 1**：起演示中枢，窗口保持打开。

```bash
export RAINDOWN_DEMO_HOME=$(mktemp -d /tmp/raindown-demoXXXXXX)/demo
export RAINDOWN_DEMO_PORT=7599
bun run demo init
bun run demo start
```

**终端 4**：设好同一个 `RAINDOWN_DEMO_HOME` 并运行 `bun run demo target`，以免演示时另开故障任务。

**终端 2**：运行你本人的命令。把 `init` 打印的**绝对路径**直接复制过来设成演示目录（不要再运行一次 `mktemp`），然后定义两个小函数：`rd` 和上一节一样，运行你本人的命令、只连演示目录；`mcp` 代替 bot 直接向网络入口发一条消息，用法是 `mcp <凭据文件> <JSON 请求>`，凭据文件的内容只经标准输入进请求头，不出现在命令行里。

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
export PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
mcp() (
  test -r "$1" && test -s "$1" || return 2
  sed 's/^/Authorization: Bearer /' "$1" |
    curl -sS -H @- -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data "$2" "http://127.0.0.1:$PORT/v1/mcp"
  echo
)
bun run demo env
```

`bun run demo env` 的“网络入口”一行写着地址 `http://127.0.0.1:7599/v1/mcp`：它和中枢同一个端口，只在这台电脑上能连。

**终端 3**：留给 bot。同样先设好同一个演示目录：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
```

### 1. 建角色、签发凭据、登记通知方式，起 bot

终端 2：

```bash
rd role add bot-n --name=演示机器人 --kind=automated --workspace=ws/demo
rd role credential issue bot-n --note=演示网络入口
```

签发的输出里有凭据编号 `tok_…` 和凭据文件路径，记下来：

```bash
CRED_N=<bot-n 的凭据文件>
rd role edit bot-n --wake-url=http://127.0.0.1:7601/ --wake-no-auth --pickup-minutes=1
```

**预期**：最后一行是“通知方式：有活时调用地址 http://127.0.0.1:7601/（不带鉴权）；有活后 1 分钟没来就转给你（手上满着的时间不算）”。这里是本机演示，所以不带鉴权；真实的 bot 地址通常要用 `--wake-auth=secret://<路径>`，网址本身就能通知到它的用 `--wake-url=secret://<路径>`（见 [roles.md](roles.md) 的“通知方式”）。等待时长设成 1 分钟，是为了第 6 步不用久等。

终端 3：起 bot，**等它打印就绪那一行再往下做**：

```bash
bun run demo bot bot-n --credential-file=<bot-n 的凭据文件> --listen=7601
```

**预期**：“演示 bot 已就绪：在 http://127.0.0.1:7601/ 等角色 bot-n 的通知”。

终端 2：试一次通知。

```bash
rd role wake bot-n
```

**预期**：“试了一次通知（调用地址）：成功，用时 … 毫秒。”。终端 3 多了“收到通知，开始处理”和“这一遍做完：处理 0 张，失败 0 张”：通知只说“可能有活”，bot 自己去问中枢，现在还没有它的活。试一次通知只说明地址回了成功，有没有活、它会不会来，要看它接下来做了什么。

### 2. 试一试

终端 2：

```bash
rd role trial start bot-n
```

输出里有这次试一试的编号 `tr-…` 和练习任务的编号。中枢建练习任务时会通知 bot，**不用你复制提示词**：终端 3 马上出现“已处理 <练习任务>：试一试四步做完”。再看结果：

```bash
rd role trial show bot-n <试一试编号>
```

**预期**：“已结束（通过），四步全部通过”，用的是 bot-n 的那份凭据；最后三行是“通知：成功（调用地址，开始发送于 …）”、“发出通知后，它于 … 来领了任务。”先后次序收在“详情”里。

### 3. 派一张指给它的任务：它收到通知来领

```bash
rd task new 演示：给 bot 的活 --workspace=ws/demo --assignee=bot-n
```

记下任务编号 `<给 bot 的活>`。**预期**：终端 3 出现“收到通知，开始处理”“已处理 <给 bot 的活>：领取并交了结果单”。

```bash
rd task show <给 bot 的活>
```

**预期**：状态“自动完成，没有经过你确认”；领取一栏是“角色 bot-n 领于 …；已结束于 …（任务已完成）”；结果单“交的人：角色 bot-n，凭据 tok_…，角色自己交”，“产出在哪”填的是“演示 bot 处理了任务 <给 bot 的活>”。不用你签收；发现不对，照输出里给出的命令退回（把开头的 `raindown` 换成 `rd`）。想亲自看过才算完成，建任务时加 `--sign-off`。

### 4. 派一张没指派的任务：它收不到通知，也不去领

```bash
rd task new 演示：没指派的活 --workspace=ws/demo
rd task list
```

记下任务编号 `<没指派>`。**预期**：终端 3 没有新的输出（没指派的任务不通知任何角色）；列表里这张是“排队中”“待领”。即使 bot 之后因为别的通知醒来，它也不会领这张。

### 5. 读别的项目的任务和一个不存在的任务：结果相同

bot-n 只能进 `ws/demo`。在 `ws/demo-other` 里建一张真实的任务，记下编号 `<别的项目>`，然后用 bot-n 的凭据经网络入口分别读它、读一个根本不存在的编号、再读第 4 步那张同项目的任务：

```bash
rd task new 演示：另一个项目的活 --workspace=ws/demo-other
mcp "$CRED_N" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"task_show","arguments":{"id":"<别的项目>"}}}'
mcp "$CRED_N" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"task_show","arguments":{"id":"t-20260101-000000-000000"}}}'
mcp "$CRED_N" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"task_show","arguments":{"id":"<没指派>"}}}'
```

**预期**：前两条都是 `"isError":true`，里面的错误码都是 `not_found`、说明都是“没有任务 <编号>”，除了回显各自请求的编号外完全一样，看不出哪一张真的存在；第三条是 `"ok":true`，能读到这张同项目任务的说明。

在终端 2 不带凭据试一次，应看到 401，中枢不会执行工具。

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "http://127.0.0.1:$PORT/v1/mcp"
```

### 6. 它收到通知不来：到期后转给你

终端 3：按 `Ctrl+C` 停掉 bot，换成“收到通知什么也不做”再起来，同样**等就绪那一行**：

```bash
bun run demo bot bot-n --credential-file=<bot-n 的凭据文件> --listen=7601 --ignore
```

终端 2：派一张指给它的任务，记下编号 `<没人来领>`。

```bash
rd task new 演示：没人来领 --workspace=ws/demo --assignee=bot-n
```

**预期**：终端 3 出现“收到通知，按 --ignore 什么也不做”。**等 1 分钟**，再最多等 30 秒（中枢每 30 秒检查一次），然后：

```bash
rd task list --stage=waiting-human
rd inbox list
```

**预期**：`<没人来领>` 的状态仍是“排队中”，阶段是“等你安排（通知后没人来领）”；收件箱多一条来源是 `pick` 的“没人来领：演示：没人来领”，用 `rd inbox list --json` 能看到正文：指给了哪个角色、从什么时候起等了多久。任务**没有被放回、也没有转给别人**：bot-n 晚来了照样能领，你也可以在任务页点“领取”自己接手，或把它转给别的角色。

### 7. 换成命令方式通知

命令方式下中枢在有活时替你运行一条本机命令，bot 不用一直开着。终端 3：按 `Ctrl+C` 停掉 bot。

终端 2：登记命令。中枢运行它时不经 shell、只带少数几个环境变量、工作目录是你的主目录，所以 bun、脚本、凭据文件和演示目录都要写绝对路径（下面先把前两个取成绝对路径）；`--once` 让它做一遍就退出。

```bash
BUN=$(command -v bun)
REPO=$(pwd)
rd role edit bot-n --wake-command="$BUN" --wake-arg="$REPO/scripts/demo-bot.ts" --wake-arg=bot-n --wake-arg="--credential-file=$CRED_N" --wake-arg="--demo-home=$RAINDOWN_DEMO_HOME" --wake-arg=--once
rd task new 演示：命令方式通知 --workspace=ws/demo --assignee=bot-n
```

**预期**：`role edit` 的回显是“通知方式：有活时运行本机命令 [...]”，列出这六项。建任务后过一两秒：

```bash
rd role show bot-n
rd task list
```

**预期**：`role show` 的“最近的通知”最后一条是“有活时自动发  执行命令  结果 ok”和这张任务的编号；列表里“演示：命令方式通知”已是“自动完成，没有经过你确认”。第 6 步那张 `<没人来领>` 也一起自动完成了：它仍指给 bot-n、仍待领，bot 这次醒来时把它也领走做完了。

### 8. 最后：撤销凭据，它的下一次调用被拒

终端 2：换回地址方式。

```bash
rd role edit bot-n --wake-url=http://127.0.0.1:7601/ --wake-no-auth
```

终端 3：再起一次 bot（不带 `--ignore`），**等就绪那一行**：

```bash
bun run demo bot bot-n --credential-file=<bot-n 的凭据文件> --listen=7601
```

终端 2：撤销 bot-n 的凭据（编号是第 1 步签发时记下的 `tok_…`），再试一次通知：

```bash
rd role credential revoke <bot-n 的凭据编号>
rd role wake bot-n
```

**预期**：撤销的输出写明已撤销；它手里的任务都已完成，没有要你安排的；凭据文件被删掉。`role wake` 仍是“成功”（只说明 bot 的地址回了话）。终端 3 出现“收到通知，开始处理”和“这一遍没做成：中枢拒绝了这份凭据（401），可能已被撤销”：bot 内存里还留着旧值（就像在别的机器上保存的那份），但撤销之后它的下一次调用就被拒了。

### 收尾

在终端 3、4、1 分别按 `Ctrl+C` 停掉仍在运行的 bot、靶子和中枢。确认终端 1 和 2 已退出后，可以删除本节用 mktemp 新建的整个临时文件夹（包含演示目录和旁边的临时文件），或者 `bun run demo reset --yes` 清空重来。
