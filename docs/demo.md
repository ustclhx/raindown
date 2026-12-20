# 演示环境

给第一次用的人：一套随时能起、能清空、不含任何真实资料的 Raindown，用来试用、开发和验收。

## 三条命令起来

```bash
bun run demo init     # 创建演示环境（可重复执行，不会改动已有内容）
bun run demo start    # 启动演示中枢，窗口保持打开；Ctrl+C 停止
bun run demo ui       # 另开一个终端运行，输出登录网页的链接
```

演示环境里已经有两个样例项目 `ws/demo` 和 `ws/demo-other`（后者用来演示“角色看不到没开放给它的项目”），以及一个空的模拟仓库 `sandbox-repo`（挂在 `ws/demo` 下），主管和通知渠道都是关的。

## 怎么登录网页

运行 `bun run demo ui`，把输出的链接复制到浏览器打开即可。链接 60 秒内有效、只能用一次；过期了就再运行一次。

## 其他命令

| 命令 | 作用 |
|---|---|
| `bun run demo status` | 看演示目录、实际用的端口（以演示目录里 `config/hub.yaml` 为准，不是环境变量），以及中枢能不能连上；如果这个目录是上一版建的，会提示另建一个演示目录 |
| `bun run demo env` | 输出演示目录、端口、网页角色页的地址，以及把本机工具接成角色用的 `raindown mcp --role <角色标识>` 启动形式（凭据文件路径和角色标识，要在建角色、签发凭据之后填进去） |
| `bun run demo reset` | 只打印将被删除的目录，不动任何东西 |
| `bun run demo reset --yes` | 删除演示环境并重新创建，回到刚初始化的样子 |

清空前要先停掉演示中枢（在运行它的窗口按 Ctrl+C）；它还在运行时 `reset --yes` 会直接拒绝，什么都不删。

## 位置和端口

- 数据目录：`~/raindown-demo`。换位置用环境变量 `RAINDOWN_DEMO_HOME`。
- 端口：`7487`。换端口用 `RAINDOWN_DEMO_PORT`，只在第一次 `init` 时写进配置，之后改变量、重复 `init` 都不会覆盖。已经初始化过、想换端口的，优先另建一个演示目录（改 `RAINDOWN_DEMO_HOME`）；确实要在原目录换，要在 `reset --yes` 之前先把新端口设好（reset 会自己重新 init），但这会丢掉原来的演示内容。
- 端口已被别的程序占用时，`start` 会报错退出，不会去结束对方。
- 演示目录是**上一版**建的（`state/` 下有 `ledger.db`）：新版的账本和它不兼容，`start` 和 `status` 都会拒绝并提示另建一个演示目录，旧文件原样保留、不会被改动。做法：把 `RAINDOWN_DEMO_HOME` 设成一个新的文件夹，再 `init`、`start`。
- 已经初始化过、只有 `ws/demo` 的老演示目录，再运行一次 `init` 会补上 `ws/demo-other`，其余内容不变。

## 它不会碰什么

- 不会碰你日常使用的数据目录 `~/raindown-home` 和 `~/flow-home`：演示目录如果等于、包含或位于它们（包括通过快捷方式绕过去的），所有命令都会拒绝运行。
- `reset --yes` 只删除带演示标记的目录，删之前还会确认中枢没有在运行。
- 启动时不会继承你终端里已有的 Raindown 令牌、中枢地址或数据目录设置，演示进程不会连到别的中枢。
- 不带任何密钥，不会向外发消息。

## 当场演示

这一节带你在**一个全新的演示目录**里，把"角色领任务"的主要情形当场走一遍：接上两个工具并通过试单、你接管和转给另一个角色、两个角色抢同一张任务、领取到期交还给你、换手后旧工具迟到的写被拒、四种该被挡住的情形，以及任务页上怎么分清谁处理、谁代交、谁签收。每一步写明做什么、会看到什么。

**请一定用新的演示目录**：上一版建的目录里的账本新版不能用（见上文），之前演示留下的角色和任务也会让下面的结果对不上。

### 准备

在代码目录里先运行：

```bash
export RAINDOWN_DEMO_HOME=$(mktemp -d /tmp/raindown-demoXXXXXX)/demo   # 全新的演示目录
export RAINDOWN_DEMO_PORT=7599                                         # 一个空闲的端口，7599 只是例子
bun run demo init           # 先看它打印的演示目录绝对路径
bun run demo start          # 窗口保持打开；下面的命令在另一个终端里运行
```

然后打开**另一个终端**（Bash 或 zsh 都可以），进入代码目录，把 `init` 打印的**绝对路径**直接复制过来设成演示目录——**不要在这个终端里再运行一次 `mktemp`**，那会得到另一个空目录：

```bash
export RAINDOWN_DEMO_HOME=<init 打印的演示目录绝对路径>
export PORT=$(sed -n 's/^port: //p' "$RAINDOWN_DEMO_HOME/config/hub.yaml")   # 实际端口以演示目录里的配置为准
```

