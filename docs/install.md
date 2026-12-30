# 安装、升级和第一次使用

照着做九步：在 Mac 上装好 Raindown，接上你的第一个项目和第一个工具，派一张小任务，最后由你签收。

- 只想先试一试、不动真实项目，用 [演示环境](demo.md)。
- 以前用过旧版的，先看 [以前用过旧版](#以前用过旧版)。
- 命令请在你自己的终端里按顺序运行，不要让 AI 工具替你装。哪一步报错，就先停在那一步，看它下面的“不对时”。

## 第一次安装

### 1. 装好依赖

| 工具 | 版本 | 什么时候要 |
|---|---|---|
| Bun | 1.4 或更高 | 必须。Raindown 靠它运行 |
| git | 2.28 或更高 | 必须。设置和知识都用它留历史 |
| gitleaks | 8.19.0 或更高 | 必须。保存之前检查有没有误写进密钥 |
| sops、age | — | 要存密钥时才装：通知 bot 要带鉴权、或平台给的网址本身就是钥匙，或者用 Telegram 推送。见 [密钥](secrets.md) |

另外要留约 1 GB 硬盘，放代码和它用到的组件。其中检索"按意思找"用的小模型和运行它的组件约占 320 MB，随第 2 步一起装好，不用另外装或下载。

检索"按意思找"要苹果芯片的 Mac 或 Linux 电脑（常见的发行版）。Intel 芯片的 Mac 上检索只按词找，其他功能都一样，`raindown doctor` 会写明。

```sh
brew install oven-sh/bun/bun git gitleaks
```

- **做完会看到**：`bun --version`、`git --version`、`gitleaks version` 都能显示版本号，而且不低于上表。
- **不对时**：提示找不到 `brew`，先 [安装 Homebrew](https://brew.sh/zh-cn/)，并照它最后的提示设置终端。

### 2. 为服务单独克隆一份代码

服务会一直运行这份代码，所以单独放一份，平时不要在里面改东西。

```sh
git clone https://github.com/ustclhx/raindown.git ~/raindown-app
cd ~/raindown-app
bun install
(cd packages/cli && bun link)
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
```

关掉终端，重新打开一个，再运行：

```sh
raindown --version
```

- **做完会看到**：`bun install` 最后写着网页的样式和脚本已构建；`raindown --version` 显示版本号，形如 `0.0.0+1a2b3c4d`。加号后面是这份代码的提交编号，升级后靠它看有没有生效。
- **不对时**：找不到 `raindown`，多半是你用的不是 Mac 默认的 zsh，把上面 `export` 那一行写进你那种终端的启动文件。

### 3. 初始化数据目录

你的设置、知识和任务记录都放在数据目录里，和代码分开。先看它会放在哪：

```sh
raindown doctor
```

第一行写着数据目录的位置，应当是你的主目录下的 `raindown-home`。这时提示它“不存在”、有几项“未通过”是正常的。位置对，再初始化：

```sh
raindown init
raindown doctor
```

- **做完会看到**：`init` 列出新建了哪些文件，`doctor` 最后一行是“全部检查通过”。“提示”不影响使用，不用管。
- **不对时**：
  - 第一行是别的位置，或者第一次运行就没说“不存在”：先不要初始化，看 [以前用过旧版](#以前用过旧版)。
  - 初始化之后仍有“未通过”：每条下面都写了怎么修。

### 4. 装常驻服务

```sh
raindown daemon install
raindown daemon status
```

这会装上中枢这一个服务，登录电脑后自动运行，意外退出会自动重启。系统询问是否允许后台运行时，选允许。

- **做完会看到**：`daemon install` 写明“已就绪”，下面两行是用的数据目录和运行的代码，应当分别在 `raindown-home` 和 `raindown-app` 里。`daemon status` 里 `dev.raindown.hub` 是“已加载”。
- **不对时**：
  - `dev.raindown.hub`“未加载”：等十秒再看一次，还是这样就看它给出的日志。
  - “已经有一个中枢在运行”：你在别的窗口手动开过，到那个窗口按 Ctrl+C 停掉，再装一次。
  - “端口被别的程序占着”：关掉那个程序；或者在数据目录的 `config/hub.yaml` 里写一行 `port: 7480`（换成空闲的端口），再装一次。
  - “用的是另一个数据目录”：以前装过，见 [以前用过旧版](#以前用过旧版)。
  - “网页的样式和脚本没有构建成”或“还没有构建好”：在 `~/raindown-app` 里运行 `bun install`，再装一次。
  - “安装没有成功”：下面写着原因和日志位置。系统会一直重试，处理好再装一次；先不装了，运行 `raindown daemon uninstall`。
  - 其他情况见 [守护进程](daemon.md)。

### 5. 登录网页

```sh
raindown ui
```

- **做完会看到**：浏览器打开 Raindown 的看板，左侧有**看板、项目、知识、日报、bot 和角色**（手机上在屏幕最下面）。以后直接打开 `http://127.0.0.1:7477/ui`；改过端口的，把 `7477` 换掉。
- **不对时**：
  - 浏览器没有自动打开：把终端里的链接复制到浏览器。链接 60 秒内有效、只能用一次，过期就重新运行。它相当于一次性密码，不要发给别人。
  - “无法连接中枢”：回到第 4 步看服务状态。
  - “未授权”：运行 `raindown daemon status`，对比最前面两行数据目录是不是同一个。

### 6. 建第一个项目

一个项目对应你的一个或几个代码仓库。先在终端里进到仓库所在的文件夹，再运行（名称和说明换成你自己的）：

```sh
raindown ws create my-shop --name 我的小店 --description 卖手工蜡烛的网站 --repo "$PWD"
raindown ws list
```

也可以在网页上做：点**项目**，再点“新建项目”（地址是 `/ui/projects/new`），名称、标识、一句话说明都要填，种类选“产品”，仓库路径从 `/` 开始写全。两种方式选一种。

标识（这里是 `my-shop`）建好后不能改，后面的命令里写成 `ws/my-shop`。

- **做完会看到**：`ws list` 里多了 `ws/my-shop`，网页的项目列表里也有它。
- **不对时**：会一次说清哪几项填错、怎么改，改好再来一次。有几个仓库就写几次 `--repo`；没有代码仓库的工作，加 `--kind function`，不写 `--repo`。

### 7. 接一个工具

先接 Claude Code 或 Codex，装好并登录过就行。Raindown 里每个工具用一个**角色**来领任务。

**在网页上做：**

1. 点**bot 和角色**，再点“接入 bot”，在“接不上时”里点“查看填写内容”。标识填 `shop-helper`，名字填“小店助手”，类别选“人带着的 AI 工具”，项目勾上刚建的那个，然后点“建角色，下一步预览”。
2. 预览没问题，点“下一步：签发凭据”。
3. 点“签发一份凭据”，再点“下一步：复制工具的配置”。明文不用展开，也不用抄。
4. 选“本机连接”，再选你的工具，把下面的配置复制过去。

**或者用命令行**（用 Codex 的，把最后一行的 `claude` 换成 `codex`）：

```sh
raindown role add shop-helper --name 小店助手 --kind human --workspace ws/my-shop
raindown role credential issue shop-helper
credential_file=$(ls -t "${RAINDOWN_HOME:-$HOME/raindown-home}"/state/credentials/*.token | head -1)
raindown role config shop-helper --tool claude --credential-file "$credential_file"
```

两种方式都会给出两条命令：“先试一试”和“平时干活”，留着后面用。Raindown 不会替你改任何文件，所以还差一步：

- **Codex**：不用放文件，直接到第 8 步。
- **Claude Code**：先在项目文件夹里运行下面这条，让 git 不要提交这个文件；再把给出的第一段内容存成项目文件夹里的 `.mcp.json`。

  ```sh
  printf '\n/.mcp.json\n' >> .gitignore
  ```

- **做完会看到**：角色页显示一份有效凭据；用 Claude Code 的，项目文件夹里多了 `.mcp.json`。
- **不对时**：
  - 项目里原来就有 `.mcp.json`：不要覆盖，只把 `raindown` 那一项加进它的 `mcpServers` 里。
  - 原来的 `.mcp.json` 已经提交到 git：忽略清单对它不起作用，先接 Codex。
  - 不要把配置放进工具的全局配置，否则它在所有项目里都带着这个角色的身份。权限、撤销凭据和其他工具见 [角色](roles.md)；Antigravity 目前接起来不稳定。

### 8. 试一试

试一试用来确认接对了，不需要改代码。在角色页点“试一试”，或者运行：

```sh
raindown role trial start shop-helper
```

然后在项目文件夹里，原样运行第 7 步给出的**“先试一试”**命令。

- **做完会看到**：角色页“试一试”的结果里四步都通过。用命令行的，运行上一条命令最后一行给出的查看命令。
- **不对时**：工具说看不到 Raindown 的工具，先看服务是否在运行（第 4 步）；用 Claude Code 的，再看 `.mcp.json` 在不在你运行命令的文件夹里。改好后从本步开头重来。

### 9. 派一张小任务，然后签收

挑一件几分钟能做完、做坏了也容易撤回的事：

```sh
raindown task new "在 README 里加一句话：这是一家卖手工蜡烛的网店" --workspace ws/my-shop --assignee shop-helper --sign-off
```

`--sign-off` 就是“我要亲自看”：第一次先看看它交来的东西。以后的普通任务可以不加，检查都通过就自动完成，不找你，事后发现不对还能退回。

也可以在网页上点**看板**，再点“新建任务”：先选项目，写目标，“按什么做”选“通用”，再在“指给谁”里选这个角色，勾上“我要亲自看”。

然后在项目文件夹里，原样运行第 7 步给出的**“平时干活”**命令。它能改这个文件夹里的文件，每次领一张任务来做。以后想让它干活，都运行这一条。

- **做完会看到**：任务从“待领”到“进行中”，交了结果单后进入“等你”。**这时没有提醒**，收件箱里也没有，要自己到看板看。
- **签收**：在看板点“去看”，看结果单，再到项目文件夹里看实际改动。可以就点“签收”；不行就写明原因点“退回”，再运行一次“平时干活”命令。
- **提交代码**：签收不会替你提交到 git，看过改动后自己提交。
- **不对时**：
  - 工具提问或报“卡住”：任务也在“等你”里，点进去回答，再运行一次“平时干活”命令。
  - 它没有接着做原来那张，而是领了别的：告诉它原来的任务编号，让它先查看那张任务再继续。
  - 它说不能改文件：多半是用了试一试那条命令。说不能运行测试：照第 7 步生成的说明放行。

走到这里就装好了。接下来可以看：[交付任务](delivery-tasks.md)、[数据源和自动分诊](observations.md)、[知识库](knowledge.md)、[给 bot 的人设、记忆和技能留历史版本](bot-archive.md)、[接别的电脑上的 bot](private-network.md)、[Telegram 推送](inbox.md#上线步骤)。

## 升级

升级前先看三件事：

- 看看有没有待批的**规范**修改，先批掉或驳回。以前提的没写怎么核，升级后批不了，只能驳回，让角色重新提。别的待批修改不受影响。
- 运行 `raindown kb validate`，把“格式错误”的规范改好。写坏的规范，升级后会让用得上它的任务建不了。
- 有工作流正在跑的，等它跑完再升级。没跑完的，升级后只能看和停掉，要重新开一次。

然后关掉正在用 Raindown 的工具，整段粘贴：

```sh
(
  set -e
  trap '[ $? -eq 0 ] || echo "没有做完，请先看上面的报错"' EXIT
  data="${RAINDOWN_HOME:-$HOME/raindown-home}"
  cd ~/raindown-app
  test -d "$data/state" || { echo "找不到数据目录 $data"; exit 1; }
  raindown daemon uninstall
  part=$(mktemp -d "$HOME/raindown-part-$(date +%Y%m%d-%H%M%S)-XXXX")
  git rev-parse HEAD > "$part/version"
  cp -Rp "$data" "$part/data"
  backup="$HOME/raindown-backup-${part##*/raindown-part-}"
  mv "$part" "$backup"
  echo "备份在 $backup"
  git checkout -q main
  git pull --ff-only
  bun install
  raindown init
  raindown daemon install
)
```

它依次停下服务，把整个数据目录和当时的代码版本备份到主目录下新的 `raindown-backup-…` 文件夹，更新代码，再把服务装回来。中间哪一步出错就停在那里。复制的时候文件夹先叫 `raindown-part-…`，全部复制完才改成 `raindown-backup-…`，所以叫后面这个名字的都是完整的。

- **做完会看到**：最后写明“已就绪”，“提交”后面是新的编号。再运行 `raindown daemon status`，“中枢版本”和它一样，服务是“已加载”。然后刷新网页，重新打开工具。
- **不对时**：
  - 显示“没有做完”：服务这时可能是停着的，数据没有丢。处理好报错，再整段粘贴一次。每次都会另存一份备份，这次升级要是存了几份 `raindown-backup-…`，退回时用其中**时间最早**的那份。`raindown-part-…` 是没复制完的，不能用来退回。
  - 编号没变：本来就没有新版本。
  - “中枢版本”后面写着“现在的代码是……”：服务还在运行旧代码，再运行一次 `raindown daemon install`。
- **再运行一次 `raindown doctor`**，看有没有要改写的旧设置。自己写过工作流、交付约定，或者到点就建任务的规则的，这些升级后都不生效，体检会列出是哪几处，还留着旧工作流的项目，项目页上也会写，照[旧设置怎么改写](#旧设置怎么改写)改。没写过的，什么文件都不用改。
- **以前的任务照样能做完**：待领的、在做的、卡住的、等你签收的，都还是原来的状态和要求，不会多核一样。以前的规范、技能和日报都读得到。两种要你看一眼：
  - 升级时 Raindown 正在自己查的那张，这次算“没测成”，等你处理，点“再查一次”就行。
  - 建任务时读不到知识库、没带上规范的，交了以后等你签收。
- **任务带着全局的技能，角色却进不了全局的**，升级后会领不了、也交不了。两种办法选一种：
  - 给这个角色加上全局范围（`ws/global`）。它从此也能读到其他全局的知识，不想让它看到就用下一种。
  - 把任务转给一个本来就能进全局的角色。
- **任务带着的技能后来删了、头部写坏了，或者移到了别的项目**，也是领不了、交不了，这时加全局范围没有用：先把那一页放回来、改好，或者核实它现在归哪个项目，再让做它的角色进得了那个项目。
- **升级前就开着的会话要重开一次**。没重开的本机工具，每次调用都会看到“Raindown 已经升级，这个会话连的还是旧程序。请重开这个会话再做一次；任务没有动过”，重开后接着做就行。
- **原来让 bot 替你派任务的**，升级后先到项目页把它设为总入口，不然它建任务会被拒绝，见[让一个 bot 当总入口](agent-access.md#让一个-bot-当总入口)。
- **在 bot 的平台上写过“收到通知后做什么”的**，写成“调用 task_claim 取下一件”。写着先看任务清单的要改，不然它会漏掉你在对话里说的话，见[有任务时通知它](agent-access.md#有任务时通知它)。
- 以前的版本会装两个服务，现在只剩中枢一个。这段命令会把以前的节点服务（`dev.raindown.node`）一起停掉并移除，不用另外处理。
- 备份里有凭据，只留在自己电脑上，不要上传。新版用稳了可以删掉。存过密钥的，解密用的私钥不在备份里，要 [单独保管](secrets.md)。

### 旧设置怎么改写

以前一件活要在三个地方写：交什么写在约定文件里，几点做写在角色的规则里，几个 bot 怎么配合写在工作流里。现在都写进同一页[做法](knowledge.md#做法页一件活怎么做写在一页里)。旧文件不会自动转换，也不会被删；已经按旧约定建好的任务照样能交。

例如每天早上查一次站点，以前要两份。约定文件 `config/deliverables/site-check.yaml`：

```yaml
title: 站点检查
fields:
  - { name: state, label: 情况, type: choice, options: [正常, 有异常, 没读到数据] }
  - { name: found, label: 看到了什么, type: text }
checks:
  - { checker: required_fields, params: { fields: [state, found] } }
```

加上角色 `helper` 的一条规则：

```yaml
- id: morning
  when: { on: schedule, daily_at: "09:00", workspace: ws/demo }
  if: { check: always }
  then: { open: task, goal: 看昨天的数据有没有异常, deliverable: site-check }
```

现在写成一页 `site-check`：

````markdown
---
name: site-check
description: 每天早上看一遍站点
metadata:
  workspace: ws/demo
---
看昨天的数据有没有异常，写清是哪一项、差了多少。没读到数据就照实选。

```yaml raindown-run
kind: site-check
post: checker
every: { daily_at: "09:00" }
gives:
  - { name: state, label: 情况, type: choice, options: [正常, 有异常, 没读到数据], required: true }
  - { name: found, label: 看到了什么, type: text, required: true }
expect: { state: 正常 }
```
````

1. 打开项目页，在“做法”一节点**从样例新建**，把这一页存上。
2. 在“岗位”里把 `checker` 填成原来那个角色 `helper`，再点**打开自己开始**。
3. 从角色的规则里删掉 `morning`，见[自动化规则](roles.md#自动化规则数据变坏时自动建一张任务)；`site-check.yaml` 也删掉。
4. 再运行一次 `raindown doctor`，这两处就不列了。

别的旧设置照这张表改：

| 旧设置 | 改成 |
|---|---|
| 自己写的约定，建任务时选它 | 一页“单独做一件”的做法：原来 `fields` 里的写进 `gives`，必填的加 `required: true`；原来有 `human_confirm` 的，写 `checks: [human_confirm]` |
| 改过的自带约定 | 不再生效，用回自带的。还要用你改的那份，也写成一页做法 |
| 规则里的 `deliverable` | 把约定写成做法，规则里换成 `playbook: <那一页的名字>` |
| 总入口选的约定 | 在项目页的“总入口”里选那一页做法 |
| 工作流 | 一页“分头写再合稿”的做法：每一步写进 `steps`，原来每一步选的 bot 填到项目页的“岗位”里 |

### 退回旧版

代码和数据要一起退，照下面这段做。做完以后，数据和升级前那份备份一模一样，旧版照常能用。

**千万不要只换回旧版代码、接着用新的数据。** 旧版不会拒绝，照样启动，看板也打得开，但是：

- 新版留下的记录，旧版有的读不懂：做法开过一次、记过一次没开成以后，重建都会失败；更旧的版本，工具里的任务清单和按做法建的任务页也会出错。
- 更要紧的是，更旧的版本不核对读过没有，也不等角色核规范：bot 一页没读，交了照样自动完成，不会提醒你。
- 到点自己开始的做法，旧版不认，也不会告诉你没开成。

已经这样做了的，先别再建、再交任务，然后停掉旧程序、换回新程序，并核对一遍：

```sh
(
  set -e
  trap '[ $? -eq 0 ] || echo "没有做完，请先看上面的报错"' EXIT
  cd ~/raindown-app
  raindown daemon uninstall
  git checkout -q main
  bun install
  raindown daemon install
  raindown hub rebuild
)
```

我们实测过一份：旧版打开新数据、完成一张任务、又建了一张，换回新版后重建正常，任务都在。别的情况没有测过，所以重建要是报错，就先停在那里，把数据目录原样复制一份留着，再按下面的办法退回。**用旧版那段时间里自动完成的任务，要自己逐张再看一遍。**

**升级之后新增的任务、设置和知识，退回后就看不到了**，会另存一份。先关掉正在用 Raindown 的工具，然后整段粘贴。它会列出已有的备份，让你把要退回的那一行粘贴进去：

```sh
(
  set -e
  trap '[ $? -eq 0 ] || echo "没有做完，请先看上面的报错"' EXIT
  data="${RAINDOWN_HOME:-$HOME/raindown-home}"
  data="${data%/}"
  test -d "$data" || { echo "数据目录 $data 不在原处。上次换到一半断了的话，先运行下面这一行放回去，再整段粘贴一次："; echo "mv '$(ls -d "$data"-before-rollback-*/data | tail -1)' '$data'"; exit 1; }
  ls -d ~/raindown-backup-*
  printf '把要退回的那一行粘贴到这里，按回车：'
  read -r backup
  test -s "$backup/version" && test -d "$backup/data/state" || { echo "这不是一份完整的备份：$backup"; exit 1; }
  cd ~/raindown-app
  raindown daemon uninstall
  saved=$(mktemp -d "$data-before-rollback-$(date +%Y%m%d-%H%M%S)-XXXX")
  echo "升级后的数据会另存在 $saved/data"
  cp -Rp "$backup/data" "$saved/restore"
  git checkout -q --detach "$(cat "$backup/version")"
  bun install
  mv "$data" "$saved/data"
  mv "$saved/restore" "$data" || { mv "$saved/data" "$data"; echo "没有换成，原来的数据已经放回原处"; exit 1; }
  echo "数据已经换成升级前的"
  raindown daemon install
)
```

- **做完会看到**：最后写明“已就绪”，“提交”后面是旧的编号。备份还在，没有被动过。升级后的数据在数据目录旁边，名字里带 `before-rollback`；里面也有凭据，确认不再需要后再删。
- **显示“没有做完”时**，服务是停着的，先别打开用 Raindown 的工具，看断在哪一步：
  - 没看到“数据已经换成升级前的”：升级后的数据还在原处，没有动。处理好报错，再整段粘贴一次。不想退回了，就运行上面“换回新程序”那一段。
  - 看到了“数据已经换成升级前的”：数据和代码都换好了，只差把服务装回来。处理好报错，只运行 `raindown daemon install`，**不要**再整段粘贴。
- **中途断电，或者窗口被关了**：再整段粘贴一次。要是它说“数据目录不在原处”，照它给的那一行把数据放回去，再粘贴一次；数据就在前面打印过的另存位置里，没有丢。
- 升级后才接上的 bot，退回后就断开了，要重新接。
- **升级后撤销过的凭据，退回后可能又能用了**，拿着它的旧连接可能马上就连得上。逐个角色运行 `raindown role show <角色标识>` 看凭据的编号，不该有效的运行 `raindown role credential revoke <凭据编号>` 撤销。只看 `raindown role list` 不够，它只写有几份。
- 你项目里的代码不会跟着退回。以后想再升级，照上面“升级”那段做就行。

## 重启电脑以后

- 登录系统后，服务自动启动；停在登录界面时不会运行。想确认，运行 `raindown daemon status`。
- 角色的凭据继续有效，工具不用重新接。网页的登录也还在（登录一次管 7 天），过期了就运行 `raindown ui`。
- 关机期间错过的探测和定时任务不会补做，到点自己开始的做法没开成会告诉你；错过的日报，开机后补算最近的一份。

## 换数据目录

能用默认位置就用默认位置。下面以搬到主目录下的 `raindown-data` 为例，新位置不要放在代码仓库或网盘里。

1. 关掉正在用 Raindown 的工具，然后粘贴下面这段。新位置已经有东西时它不会搬。

   ```sh
   (
     set -e
     trap '[ $? -eq 0 ] || echo "没有做完，请先看上面的报错"' EXIT
     test ! -e ~/raindown-data || { echo "新位置已经有东西了，换个名字或先移走"; exit 1; }
     raindown daemon uninstall
     mv ~/raindown-home ~/raindown-data
     echo 'export RAINDOWN_HOME="$HOME/raindown-data"' >> ~/.zshrc
   )
   ```

2. 关掉所有终端，重新打开一个，运行 `raindown doctor`。第一行是新位置，再运行 `raindown daemon install`。
3. 工具的配置里还写着旧位置。给每个角色重新生成一次配置（网页角色页“复制工具的配置”里，点开“看配置，复制到工具里”），替换 `.mcp.json` 里的 `raindown` 那一项和你留着的两条命令。凭据不用重新签发。

## 卸载

```sh
raindown daemon uninstall
```

服务停掉并移除，数据一点不动。只是想停用，做到这里就够了，以后运行 `raindown daemon install` 就能接着用。

要彻底去掉，再做下面几件：

1. 运行 `(cd ~/raindown-app/packages/cli && bun unlink)` 去掉 `raindown` 命令，之后可以删掉 `~/raindown-app`。
2. 在各个项目的 `.mcp.json` 里去掉 `raindown` 那一项。
3. 数据目录 `~/raindown-home` 里是你全部的设置、知识和任务记录，也有凭据。删掉就找不回来了，确定不要了再自己删；主目录下的 `raindown-backup-…` 也一样。

## 以前用过旧版

先照第 1、2 步装好命令，**不要初始化**，运行：

```sh
raindown doctor
```

第一行是正在用的数据目录。再看下面有没有“任务账本”：

| 看到什么 | 怎么办 |
|---|---|
| “数据目录里有旧版本的账本文件，新版不能接着用” | 照下面“改名重来”做 |
| “任务账本：state/ledger-v2.db” | 已经是新版的数据，不要改名，照 [升级](#升级) 做 |
| 数据目录“不存在”，或“任务账本尚未建立” | 没有旧的任务记录，从第 3 步继续 |

**改名重来**：旧目录原样留着，在默认位置重新开始。旧的任务记录在新版里看不到，旧知识要用的，照 [知识库](knowledge.md) 的格式挑着写进来。

1. 关掉正在用 Raindown 的工具和手动开着的中枢，然后停掉旧服务：

   ```sh
   raindown daemon uninstall
   ```

2. 给旧目录改名。第一行写的是 `raindown-home`，运行：

   ```sh
   mv ~/raindown-home ~/raindown-home-old-$(date +%Y%m%d-%H%M%S)
   ```

   写的是更早的 `flow-home`，运行：

   ```sh
   mv ~/flow-home ~/flow-home-old-$(date +%Y%m%d-%H%M%S)
   ```

3. 第一行的括号里写着来源是 `RAINDOWN_HOME` 或 `FLOW_HOME` 的，说明以前设置过位置。打开 `~/.zshrc`，删掉写着它的那一行，重新打开终端。
4. 再运行一次 `raindown doctor`。还指向旧目录，就重复第 2、3 步；写着默认位置“不存在”，就从第 3 步继续安装。

- **为什么不在旧目录上接着用**：一样看不到旧任务，旧的设置却可能继续生效，也没有现成的步骤可照着走。
- **旧目录里有凭据**，留着就要保管好。
- **那个目录里还有 `ledger-v2.db`**：说明新版也用过它，不要改名。先把整个目录复制一份，再把提示里列出的旧文件移出 `state/`，就能接着用。
- **以前在工具的全局配置里登记过 `raindown mcp`**：它会连到新的数据目录。不想要就移除，见 [Harness 接入](harness-setup.md#卸载)。
- **从改名前的 Flow 升级**：另有几处名字要改，见 [从 Flow 迁移](daemon.md#从-flow-迁移)。
