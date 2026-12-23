# 安装、升级和第一次使用

照着做一遍，大约要走九步：装好 Raindown，让它开机后自己运行，接上你的第一个项目和第一个工具，派一张小任务，最后由你签收。每一步都写了做完会看到什么、不对时看哪里。

只想先试一试、不动真实项目，用 [演示环境](demo.md)。以前用过旧版的，先看 [以前用过旧版](#以前用过旧版)，再从第 1 步开始。

全部命令都在你自己的终端里运行，不要让 agent 在它的会话里替你装：常驻服务会记住安装那一刻终端里的命令查找路径。常驻服务只支持 macOS。

## 第一次安装

### 1. 装好依赖

| 工具 | 版本 | 什么时候要 |
|---|---|---|
| Bun | 1.4 或更高 | 必须。Raindown 靠它运行 |
| git | 2.28 或更高 | 必须。设置和知识都用它留历史 |
| gitleaks | 8.19.0 或更高 | 必须。保存之前检查有没有误写进密钥 |
| sops、age | — | 只有要存密钥时才装：叫醒 bot 时要带鉴权，或者用 Telegram 推送 |

```sh
brew install oven-sh/bun/bun gitleaks
brew install sops age        # 用不到密钥就跳过，以后再装也行
```

- **做完会看到**：`bun --version`、`git --version`、`gitleaks version` 都能显示版本号，而且不低于上表。
- **不对时**：提示找不到命令，关掉终端重新打开再试。

### 2. 为服务单独克隆一份代码

常驻服务直接运行这份代码。如果用你平时改代码的那一份，切分支、拉代码都会影响正在运行的服务，所以单独放一份，平时不要动它。

```sh
git clone https://github.com/ustclhx/raindown.git ~/raindown-app
cd ~/raindown-app
bun install
(cd packages/cli && bun link)
raindown --version
```

- **做完会看到**：最后一行是版本号，形如 `0.0.0+1a2b3c4d`，加号后面是这份代码的提交编号，升级后靠它看有没有生效。以后在任何文件夹里都能用 `raindown` 命令，运行的就是这一份代码。
- **不对时**：提示找不到 `raindown`，看 `~/.bun/bin` 在不在命令查找路径（`PATH`）里。以前在别的文件夹里做过 `bun link` 的，现在会改指这一份。

### 3. 初始化数据目录

你的设置、知识和任务记录都放在数据目录 `~/raindown-home`，和代码分开。

```sh
raindown init
raindown doctor
```

- **做完会看到**：`init` 第一行写着数据目录的位置，下面列出新建了哪些文件。重复运行不会覆盖已有的文件。`doctor` 逐条检查，没有"未通过"就可以往下走。没装 Orca、Codex 之类只写成提示，不用托管任务就不用管。
- **不对时**：提示"数据目录……是旧版本建的"，见 [以前用过旧版](#以前用过旧版)。第一行不是 `~/raindown-home`，说明这个终端里设了 `RAINDOWN_HOME`（或旧名字 `FLOW_HOME`），或者电脑上还留着旧的 `~/flow-home`，见 [以前用过旧版](#以前用过旧版)。`doctor` 的每条"未通过"下面都写了怎么修。

### 4. 装常驻服务

如果你在别的终端里手动开着 `raindown hub start` 或 `raindown node start`，先按 Ctrl-C 停掉。

```sh
raindown daemon install
raindown daemon status
```

这会装上两个服务，登录电脑后自动运行，意外退出会自动重启：中枢管任务、网页和记录；节点只用来执行托管任务，没有托管任务时闲着。

- **做完会看到**：`daemon install` 写明"已就绪"，下面两行是用的数据目录和运行的代码，应当是 `~/raindown-home` 和 `~/raindown-app`。`daemon status` 里 `dev.raindown.hub` 和 `dev.raindown.node` 都是"已加载"。系统可能弹出"后台项目已添加"的提示，要保持允许。
- **不对时**：安装前会先检查，有问题就什么也不装，并说明怎么办。常见的几种：
  - "还没有初始化"：回到第 3 步。
  - "已经有一个中枢在运行"：你手动开的那个还没停，停掉再装。
  - "端口被别的程序占着"：关掉那个程序，或者在 `~/raindown-home/config/hub.yaml` 里写一行 `port: 7480`（换成空闲的端口），再装一次。
  - "用的是另一个数据目录"：以前装过，指向别的目录。确定要换，先运行 `raindown daemon uninstall`，再装。
  - "安装没有成功……没有在期限内就绪"：下面写着原因和日志位置，处理好再装一次。
  - 刚装好的头几秒，节点可能显示"未加载"，等十秒再看一次。
  - 日志在 `~/raindown-home/state/logs`，中枢是 `hub.log`，节点是 `node.log`。

### 5. 登录网页

```sh
raindown ui
```

- **做完会看到**：浏览器打开 Raindown，顶部有**项目、看板、角色、知识**四项。平时直接打开 `http://127.0.0.1:7477/ui`。
- **不对时**：登录链接 60 秒内有效，只能用一次，过期了重新运行这条命令。浏览器没有自动打开，就把终端里显示的链接复制过去。提示"无法连接中枢"，回到第 4 步看服务状态。提示"未授权"，多半是这个终端用的数据目录和服务的不一样，运行 `raindown daemon status` 对比前两行。

### 6. 建第一个项目

一个项目对应你的一个或几个代码仓库。用命令行：

```sh
raindown ws create my-shop --name 我的小店 --description 卖手工蜡烛的网站 --repo /绝对路径/my-shop
raindown ws list
```

或者在网页上点**项目**，再点"新建项目"（地址是 `/ui/projects/new`）。

标识 `my-shop` 建好后不能改，在别的命令里写成 `ws/my-shop`。仓库路径从 `/` 开始写全，文件夹要已经存在；有几个仓库就写几次 `--repo`。没有代码仓库的工作（比如运营、财务）用 `--kind function`，不写 `--repo`。

- **做完会看到**：`ws list` 里多了 `ws/my-shop`；网页的项目列表里也有它。
- **不对时**：命令和网页都会一次说清哪几项填错、怎么改，改好再来一次。

### 7. 接一个工具

先接 Claude Code 或 Codex。Raindown 里每个工具用一个**角色**来领任务，最省事的是在网页上做：

1. 点**角色**，再点"新建角色"：标识写 `shop-helper`，类别选"人带着的 AI 工具"，项目勾上刚建的那个。
2. 在角色页的"③ 凭据"点"签发一份凭据"。
3. 签发后回到角色页，在"③ 连法：复制工具的配置"里选你的工具，页面会给出接入用的配置和两条命令："先试一单"和"平时干活"。

用命令行也一样：

```sh
raindown role add shop-helper --name 小店助手 --kind human --workspace ws/my-shop
raindown role credential issue shop-helper --note "给 Claude Code 用"
raindown role config shop-helper --tool claude --credential-file <上一步显示的凭据文件>
```

用 Codex 时把 `--tool claude` 换成 `--tool codex`。Raindown 只给出文字，不会替你改任何文件，接下来：

- **Claude Code**：把第一段内容存成项目文件夹里的 `.mcp.json`，再在项目的 `.gitignore` 里加一行 `/.mcp.json`。它写着这台电脑上的路径和凭据文件的位置，**不要提交到 git**。
- **Codex**：配置已经写在两条命令里，不用放文件。

不要把配置放进工具的全局配置，否则这个工具在所有项目里都会带着这个角色的身份。

- **做完会看到**：角色页显示一份有效凭据；用 Claude Code 的，项目文件夹里多了 `.mcp.json`。
- **不对时**：角色能做什么、凭据怎么撤销，见 [角色](roles.md)。Antigravity 目前接起来不稳定，建议先接另外两种。

### 8. 试一单

试单用来确认接对了，不会改你的代码。在角色页点"跑试单"，或者运行：

```sh
raindown role trial start shop-helper
```

然后在终端里进到项目文件夹，原样运行上一步给出的**"先试一单"**命令。它自己会找到试单并做完，通常不到一分钟。

- **做完会看到**：工具说试单做完了，角色页的试单结果里四步都通过。命令行用 `raindown role trial show shop-helper <试单编号>` 看，编号在上一条命令的输出里。
- **不对时**：工具说看不到 Raindown 的工具，先看服务是否在运行（第 4 步）、`.mcp.json` 是不是在你运行命令的那个文件夹里、凭据文件是否选对。改好以后先重跑一次试单，再运行命令。

### 9. 派一张小任务，然后签收

挑一件几分钟能做完、做坏了也容易撤回的事：

```sh
raindown task new "在 README 里加一句话：这是一家卖手工蜡烛的网店" --workspace=ws/my-shop --assignee=shop-helper
```

网页上点**看板**，再点"新建任务"，在"指给谁"里选这个角色，效果一样。

然后在项目文件夹里，原样运行第 7 步给出的**"平时干活"**命令。它比试单那条多了改这个文件夹里文件的权限，会自己领一张任务、做完、交结果单。以后每次想让它干活，都运行这一条。只在你信任的项目里运行。

- **做完会看到**：任务在看板上从"待领"到"进行中"，交了结果单后进入"等你"。**这时没有提醒**，收件箱里也不会有，要自己去看板看。
- **签收**：在看板点"去处理"，先看结果单，再到项目文件夹里看实际改动。可以就点"签收"，任务完成；不行就写明原因点"退回"，再运行一次"平时干活"命令，让工具接着改。
- **提交代码**：工具改完通常不会替你提交到 git，结果单里会写明。看过改动后自己提交。
- **不对时**：工具提问或报"卡住"，任务也在"等你"里，点进去回答，再运行一次"平时干活"命令，它就能接着做。它说不能改文件，多半是用了试单那条命令；说不能运行测试，照第 7 步生成的说明放行那一条测试命令。

走到这里就装好了。接下来可以看：[交付任务](delivery-tasks.md)、[数据源和自动分诊](observations.md)、[知识库](knowledge.md)、[接别的电脑上的 bot](private-network.md)、[Telegram 推送](inbox.md#上线步骤)。

## 升级

停下服务、备份、更新代码、再装回来。下面用默认的数据目录，换过位置的把 `~/raindown-home` 换成你的。拉了新代码却不重装，会变成服务还在跑旧代码、新开的命令已经是新代码，两边对不上。

```sh
raindown daemon uninstall
cp -Rp ~/raindown-home/state ~/raindown-state-$(date +%Y%m%d-%H%M)
cd ~/raindown-app
git rev-parse --short=8 HEAD   # 记下现在的版本，万一要退回时用
git pull --ff-only
bun install
raindown init
raindown daemon install
raindown daemon status
raindown --version
```

- **做完会看到**：`raindown --version` 里的提交编号变了，`daemon status` 的"中枢版本"和它一样。
- **不对时**："中枢版本"后面写着"现在的代码是……"，说明服务还在跑旧代码，再运行一次 `raindown daemon install`。
- `raindown init` 只补上新版多出来的文件，不改你已有的。
- 已经打开的工具会话还在用旧代码，关掉重开。
- 备份里有登录令牌和角色凭据，只留在自己电脑上，不要上传，确认新版正常后可以删掉。

**要退回旧版**：新版写过的任务记录，旧版不保证能读，所以要连备份一起退。升级之后新增的任务和记录会丢。

```sh
raindown daemon uninstall
mv ~/raindown-home/state ~/raindown-home-state-new
cp -Rp ~/raindown-state-<升级时的时间> ~/raindown-home/state
cd ~/raindown-app
git checkout <升级前记下的版本>
bun install
raindown daemon install
```

退回后，下次升级前先运行 `git checkout main`。

## 重启电脑以后

- 登录系统后，两个服务自动启动；停在登录界面时不会运行。
- 角色的凭据继续有效，工具不用重新接。
- 网页要重新登录：运行 `raindown ui`。
- 关机期间错过的探测和定时任务不会补做；错过的日报，开机后补算最近的一份。
- 想确认一切正常，运行 `raindown daemon status`。

## 换数据目录

能用默认位置就用默认位置。换了位置，每个终端都要知道新位置，漏掉一个，那里的命令就会去用默认目录。

1. `raindown daemon uninstall`
2. 把整个文件夹移过去：`mv ~/raindown-home /新位置/raindown-home`
3. 在 `~/.zshrc` 里加一行 `export RAINDOWN_HOME=/新位置/raindown-home`，关掉所有终端重新打开。
4. 运行 `raindown doctor`，确认第一行是新位置，再运行 `raindown daemon install`。
5. 工具的配置里写着旧位置和旧的凭据文件路径，给每个角色重新运行一次 `raindown role config`，替换项目文件夹里的 `.mcp.json` 和你存下来的命令。凭据不用重新签发，文件在新位置的 `state/credentials/` 里。

## 卸载

```sh
raindown daemon uninstall
(cd ~/raindown-app/packages/cli && bun unlink)
```

- 第一条停掉并移除两个服务，你的数据一点不动。只是想停用，做到这里就够了，以后 `raindown daemon install` 就能接着用。
- 第二条去掉 `raindown` 命令，之后可以删掉 `~/raindown-app`。
- 把放进各个项目文件夹的工具配置删掉，否则工具打开时会报连不上 Raindown。
- 数据目录 `~/raindown-home` 里是你全部的设置、知识和任务记录，删掉就找不回来了；确定不要了再自己删。

## 以前用过旧版

先看数据目录里有没有旧账本：

```sh
ls ~/raindown-home/state ~/flow-home/state
```

里面有 `raindown.db`、`flow.db` 或 `ledger.db`（现在的叫 `ledger-v2.db`），就是旧版留下的。新版读不了旧账本，也不会改动它；数据目录里有它时，新版只能看，初始化、安装和一切要写入的命令都会拒绝。拒绝时的提示会教你用环境变量换一个新目录，那只对当前终端有效，容易漏，所以更推荐下面的改名。

| | 旧目录改名留着，重新开始（**推荐**） | 在旧目录上接着用 |
|---|---|---|
| 怎么做 | 改名，在默认位置重新初始化，要用的知识挑着抄过来 | 先整份备份，把旧账本移出 `state/`，再初始化，然后逐个处理旧格式的知识和旧设置 |
| 旧任务记录 | 新版里看不到，旧目录里还在 | 一样看不到 |
| 省了什么 | — | 不用抄知识和设置 |
| 风险 | 几乎没有，随时能回头看旧目录 | 旧的定时规则和设置可能继续生效；旧格式的知识不会被读取，要逐个改；旧的令牌登记不合新规则时，中枢会拒绝启动。没有现成的步骤可照着走 |

推荐的做法：

1. 停掉旧服务，装过常驻服务的运行 `raindown daemon uninstall`，它会把旧名字（`dev.flow.*`）的服务一起移除。手动开着的中枢和节点也要停掉。
2. 旧目录改名。两个旧目录都要看：只剩 `~/flow-home` 时，新版会接着用它，而不是新建 `~/raindown-home`。

   ```sh
   mv ~/raindown-home ~/raindown-home-old
   mv ~/flow-home ~/flow-home-old        # 没有这个文件夹就跳过
   ```

3. 看看 `~/.zshrc` 里有没有写过 `RAINDOWN_HOME` 或 `FLOW_HOME`，有就删掉那一行，关掉终端重新打开。
4. 从 [第 1 步](#1-装好依赖) 开始装。旧知识要用的，照 [知识库](knowledge.md) 的格式一条条写进来。
5. 以前在工具的全局配置里登记过 `raindown mcp` 的，它现在会连到新的数据目录。不想要就移除，见 [Harness 接入](harness-setup.md#卸载)。

从改名前的 Flow 升级，另有几处名字要改，见 [从 Flow 迁移](daemon.md#从-flow-迁移)。