再定义两个小函数。`rd` 用来运行你本人的命令：它先清掉终端里继承来的所有 Raindown 地址、身份、令牌变量（只留 `HOME`、`PATH` 和演示目录），并且只在演示目录存在时才运行，所以不会碰到真实数据；`ag` 用来**代替 agent**（不开模型时用它直接对中枢发请求，效果和工具里的同名工具一样）：

```bash
rd() (
  : "${RAINDOWN_DEMO_HOME:?先设演示目录}"
  test -f "$RAINDOWN_DEMO_HOME/state/demo-instance.json" || return 2
  env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun packages/cli/src/main.ts "$@"
)
# ag <角色标识> <凭据文件> <GET|POST> <路径> [JSON 请求体]
ag() (
  local r=$1 f=$2 m=$3 p=$4
  shift 4
  test -r "$f" || return 2
  if [ "$#" -gt 0 ]; then set -- -H 'Content-Type: application/json' -d "$1"; fi
  printf 'Authorization: Bearer %s\n' "$(cat "$f")" |
    curl -sS -X "$m" -H @- -H "X-Raindown-Expect-Role: $r" "$@" "http://127.0.0.1:$PORT$p"
  echo
)
rd hub status      # 看到"账本序号"说明中枢通了；后面用它核对"被拒绝的写没有改动账本"
```

`ag` 读凭据文件的内容只经标准输入交给请求头，不出现在命令行里，也不会显示出来；后面所有步骤都只给它**文件路径**，不要把文件里的内容复制到别处。

### 1. 建三个角色，各签发一份凭据

```bash
rd role add helper-a --name 评审助手 --kind human --workspace ws/demo
rd role add bot-b --name 夜班机器人 --kind automated --workspace ws/demo --can task_create
rd role add other-c --name 另一项目助手 --kind human --workspace ws/demo-other
rd role credential issue helper-a --note 演示
rd role credential issue bot-b --note 演示
rd role credential issue other-c --note 演示   # 备注有空格时要加引号，例如 --note "给 Claude Code 用"
```

你会看到每个角色的设置回显（类别、项目、能力、领取时长 120 分钟），以及签发的结果：`helper-a` 和 `other-c` 是"代交凭据（代你交）"，`bot-b` 是"角色凭据"，每条都给出凭据编号和**凭据文件**路径（在演示目录的 `state/credentials/` 下）。命令输出里不显示明文；凭据文件里存的是明文，所以只引用路径，不要打开复制。把三个路径记下来：

```bash
CRED_A=<helper-a 的凭据文件>   CRED_B=<bot-b 的凭据文件>   CRED_C=<other-c 的凭据文件>
```

网页上的角色页也能做这一步（入口地址在 `bun run demo env` 里）；用网页签发时，明文只在签发成功那一次的结果页上显示一次，命令行从不显示。

### 2. 接上两个工具，跑通试单

试单有两种做法，**二选一，每个角色各开一轮**：用真实工具跑，或者不开模型、用下面的手动四步。`helper-a` 和 `bot-b` 各自用自己的凭据、自己的试单任务、暗号和对照任务，别混用。

**用真实工具**：先给 `helper-a` 生成 Claude Code 的接入配置（`bot-b` 用 `--tool codex` 同理）：

```bash
rd role config helper-a --tool claude --credential-file $CRED_A
```

它只输出文字，不写任何文件。Claude Code 要先把输出里的 `.mcp.json` 和 `.claude/settings.json` 片段放进你要让它打开的**项目目录**，再在这个目录里运行输出里的试用命令；Codex 可以直接用输出里的临时参数试用。两种都不改任何全局配置。工具接好后会列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；`bot-b` 开了建任务的能力，会多一个 `task_create`。

再给角色建一张试单：

```bash
rd role trial start helper-a
```

输出里有一段"原样复制给工具"的话和试单编号。把这段话交给接好的工具，它会领取、查看、被拒绝一次、交结果。工具做完之后，再看结果：

```bash
rd role trial show helper-a <试单编号>
```

**不开模型时**，对每个角色各做一轮：先 `rd role trial start <角色>`，再用 `rd task show <试单任务>`（不带 section 的普通详情）看目标，里面已经给出对照任务编号和暗号；读合同不算试单的这一步。然后用 `ag` 照着四步做（以 `helper-a` 为例，`bot-b` 换成 `bot-b` 和 `$CRED_B`）：

```bash
ag helper-a $CRED_A POST /v1/tasks/<试单任务>/claim                 # 1. 领取，得到领取编号 c-…
ag helper-a $CRED_A GET /v1/tasks/<试单任务>                       # 2. 查看
ag helper-a $CRED_A GET /v1/tasks/<对照任务>                       # 3. 应当是 not_found
ag helper-a $CRED_A POST /v1/tasks/<试单任务>/report '{"claim_id":"<领取编号>","status":"ready","summary":"试单完成","fields":{"code":"<暗号>","denied":"not_found"}}'   # 4. 交结果
rd role trial show helper-a <试单编号>                              # 做完后查看这一轮
```

第 3 步预期返回 `not_found`，和一个根本不存在的任务编号返回的错误内容相同，只是回显各自请求的编号。

**预期**：四步都"通过"，状态"已结束（通过），四步全部通过"，并写明用的凭据编号和用时；没覆盖到的能力写"试单未覆盖"，不会被点亮。

### 3. 两个角色同时领，只有一个成功

```bash
rd task new 演示：抢单 --workspace ws/demo        # 记下任务编号 <抢单>
ag helper-a $CRED_A POST /v1/tasks/<抢单>/claim &
ag bot-b $CRED_B POST /v1/tasks/<抢单>/claim &
wait
```

**预期**：两条回复里恰好一条成功（带着领取编号和截止时间），另一条是 `already_claimed`（"已由别人领取"）。`rd task show <抢单>` 的"谁处理"写着成功的那个角色。

### 4. 你接管，再转给另一个角色

```bash
rd task new 演示：整理上周的反馈 --workspace ws/demo    # 记下 <换手任务>
ag helper-a $CRED_A POST /v1/tasks/<换手任务>/claim          # 记下领取编号 <领取一>
rd task show <换手任务>                                      # 末尾提示换手要用的编号，并提示需要确认它已停手
rd task handoff <换手任务> --mode takeover --seen-claim <领取一>
```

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
rd task new 演示：领取到期 --workspace ws/demo                  # 记下 <到期任务>
ag bot-b $CRED_B POST /v1/tasks/<到期任务>/claim                # 回复里有 due_at：5 分钟后
```

**等 6 分钟**（中枢正常运行时每 30 秒检查一次，启动时也会检查）。之后：

```bash
rd task list --stage waiting-human     # 到期的任务出现在这里，阶段"等你安排"
rd inbox list                          # 收件箱有一条到期提示；列表里只见标题和创建时间
rd inbox list --json                   # 到期条目的正文在这里：领取者、领取时间和截止时间
ag helper-a $CRED_A POST /v1/tasks/<到期任务>/claim
```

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
ag other-c $CRED_C GET /v1/tasks/t-20260101-000000-000000     # 一个根本不存在的编号
```

**预期**：两条回复都是 `not_found`，内容只有编号不同，看不出哪张存在。领取、上报同样。

**d. 撤销凭据后再调用**：再给 `helper-a` 签发一份凭据、接好一个会话并调用成功之后，撤销它：

```bash
rd role credential issue helper-a --note "演示：用来撤销"      # 记下新的凭据编号 <编号>
rd role credential revoke <编号>
```

**预期**：撤销的输出写明已撤销；凭据文件被删掉；**同一个会话的下一次调用**回复 `credential_missing`，这就是现场验证。撤销后旧值直连中枢得 401，由自动测试核实（`packages/hub/test/roles-manage.test.ts`、`packages/hub/test/role-visibility-guard.test.ts`），演示里不要把旧值抄进命令。撤销写盘失败时照输出的提示重试。

### 8. 任务页上分清谁处理、谁代交、谁签收

让 `helper-a`（人带着的 agent，用代交凭据）和 `bot-b`（自动化）各交一份结果，你各签收一次。`helper-a` 用一张新任务：

```bash
rd task new 演示：写周报 --workspace ws/demo                                   # 记下 <周报>
ag helper-a $CRED_A POST /v1/tasks/<周报>/claim                                # 记下领取编号
ag helper-a $CRED_A POST /v1/tasks/<周报>/report '{"claim_id":"<领取编号>","status":"ready","summary":"周报写好了","fields":{"output":"docs/weekly.md"}}'
rd task show <周报>                                                            # 记下结果单编号 s-…
rd task accept <周报> --submission-id <结果单编号>
```

`bot-b` 再用第 4 步已经转给它的换手任务（不依赖第 3 步谁抢到）：用 `rd task show <换手任务>` 取当前有效的领取编号，跳过领取，照上面的交结果命令把角色、凭据、任务编号和领取编号换成 `bot-b`、`$CRED_B`、换手任务和它的新领取编号，再查看并签收这张任务。**预期**，两张任务的 `task show` 里三行不同：

| | 谁处理 | 谁交的 | 谁签收 |
|---|---|---|---|
| helper-a 交 | 角色 helper-a | 角色 helper-a，凭据 …，**代你交** | 你本人**（本人确认，由助手代交）** |
| bot-b 交 | 角色 bot-b | 角色 bot-b，凭据 …，**角色自己交** | 你本人（没有"本人确认"） |

人带着的 agent 代你交的，签收记为"本人确认，由助手代交"，说明这是你自己这一边的操作；自动化角色交的，不算本人确认，由你把关。

网页的任务页（`/ui/tasks/<任务编号>`）也提供查看这三行和换手的入口；网页部分以页面实际为准。

### 收尾

演示完 `Ctrl+C` 停掉中枢。想清空重来：`bun run demo reset --yes`（会删除演示目录并重建，只对带演示标记的目录生效）。
