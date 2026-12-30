# 接入 bot

把你的 bot 接到 Raindown，它就能领任务、交结果。前面几节给使用的人看：怎么接、怎么断开、收不到通知怎么办、怎么升级。从[手动填写](#手动填写)往后，是各个工具的写法和实测记录，排查问题时再看。

## 怎么接

大多数 bot 会自己登录，不用你填配置，也不用复制密钥。不能登录的见[填请求头接入](#填请求头接入)。

1. 打开网页，点**bot 和角色**，再点**接入 bot**，点**生成一段话**。
2. 把这段话发给你的 bot。一段话只能接一个 bot，30 分钟内有效。
3. bot 来申请时，批准页会自己打开。看清楚是不是你刚才接的那个，给它起个名字，选它能进哪些项目，点**批准**。不是你刚才接的，就点**拒绝**。接 Antigravity 时，要由你在它里面输入 `/mcp`、选 raindown、点 Authenticate，批准后五分钟内把网页上给的代码粘贴回去。
4. bot 多半要重开会话才看得到新加的工具。照它说的重开，再回它一句“继续”。
5. Raindown 会自动让它**试一试**：做一张练习任务，不碰你真正的任务。四步都通过，页面写“接好了，可以派任务了”。接好以后就能[在对话里跟它说话](#接好以后跟它说话)。

试一试没动静时，把页面上那句话再发给 bot；没有全部通过，就点**重跑一次**，再把新出现的话发给它。

**它给了你一个核对码**：有的 bot 打不开网页，会给你六个字母。在“接入 bot”页点**输入核对码**，输进去再批准。只输你自己的 bot 刚刚给你的码，别人发来的不要输。这种方式只用测试客户端验过：实测的四种工具都能打开网页，没有一种用到它。

**接不上时**

| 看到的情况 | 怎么办 |
|---|---|
| “这段话不能用了” | 过了 30 分钟，或者已经重新生成过。再生成一段发给它 |
| “现在没有连上” | 批准以后它没有及时来连，或者连接断开了。点**重新接入**，把新的一段话发给它 |
| 已经批准了，bot 却说没有这个工具，或者看不到“试一试” | 让它重开会话再试。这台电脑的共用设置里也有一个叫 raindown 的工具时，没重开的会话用的是那一个，连的不是这次接的角色 |
| 贴回代码后写着“这份授权不能用了” | 代码五分钟内有效，只能用一次。在它里面再点一次登录，重新批准，马上贴回去 |
| bot 说要你本人同意才肯领“试一试” | 在它的对话里直接告诉它可以领 |
| “没能核对这个工具的身份” | 让 bot 再试一次；仍然不行，就手动填写 |
| bot 说它不能登录、只能填请求头 | 在“接入 bot”页点**填请求头接入**，见[下面](#填请求头接入) |
| 上面的办法都不行，或者它只能运行命令、不能填地址 | 手动填写，步骤多一些：在“接入 bot”页点**查看填写内容** |
| bot 不在这台电脑上 | 现在只能接这台电脑上的 bot。别的电脑上的，要自己架一条私有网络的转发，再手动填写，见[私有网络](private-network.md) |

## 填请求头接入

有的 bot 加工具时不能登录，只能填一个地址和一条请求头。这样接：

1. 在“接入 bot”页的“接不上时”里点**填请求头接入**。给它起个名字，选它能进哪些项目，点**生成要填的内容**。从某个角色点“重新接入”或“换到别的 bot”过来的，不用再填名字和项目。
2. 把页面上的三样填进它添加工具（MCP）的地方：地址、请求头名字 `Authorization`、请求头的值（`Bearer` 开头的一整段）。它已经加过 raindown 的，直接改原来那条，地址也要换成这一页的。
3. 重开它的会话，把页面上那句话发给它，再点**看试一试的结果**。“试一试”只有这把钥匙做得了。做通之前，它自己来领任务时只领得到“试一试”。

页面说“试一试”没有准备好时，三样照样能用：先填好，再打开它的角色页，在“填请求头接入”那份凭据下面点**试一试**。它原来有一轮没做完的“试一试”，生成新的内容会让那一轮作废。

**请求头的值就是这个 bot 的钥匙**，拿到它的人就能用这个 bot 的身份。只填进 bot 的设置，不要发到聊天里。钥匙只显示一次；没来得及填就离开了，重新生成一份，再到它的角色页撤销没用上的那份。

这把钥匙不会自己过期，不用了就到角色页撤销，撤销后马上不能用。bot 要在这台电脑上才连得到这个地址。

## 接好以后跟它说话

第一次跟它说话，在浏览器里打开 `http://127.0.0.1:7477/ui/chats`，选项目，写一句，发给一个 bot。以后从**看板**上那张对话卡片点进去接着说。问它，它就回答；让它做事，它会自己起一张任务去做，不用你再建一次。

- 每句话只发给一个 bot。这个项目设了总入口的，默认发给总入口；没设的，自己选一个。
- 设了通知的 bot，发出去两秒左右就会收到通知；没设的，它下次自己来时才看到。15 分钟没来取，“等你”里会提醒你。
- 它还没回的话，可以改发给别的 bot，也可以停止。已经起了的任务不受影响，要停在任务卡上停。
- 想让另一个 bot 接着聊，选几句**转给**它，再写一句新的。它只看得到你转的那几句。
- 说过的话可以选出来转成任务。
- 还没得到回话的，最多 20 句、合计 2000 字。像密钥的内容不收。
- 删掉一个对话，里面的话就真的删了；从这里起的任务会留着，任务要求里的原话也在。升级时另存的备份要你自己删。

## 让一个 bot 当总入口

不想每次自己选发给谁，就给项目设一个**总入口**：你只管说，由它回答，或者派给合适的 bot。

1. 先在它的角色页打开“建任务”。能读外部内容的 bot 不能当。
2. 打开项目页，在**总入口**里选它，再选它能派给谁、派出去的任务按什么做，点**保存**。可以选一页只有一步的[做法](knowledge.md#做法页一件活怎么做写在一页里)，也可以选“通用”。
3. 分几步做、或能自己开始的做法，在项目页的“做法”里点**让总入口能用**，它就能照着开工，见[让总入口用它开工](knowledge.md#让总入口用它开工)。

你在别处（比如 bot 自己的平台上）口头交代它的活，它也能替你建成任务派出去，任务上会写明“说是你在别处交代的”。从对话里派的每个项目每天最多 30 张（它自己接下的也算），在别处交代的和它照做法开工的，合起来最多 10 次，满了就请你直接派。上线、花钱这类事，派给谁做都要先问你，见[重要的事先问你](delivery-tasks.md#重要的事先问你)。

总入口只沟通、派活、汇报，再小的活也不自己做：

- 问它、跟它聊、问进度，它直接回答。
- 要动手的，名单里有合适的 bot 就派过去。急的、你没说给谁的，它会先派给收得到通知的；你点名给谁就给谁。
- 名单里没有合适的，但它在自己的平台上能转交（比如负责某个仓库的开发 agent），它会先接成任务，一件一张，再把你的原话转过去，做完在结果里写明是谁做的、东西在哪。任务卡上写着是它自己接下转交的；你在对话里接着说“再加一段”“停掉”，它也能补进去、停下来。
- 拿不准该给谁，它会问你。

转交出去的活常常要等几个小时，而总入口领任务也有时限，缺省 120 分钟，到期没交就请你重新安排。它知道到期前再领一次就能重新计时，但它的平台不一定会按时叫醒它。常这样转交的，在它的角色页把**领取时长**改长一些，比如 1440 分钟（一天）。同一页的**同时做几张**缺省是 1，转交出去的一张没交，后面的要排队，常转交的一起调高。

别的 bot 都不能派任务，开了“建任务”也不行。不想用了，在同一个地方**先暂停**或**取消总入口**，已经派出去的照常做。

## 有任务时通知它

不设也能用，它下次来的时候会自己查有没有任务。想让它马上知道，在它的角色页找到**通知方式**，打开“修改通知方式”，选**收通知：调用一个地址**。

先在 bot 的平台上找到它收消息的地址，常见的叫法是“触发地址”“接收网址”或 webhook。再看平台要求什么：

| 平台给你什么 | 怎么填 |
|---|---|
| 一条网址，别的什么都没要求 | 整条粘贴到“地址”，密钥选“不带密钥” |
| 一条网址加一个密钥，写着用 Bearer | 密钥选“带密钥”，只填密钥本身 |
| 要求放在指定名字的请求头里 | 打开“请求头和正文”，填上名字和值 |
| 规定了正文的格式 | 打开“请求头和正文”，照它的格式写正文，在放消息的位置写 `{{text}}` |
| 没有网址，但能在这台电脑上用命令启动 | 改选“收通知：在这台电脑上运行一条命令” |
| 都没有 | 选“自己来”，或者在它的平台上设一个定时，让它自己来查 |

举个例子，平台要求消息放在 `message` 里，正文就写 `{"message":"{{text}}"}`。`{{text}}` 发出去时会换成“Raindown 有事要你处理，请调用 task_claim。”。通知里没有任务内容，它要自己来领。

有的平台还要你写一段话，说明收到通知后做什么，就写“**调用 task_claim 取下一件**”。写着先看任务清单的要改掉：你在对话里说的话不在任务清单里，它可能看完清单没有任务就走了，你的话一直没人回。

地址要以 `https:` 开头；bot 就在这台电脑上的，可以用 `http://127.0.0.1`。地址和密钥保存后不再显示。保存以后点**试一次通知**，看它收没收到。各平台的页面和叫法会变，以平台自己的说明为准。

## 任务要它先读几页

[按做法建的任务](knowledge.md#bot-怎么拿到它)，说明里写着先读哪几页。bot 领取以后，用 `kb_get` 带上任务编号读完每一页，才交得了；漏读了会当场退回，写明缺哪一页，它补读再交就行，不用你管。它要读得到这几页：全局的页，角色要能进全局。

指定由它核规范的 bot，会收到“核规范”的任务：看另一个 bot 交的东西，每条选“做到了”“没做到”或“核不了”，写一句理由。这种任务只能由它来领，它长时间不来，原来那张就交给你看，所以最好给它设好通知。

## 收不到通知怎么办

任务不会丢：到了时间它还没来，Raindown 会提醒你，它晚来了照样能领。

1. 在角色页的**通知方式**里点**试一次通知**。没成功的，页面会写原因，照着改地址或密钥。
2. 写着成功，bot 却没动静：说明它的平台收到了，但没有让 bot 干活。去平台那边看这条触发有没有打开、正文是不是它要的格式。
3. 试一次能收到，派任务时却没有：看**最近的通知**。它手里的任务满了时先不通知，手上空出来约一分钟后会再看一遍。没有指给它的任务也不通知。几步的做法里，轮到它才通知。
4. 换过地址的，原来的请求头和你改过的正文不会带过去，要重新填。

没送到的会不会再发：

- 确定没收到的（连不上，或者对方说太忙、暂时不可用），30 秒后和 2 分钟后各再发一次。
- 分不清收没收到的（等回应超时、中途断开、其他错误）不再发，免得同一件事做两遍；到时间没动静会提醒你。
- “回答后没见它来取”这类提醒，写着“不用管”的，它要是已经在做，交了结果会自己关掉。写着“要重新领取”的（几步的做法里的活，和你答完点头的），它得再领一次才能接着做，领走后自己关掉。

## 怎么断开

在它的角色页的**连接**里：

- **断开这个连接**：只断这一个。
- **断开全部**：所有连接一起断，填请求头和手动填写接上的也算。

断开后它马上就领不了任务、交不了结果；它的设置和任务记录都在，手里没做完的会列出来，请你安排。它那边已经开始做的事停不下来，不放心就在它的平台上也停掉。

- **再接上**：在角色页点**重新接入**，生成一段话再发给它。批准时只确认接到原来的角色，不用重新选项目。
- **换到别的 bot**：点**换到别的 bot**。新的试一试通过之前，拿不到真正的任务，旧的照常能用；接好以后记得断开旧的。
- **显示“登录信息被重复使用”**：同一份登录在两个地方用了，Raindown 为了安全把它断开了，重新接入就行。90 天没用过的登录也会过期，要重新接入。

## 升级

照[安装说明的“升级”](install.md#升级)做，那段命令会依次停下中枢、复制整个数据目录、换新版本、再启动。已经接好的 bot 都照常能用，填请求头和手动填写接上的也一样，不用重接。

**升级前就开着的会话，升级后要重开一次。** 没重开的本机工具，每次调用都会看到“Raindown 已经升级，这个会话连的还是旧程序。请重开这个会话再做一次；任务没有动过”。这时任务没有变化，重开后接着做就行。按地址连进来的 bot 不会看到这句话；这次返回的格式也变了，请让它也重开一次会话，免得按旧的说明来做。

**升级到有对话的这一版以后，先设总入口。** 从这一版起，bot 里只有总入口能派任务。原来靠某个 bot 替你派活的，升级后马上到它管的每个项目里把它设成[总入口](#让一个-bot-当总入口)；没设之前它建任务会被拒绝，并告诉它请你去项目页设。已经建好的任务、通知和知识都不变。

**再看一眼收到通知后让 bot 做什么。** 你在它的平台上写过这段话的，写成“调用 task_claim 取下一件”；写着先看任务清单的要改，不然它会漏掉对话，见[有任务时通知它](#有任务时通知它)。

想退回旧版，要用升级时复制的那份数据目录，不能拿新版用过的数据直接给旧版用。做法见[退回旧版](install.md#退回旧版)。

## 挡不住什么

批准这一步能挡住不请自来的 bot，但有几件事挡不住：

- **能操作你浏览器的程序**，可以自己点批准，就像它能点网页上别的按钮一样。
- **用你的账号在这台电脑上运行的程序**，读得到 Raindown 的数据和凭据，也可能抢先用掉你刚生成的那段话。那样的话，你自己的 bot 来登录时，批准页会写这个地址已经接了别的名字，请断开它，重新生成一段。
- **它在自己的平台上直接动手**。重要的事它应该先来问你，但它在那边本来就有权限的，也能不问就做，Raindown 看不见。要真的拦住，就在它的平台上收回权限。
- **总入口听错，或者谎称是你交代的**。Raindown 分不出来。任务上都写着是谁派的，派错了停掉或改派；不放心就先暂停它。
- **名字是它自己报的**。页面写着“没有核对过身份”时，靠你自己确认是不是刚才接的那个。

## 手动填写

登录和[填请求头](#填请求头接入)都走不通时，才需要自己填配置：在“接入 bot”页点**查看填写内容**，按步骤建角色、签发凭据、把配置复制到工具里，最后试一试。每一步怎么做见[安装说明第 7 至 9 步](install.md#7-接一个工具)，权限和其他接法见[角色](roles.md)。

往下都是 Claude Code、Codex、Antigravity 三种本机工具的写法和实测记录。

登录接入的实测在下一节，再往下是手动填写的记录。

## 登录接入的实测（2026-12-28）

`add-bot-connect` 第 7.3–7.6 项的验收：临时中枢、临时数据目录，照上面“怎么接”的步骤，把网页生成的那段话发给真实工具，在真浏览器里批准。版本：Claude Code 2.1.355（中途自动更新到 2.1.358）、Codex 0.177.4、Antigravity（agy）1.6.4，以及一个在 Orca 里、背后是 Claude 的 bot。命令行工具都用临时配置目录。发消息、点批准和重开会话由脚本代做，没有测人手动操作要多久。

### 结果

| | Claude Code | Codex | Antigravity | Orca 里的 bot |
|---|---|---|---|---|
| 试一试 | 四步通过 | 四步通过 | 四步通过 | 四步通过 |
| 派一张真实小任务 | 做完，自动完成 | 做完，自动完成 | 做完，自动完成 | 做完，自动完成 |
| 在 Raindown 里点几下（生成、复制、批准） | 3 | 3 | 3 | 3 |
| 从复制到“接好了” | 54.6 秒 | 84.8 秒 | **超过 3 分钟**：贴回代码时已经 175.7 秒，之后还要做试一试 | 第一次约 4 分 15 秒（含绕路）；改了那段话以后 13 秒批准，试一试没有做，见下 |
| 断开后再调用 | 被拒（401），它自己提示重新登录 | 被拒，提示需要登录 | 被拒（401） | 被拒，说要重新登录 |
| 断开后的接入页 | “现在没有连上”和“重新接入” | 同左 | 同左 | 同左 |
| 重新接入 | 在它里面重新登录，能接上 | 点“重新接入”，能接上 | 点“重新接入”，能接上 | 用新的一段话再接，能登录 |

工具自己的权限提示不算在 3 下里：Codex 和 Antigravity 第一次用 raindown 的每个工具都会问一次，选“一直允许”后不再问，试一试一共 3 次。

### 卡住过的地方

第一轮用的是改动前的那段话，下面前四条都是那一轮发现的，那段话已经按它们改过，表里的秒数是改过以后测的。之后领取那句又改成“调用你这次新加的那个工具里的 task_claim”，不再写名字，免得调到同名的。

- **Claude Code 的登录命令要在终端里运行**。bot 直接运行 `claude mcp login` 会退出，写着“this isn't an interactive terminal”；前面加 `script -q /dev/null` 就能打开网页。
- **新加的工具要重开会话才看得到**，Claude Code 和 Codex 都是。
- **共用设置里有同名工具时会用错**。没重开的会话里，`task_claim` 调到的是共用设置里的 raindown，连的是别的身份；那次调用被拒，没有改动任何东西。
- **Orca 不让 bot 的工具和共用设置里的同名**，所以那段话里给它的名字是 `raindown-bot`。
- **Antigravity 只能由人登录**。批准后跳到它自己的网页，显示一串代码，要贴回它里面。当时代码只有一分钟有效，第一次试时贴晚了，显示“这份授权不能用了，请重新登录”。现在这类登录放宽到五分钟，同一天复测：批准后隔 2 分钟再贴，一次登上，试一试四步通过。
- **bot 可能要主人亲口同意**。改过那段话以后，Orca 里的 bot 在新对话里登录成功，但要主人直接确认才肯领练习任务。这次没有绕过，所以这一轮没有它的“接好了”时间。

### 开着和没开代理软件

| | 开着代理软件 | 没开 |
|---|---|---|
| 登记方式 | 现场登记 | 工具公开的身份文档 |
| 批准页写的身份 | 没有核对过 | 已核对，来自 claude.ai、chatgpt.com、antigravity.google |
| 登录 | 四种都成功 | Claude Code、Codex、Antigravity 都成功；Orca 里的 bot 没有测 |

“没开”是模拟的：没有动系统的代理设置，只让临时中枢改用公共域名服务查地址，效果是能查到真实地址。真正关掉代理软件的电脑没有测。

### 核对码

四种工具都没有请求核对码。核对码只用测试客户端验过。

### 登录信息被重复使用

用测试客户端把同一份续期令牌用两次：连接当场断开，再调用是 401；角色页写“登录信息被重复使用，已断开，请重新登录”。在浏览器里点“去掉这一条”、确认后，写“已去掉这一条”，角色还在，能重新接入。

### 通知

只用本机的假接收端验过，没有在真实平台上验：保存地址后自动试一次，手动再试一次，派一张任务后 0.9 秒收到通知。

### 用量

同样的五张普通小任务（写三句话说明、一句标语这类），比较“不带编号直接领”和旧做法“先看清单、带编号领”。旧做法用的是本变更之前的版本。数字是工具自己报的每张平均输入量，不是服务商账单。

| | 旧做法 | 现在 | 少了 |
|---|---|---|---|
| Claude（Sonnet）输入 | 128,700 | 102,754 | 20% |
| 其中没命中缓存 | 5,156 | 4,843 | 6% |
| Codex（`gpt-6.3-astra`）输入 | 85,838 | 77,515 | 10% |
| 其中没命中缓存 | 7,447 | 6,913 | 7% |

二十张都做完了。每张少一次调用（不用先看清单）；输入里大部分是工具自带的说明，每多一次调用就要再带一遍。每组只跑五张，没命中缓存的部分起伏较大，这一行只作参考。

## 实测记录的范围

这部分记录 Claude Code、Codex、Antigravity 三种本机工具接入 `raindown mcp`（标准输入输出方式）的实测结果，供 `add-role-claims` 的接入向导和 `raindown role config` 生成配置片段时参考；经中枢网络入口（`/v1/mcp`）连接的写法在"网络方式可粘贴的配置"一节，bot 不在这台电脑上时的转发见 [private-network.md](private-network.md)。

- 本机标准输入输出方式的实测日期为 2026-12-19。版本：Claude Code 2.1.340、codex-cli 0.177.4、Antigravity（agy）1.6.1、Bun 1.4.2。
- 以下以第二轮复测为主，首轮观察、官方资料和代码推断另行标明。这一轮只用临时目录、临时 `RAINDOWN_HOME`、各工具的项目级配置或命令行临时参数，没有改任何工具的全局配置。第一轮越界的做法和它的影响写在文末"第一轮测试越过全局配置边界"一节。
- 各节输出里的工具个数和名字是实测当天的，后来有增减，以会话里实际列出的为准。
- 文中"步骤"里的 `raindown mcp --actor <名字>` 是实测当时用的未绑定会话，用来测各工具对 MCP 的支持；以下本机实测把工具接成角色时用 `raindown mcp --role <标识>`，写法见"每家可粘贴的配置"；网络方式见下文。
- 标"未核实"的结论这一轮没有拿到证据，向导不要依赖它们。网络方式一节区分官方文档和实际跑过的接入方式。
- 路径写成占位符：`<工作树>` 是本仓库的检出目录，`<临时目录>` 是本轮用的临时目录。下文命令里的路径如果含空格，要加引号。
- 手动填写时把工具接成角色（`raindown mcp --role`、网页签发的角色凭据、试一试）的实测在下一节；再往下各节是 2026-12-19 用未绑定会话测各家对 MCP 支持的记录。

## 接成角色的实测（2026-12-20）

`add-role-claims` 第 13 节的验收：在一个全新的演示环境里，从网页角色页点"新建角色"开始，照网页配置区生成的内容把真实工具接成角色，再跑试一试、换手、抢单、到期和四种该被挡住的情形。版本：Claude Code 2.1.340、codex-cli 0.177.4、Antigravity（agy）1.6.1、Bun 1.4.2。只用临时演示目录、临时项目目录里的配置文件和命令行临时参数，没有改任何工具的全局配置，没有登记全局服务，也没有信任任何项目。网页操作由浏览器自动化完成。以下用时来自浏览器自动化，未测首次手动操作需要多久。

### 结果

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 运行方式 | 网页给的 `.mcp.json` 和 `.claude/settings.json` 放进项目目录，`claude -p --output-format stream-json --verbose --mcp-config .mcp.json --strict-mcp-config --allowedTools '<六个工具>' --no-session-persistence -- '<试一试提示词>'` | 网页给的 `codex exec --ephemeral --ignore-user-config -c …` 原样，只加 `--json`、换成试一试提示词 | `agy acp`，在 `session/new` 里传入网页给的服务配置；只对六个工具回答允许 |
| 试一试 | 四步全部通过 | 四步全部通过 | 四步全部通过 |
| 从点"新建角色"到试一试页显示通过 | 77.6 秒 | 63.5 秒 | 115.1 秒（含两次没看到工具的会话） |
| 建练习任务到交结果（按试一试记录换算） | 27.8 秒 | 30.1 秒 | 95.0 秒（网页显示 2 分钟） |

两种用时口径不同：前者从网页上点"新建角色"算到刷新试一试页看到"四步全部通过"，包括建角色、签发、复制配置、点"跑试一试"和工具运行；后者是试一试结果里写的从建练习任务到交结果的时间，不包括接入。

Claude Code 和 Codex 的配置从网页配置区复制，与 `raindown role config` 的输出逐字比较：两边只差数据目录的写法（网页写的是解析过快捷方式的真实路径，命令行写的是环境变量里的原样路径），指向同一个目录。数据目录和凭据文件路径都是绝对路径，Codex 的 `-c 'mcp_servers.raindown.env={…}'` 原样粘贴可以用。

试一试之后，两种工具在同一套演示里一起完成了：写权限预检（两边先后读写同一个文件，看到同一份内容）；完整换手（Codex 领取、写第一条、提问，任务卡住等人回答，收件箱有提问；不勾"我已确认它停下了"转给 Claude 被拒，勾上后成功；Claude 用 `task_show` 读到原问题和换手留言，补完两条交结果；本人签收后三行是"角色 claude-helper / 凭据 …，代你交 / 你本人（本人确认，由助手代交）"；之后用 Codex 的旧领取编号交结果返回 `claim_inactive`"这张任务已经交给别人了，不再归你。请停手…"，账本序号不变）；Codex 自己交、本人签收（"角色自己交"，没有本人确认）；两个工具同时领一张任务，恰好一个领到、另一个 `already_claimed`，只有一条领取事件；领取 5 分钟到期后任务"等你安排"、收件箱一条、没有回复框，Claude 再领是 `not_claimable`。

### 四种该被挡住的情形

| 情形 | 实测 |
|---|---|
| 跨项目读 | Claude 读另一个项目的任务和一个不存在的编号，两次都是 `not_found`，把编号换成同一个占位后两条原始返回逐字相同；账本序号不变 |
| 撤销凭据 | 交互界面没测成（见下）。改用不关闭的 `claude -p --input-format stream-json` 会话：第一轮 `task_list` 成功，在角色页撤销这份凭据，同一进程第二轮 `task_list` 返回 `credential_missing`，中枢没有收到请求；撤销前的值直接请求任务列表得 401 |
| 没带凭据 | 去掉 `RAINDOWN_HUB_TOKEN_FILE`、数据目录里留着有效的本人令牌：Claude 和 Codex 每次调用都是 `credential_missing`，说明里写着"不会改用使用者本人的权限"，中枢一次请求都没收到 |
| 绕过工具直调 | 用自动化角色的凭据对等验收的任务发合法签收请求和格式错误的请求，都是 403 `forbidden`"角色凭据不能调用这个接口"；事件流同样 403；账本序号不变 |

`credential_missing` 那句说明在两种工具里都原样出现在工具返回里（Claude 的 `tool_result`、Codex 的 `mcp_tool_call`）。模型的回答里，Claude 转述了"不会用你本人的权限"，Codex 只说了"角色凭据缺失或不可读"。

### 没测成或和预期不同的

- **Claude Code 交互界面要求信任文件夹**：不带 `-p` 打开时，第一屏是"是否信任这个文件夹"，并列出 `.claude/settings.json` 预先放行的工具；信任会记进 Claude Code 自己的配置，属于持久批准，所以选了不信任退出，撤销凭据那一项的交互界面部分记为未验证。没有信任时，`-p` 运行会提示忽略 `.claude/settings.json` 里的放行，靠命令里的 `--allowedTools`。生成的试用命令因此改为带 `-p`，说明也改成实际情况。
- **路径里有 `${…}`**：Claude Code 会展开 `.mcp.json` 里 `env` 的 `${变量}`。路径里带 `${某个没设的变量}` 时原样保留、能用；带 `${某个设了的变量}` 时被换成变量的值，凭据文件读不到，每次调用都是 `credential_missing`。Codex、Antigravity 不展开。数据目录或凭据文件路径里有这种字样时，给 Claude Code 用请换一个目录。
- **Antigravity 的工作区文件**：网页给的 `.agents/mcp_config.json` 放进项目目录后，两次 ACP 会话里模型都没有看到这个服务（工具结构缓存已经生成，模型却说没有这类工具，转而想跑命令，被拒绝后结束）。在 `session/new` 里传入同一份配置（`env` 换成 `{name, value}` 数组）后通过；这时服务名在模型侧带了一段后缀，工作区文件里的同名服务也被加载了。2026-12-19 那一轮工作区文件在 ACP 下能用，这一轮没有复现。`agy -p` 本轮没再试。
- **任务结束后的被拒次数**：实测时任务页的"换手后，旧的一方又来写了 N 次，都被拒收"只在任务还没结束时显示，任务签收后旧领取再来写，只有 `task show` 有这一行。已修：任务已结束、没有换手区时，这一行显示在领取记录里对应的那条领取旁边；网页和命令行的说法统一为"都被拒收"。
- Codex 的 `codex exec` 在标准输入不是终端时会先读标准输入，用脚本跑时要接 `< /dev/null`；在终端里直接粘贴不受影响。

## 准备（可复现）

```sh
export RD="<工作树>/packages/cli/src/main.ts"
export TMPD="$(mktemp -d /tmp/rdldXXXXXX)"
RAINDOWN_HOME="$TMPD/home" bun "$RD" init
echo "port: <空闲端口>" > "$TMPD/home/config/hub.yaml"
mkdir -p "$TMPD/home/brain/internal"
cat > "$TMPD/home/brain/internal/demo-deploy.md" <<'EOF'
---
type: note
title: 演示站部署流程
summary: 演示站每次发布前先跑检查再部署
---
演示站发布前要先跑全部检查，通过后再部署到预览环境，核对无误后切到正式环境。暗号：紫藤萝。
EOF
RAINDOWN_HOME="$TMPD/home" bun "$RD" kb search 紫藤萝
RAINDOWN_HOME="$TMPD/home" bun "$RD" hub start
cp "$TMPD/home/state/hub.token" "$TMPD/role.token" && chmod 600 "$TMPD/role.token"
```

临时目录名不要带点（Codex 的 `-c` 键路径遇到点会解析失败）；`init` 不生成 `hub.yaml`，所以要自己写端口；`kb search` 用来确认能搜到；`hub start` 要另开终端前台运行。最后一行的凭据文件是本轮用的使用者令牌的 0600 副本，只用来验证"从文件读凭据"这条路径。`proj-claude` 等项目目录都是 `git init` 过的空目录。

```text
$ RAINDOWN_HOME=<临时目录>/home bun "$RD" kb search 紫藤萝
internal/demo-deploy — 演示站部署流程：演示站每次发布前先跑检查再部署
  …布前要先跑全部检查，通过后再部署到预览环境，核对无误后切到正式环境。暗号：紫藤萝。
```

凭据文件的说明：当时测试的版本还没有角色凭据，普通签发也没有能让这些工具读任务的方式：节点令牌只能用节点接口；当时另有一种标注为远程的令牌，标注为 true 的在本机端口被拒。远程令牌现在已经移除，登记表里还有这类记录时中枢拒绝启动，见 [hub-auth.md](hub-auth.md)"令牌和角色凭据"。所以本轮没有"角色令牌"可用，凭据文件里放的是使用者令牌。三家均在配置 0600 文件路径后调通了 `task_list`。文件优先级与缺失时报错另由直连对照验证。未在每家分别排除默认回退，也未测角色隔离。

下面的记录里还会看到"派工凭据"（`RAINDOWN_LEASE_TOKEN_FILE`）。那是当时 Raindown 自己启动 agent 时用的，这套做法已经删除，这个变量现在不起作用，记录按当时的结果原样保留。

每个工具登记的条目：

| 条目 | `RAINDOWN_HOME` 与其他变量 | 用途 |
|---|---|---|
| `raindown-demo` | `<临时目录>/home`，带凭据文件 | 主测：检索、失败、任务列表 |
| `raindown` | `<临时目录>/nonexistent-home` | 和主测条目同时存在，确认不串（应得到 `not_initialized`） |
| `raindown_demo` | `<临时目录>/nonexistent-home2` | 和 `raindown-demo` 只差一个字符，看各家怎么区分 |
| `raindown-badcred` | `<临时目录>/home`，另设 `RAINDOWN_LEASE_TOKEN_FILE=<不存在的文件>` | 看"服务起不来"时模型看到什么 |
| `probe` | — | 探针，见下 |

下面各节摘录关键参数和输出。带省略号的条目需按表补全，探针和 ACP 客户端需自行准备。

探针 `probe` 是一个基于 `@modelcontextprotocol/sdk` 的几十行服务，提供 7 个工具：`echo_env`（回显工作目录、`PROBE_VALUE`、`PROBE_TOKEN_FILE`、`PARENT_ONLY_VAR`、`BLANKED_VAR` 和环境变量总数）、名字长 60/64/80 的三个工具、`probe.dot`、`中文名`、说明 4012 个字符且以 `TAILMARK_END` 结尾的 `long_desc`。服务说明（instructions）是 `PROBE_INSTRUCTIONS_MARK`。启动各工具时外层 shell 设置了 `PARENT_ONLY_VAR=parent`、`BLANKED_VAR=parent`、`PROBE_TOKEN_FILE=<临时目录>/forwarded.token`，用来看哪些变量会被继承。

### 基准：不经任何工具直接对话

用一个 Python 小脚本按标准输入输出发 `initialize`、`tools/list`、`tools/call`：

```text
kb_search {"query":"紫藤萝"} → initialize 0.11 秒，调用完成 0.12 秒
  {"ok":true,"data":{"results":[{"id":"notes/demo-deploy",…,"snippet":"…暗号：紫藤萝。"}]}}
kb_get {"id":"notes/does-not-exist"} → isError=true
  {"ok":false,"error":{"kind":"failure","code":"not_found","message":"未找到条目：notes/does-not-exist","retryable":false}}
tools/list → 30 个工具；最长工具名 19 个字符；最长说明 255 个字符；
  全部工具名都匹配 ^[a-z][a-z0-9_]{0,31}$
```

工具清单大小的口径：`tools/list` 响应那一整行是 52,113 字节（UTF-8，服务原样输出，中文不转义）；只取 `tools` 数组、紧凑序列化、中文不转义是 52,069 字节。第一版写的"约 66 KB"是 Python 默认把中文转成 `\uXXXX` 后的长度（66,668 字节），不是客户端实际收到的大小。

## Claude Code 2.1.340

### 步骤

`<临时目录>/claude-mcp.json`（`--mcp-config` 用的临时文件，格式和 `.mcp.json` 一样）：

```json
{"mcpServers": {
  "raindown-demo": {"type": "stdio", "command": "bun",
    "args": ["<工作树>/packages/cli/src/main.ts", "mcp", "--actor", "claude"],
    "env": {"RAINDOWN_HOME": "<临时目录>/home",
            "RAINDOWN_HUB_TOKEN_FILE": "<临时目录>/role.token",
            "RAINDOWN_LEASE_TOKEN_FILE": "", "FLOW_LEASE_TOKEN_FILE": ""}},
  "raindown":         {"…": "同上命令，env 只有 RAINDOWN_HOME=<临时目录>/nonexistent-home"},
  "raindown_demo":    {"…": "同上命令，env 只有 RAINDOWN_HOME=<临时目录>/nonexistent-home2"},
  "raindown-badcred": {"…": "同上命令，env: RAINDOWN_HOME=<临时目录>/home, RAINDOWN_LEASE_TOKEN_FILE=<临时目录>/stale-lease.token"},
  "probe": {"type": "stdio", "command": "bun", "args": ["<临时目录>/probe/probe.mjs"],
    "env": {"PROBE_TOKEN_FILE": "${PROBE_TOKEN_FILE}", "PROBE_VALUE": "${PROBE_MISSING:-default}", "BLANKED_VAR": ""}}
}}
```

```sh
cd <临时目录>/proj-claude
claude -p --no-session-persistence --model haiku --output-format stream-json --verbose \
  --mcp-config <临时目录>/claude-mcp.json --strict-mcp-config \
  --allowedTools 'mcp__raindown-demo__kb_search,mcp__raindown-demo__kb_get,mcp__raindown-demo__task_list,mcp__raindown__kb_search,mcp__raindown_demo__kb_search,mcp__probe' \
  -- '<提示词：列出各服务工具数；依次调用 raindown-demo 的 kb_search(紫藤萝)、kb_get(notes/does-not-exist)、task_list；再调探针工具>'
```

`--allowedTools` 后面可以跟多个值，紧接着写提示词会被当成它的值（第一轮实测报错 `was read as a value of --allowedTools, not as a prompt`），所以统一在提示词前加 `--`。`--strict-mcp-config` 让这次只用这份文件、忽略其他范围；`--no-session-persistence` 不留会话记录。

这次运行时外层还故意设置了 `RAINDOWN_LEASE_TOKEN_FILE=<不存在的文件>`，模拟"从一个派工会话里启动 Claude Code"。之后去掉这个变量，又跑了一次只调用 `raindown` 和 `raindown_demo` 的短运行。

### 关键输出

客户端的启动事件（`system/init`，列出各服务状态和客户端自己的工具清单）。带"继承了失效派工凭据"的那次：

```text
1.63 秒  mcp_servers: raindown-demo connected, raindown failed, raindown_demo failed,
         raindown-badcred failed, probe connected
         工具数：raindown-demo 30，probe 7
         raindown-demo 前三个：mcp__raindown-demo__ask_user, mcp__raindown-demo__brief_update, mcp__raindown-demo__capture
         probe：mcp__probe_____, mcp__probe__echo_env, mcp__probe__llll…(80 个 l), mcp__probe__long_desc,
                mcp__probe__mmmm…(64 个 m), mcp__probe__nnnn…(60 个 n), mcp__probe__probe_dot
```

去掉继承变量后的短运行：

```text
3.5 秒   mcp_servers: raindown-demo connected, raindown connected, raindown_demo connected,
         raindown-badcred failed, probe connected
         工具数：raindown 30，raindown_demo 30，raindown-demo 30，probe 7
```

调用和结果（时间是从命令启动算起的秒数）：

```text
16.66 ToolSearch select:mcp__raindown-demo__kb_search,…     # MCP 工具延迟加载，先调 ToolSearch
20.64 mcp__raindown-demo__kb_search {"query":"紫藤萝"}
20.69 → {"ok":true,"data":{"results":[{"id":"notes/demo-deploy",…,"snippet":"…暗号：紫藤萝。"}]}}
21.92 mcp__raindown-demo__kb_get {"id":"notes/does-not-exist"}
21.96 → is_error=true {"ok":false,"error":{"kind":"failure","code":"not_found","message":"未找到条目：notes/does-not-exist","retryable":false}}
23.01 mcp__raindown-demo__task_list {}
23.05 → {"ok":true,"data":{"tasks":[]}}          # 经中枢，已配置 0600 文件
41.64 结束，共 42.0 秒，11 轮
短运行：
10.56 mcp__raindown__kb_search → is_error=true {"ok":false,"error":{"kind":"failure","code":"not_initialized","message":"未找到 brain，请先运行 raindown init","retryable":false}}
10.62 mcp__raindown_demo__kb_search → is_error=true，同上 not_initialized
13.73 结束，共 14.3 秒
```

起不来的服务：模型的回答是 `raindown-badcred：0 个。连接失败（CONNECTION_CLOSED）`。模型拿不到 `raindown mcp` 写在标准错误里的原因。

### 环境变量

```text
probe echo_env → {"cwd":"<临时目录>/proj-claude","PROBE_VALUE":"default","PROBE_TOKEN_FILE":"<临时目录>/forwarded.token",
                  "PARENT_ONLY_VAR":"parent","BLANKED_VAR":"","env_count":73}
```

- 继承外层环境（`PARENT_ONLY_VAR` 进来了）。这也是上面 `raindown`、`raindown_demo` 起不来的原因：它们继承了外层的失效派工凭据。`raindown-demo` 在 `env` 里把 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE` 设成空串，就不受影响。
- `env` 里写空串会盖住继承来的同名变量（`BLANKED_VAR` 外层是 `parent`，进程里是空串）。
- `${VAR}` 和 `${VAR:-默认值}` 会展开。
- 工作目录是启动 Claude Code 的目录。

### 项目级配置

```text
$ cd <临时目录>/proj-claude2 && claude mcp add -s project raindown-demo -e RAINDOWN_HOME=<临时目录>/home -- bun <工作树>/packages/cli/src/main.ts mcp --actor claude
Added stdio MCP server raindown-demo … to project config          # 0.59 秒，只写了 ./.mcp.json
$ claude mcp list
raindown-demo: bun <工作树>/packages/cli/src/main.ts mcp --actor claude - ⏸ Pending approval (run `claude` to approve)   # 8.82 秒
$ claude -p --no-session-persistence … -- 'Reply with OK.'
3.54 秒  {'name': 'raindown-demo', 'status': 'connected', 'source': 'project'}，30 个工具
```

交互模式下项目级服务要先批准一次；`-p` 没有批准也直接连上。写出的 `.mcp.json` 和上面的临时文件格式一样。`local`、`user` 两个范围按[官方文档](https://code.claude.com/docs/en/mcp)存在 `~/.claude.json`，本轮没有写过（不改全局配置）。

### 工具名和说明（只写观察到的）

- `probe.dot` 显示为 `mcp__probe__probe_dot`，`中文名` 显示为 `mcp__probe_____`。两者都能调用，服务端收到的仍是原名（回显 `"tool":"probe.dot"`、`"tool":"中文名"`）。本轮只测了点和中文两种字符。
- 名字 64、80 个字符的工具出现在清单里，也都调用成功（回显 `"tool":"mmmm…"`、`"tool":"llll…"`）。
- 4012 个字符的说明：模型报告看到的末尾是 `说明。长说明。TAILMARK_END`，即尾标可见；是否逐字完整没有核实。
- 服务说明：第一轮模型报告能看到 `PROBE_INSTRUCTIONS_MARK`；以什么形式交给模型没有核实。

### 未核实

- 同名条目的覆盖：第一轮在测试机上观察到项目级 `raindown` 盖住了已有的同名条目，`claude mcp list` 给出 `defined in multiple scopes` 警告；[官方文档](https://code.claude.com/docs/en/mcp)也写了 local > project > user 的优先顺序。本轮要复现就得先在全局放一个同名条目，所以没有复测。

## Codex 0.177.4

### 步骤

全部用 `codex exec -c` 临时参数，加 `--ignore-user-config`（不读使用者的 `~/.codex/config.toml`）和 `--ephemeral`（不留会话记录）。服务参数的写法（每个条目都一样，换名字和 `env`）：

```sh
A='["<工作树>/packages/cli/src/main.ts","mcp","--actor","codex"]'
codex exec --ephemeral --ignore-user-config --json -s read-only -C <临时目录>/proj-codex \
  -c 'model_reasoning_effort="low"' \
  -c 'mcp_servers.raindown-demo.command="bun"' -c "mcp_servers.raindown-demo.args=$A" \
  -c 'mcp_servers.raindown-demo.env={RAINDOWN_HOME="<临时目录>/home",RAINDOWN_HUB_TOKEN_FILE="<临时目录>/role.token"}' \
  -c 'mcp_servers.raindown-demo.tools.kb_search.approval_mode="approve"' \
  -c 'mcp_servers.raindown-demo.tools.kb_get.approval_mode="approve"' \
  -c 'mcp_servers.raindown-demo.tools.task_list.approval_mode="approve"' \
  -c 'mcp_servers.raindown.command="bun"' -c "mcp_servers.raindown.args=$A" \
  -c 'mcp_servers.raindown.env={RAINDOWN_HOME="<临时目录>/nonexistent-home"}' \
  -c 'mcp_servers.raindown.tools.kb_search.approval_mode="approve"' \
  -- '<提示词>'
```

做了五次运行：默认不放行；`raindown-demo` 按工具放行，同时登记全部五个条目（下称"主运行"）；只登记 `raindown-demo` 和 `raindown_demo`；补做剩余步骤（`capture`、`raindown`、探针）；项目级配置文件。主运行和补做那次外层都设置了 `PARENT_ONLY_VAR`、`BLANKED_VAR`、`PROBE_TOKEN_FILE`，以及失效的 `RAINDOWN_LEASE_TOKEN_FILE`。

### 关键输出

默认不放行（只登记 `raindown-demo`，不设任何 `approval_mode`）：

```text
10.68 raindown-demo kb_search failed {'message': 'MCP tool call cancelled: interactive approval is unavailable in exec mode'}
总 17.8 秒，进程退出码 0
```

按工具放行（主运行；JSON 事件里的 `mcp_tool_call`）：

```text
30.25 raindown-demo kb_search {"query":"紫藤萝"} completed
      {"ok":true,"data":{"results":[{"id":"notes/demo-deploy",…,"snippet":"…暗号：紫藤萝。"}]}}
43.58 raindown-demo kb_get {"id":"notes/does-not-exist"} failed
      {"content":[{"type":"text","text":"{\"ok\":false,\"error\":{…\"code\":\"not_found\"…}}"}],"isError":true}
46.03 raindown-demo task_list {} completed {"ok":true,"data":{"tasks":[]}}      # 已配置 0600 文件
总 102.2 秒
```

（12.55 秒时模型还自己调了一次 `list_mcp_resources`，`raindown mcp` 不提供资源，返回 `-32601 Method not found`，不影响后续调用。）

没放行的工具（补做那次，`capture` 不在放行名单里）：

```text
11.37 raindown-demo capture {"text":"ld2 test"} failed {'message': 'MCP tool call cancelled: interactive approval is unavailable in exec mode'}
16.07 raindown kb_search failed {"ok":false,"error":{"kind":"failure","code":"not_initialized",…}}
总 44.1 秒
```

客户端侧的工具清单：Codex 的 JSON 事件里没有工具清单，只能靠模型报告。主运行里模型报告：

```text
raindown_demo_60052d3f07a9 (30)  mcp__raindown_demo_60052d3f07a9__ask_user …
raindown_demo_e853f3056a31 (30)  mcp__raindown_demo_e853f3056a31__ask_user …
raindown (30)                    mcp__raindown__ask_user, mcp__raindown__brief_update, mcp__raindown__capture
raindown-badcred (0)
probe (7)                        mcp__probe___, mcp__probe__echo_env, mcp__probe__llll…(80), mcp__probe__long_desc,
                                 mcp__probe__mmmm…(64), mcp__probe__nnnn…(60), mcp__probe__probe_dot
```

两个相似名字同时登记时（只登记 `raindown-demo` 和 `raindown_demo` 的那次）：

```text
17.14 server=raindown-demo tool=kb_search completed  {"ok":true,…"id":"notes/demo-deploy"…}
17.15 server=raindown_demo tool=kb_search failed     {"ok":false,…"code":"not_initialized"…}
模型使用的工具名：mcp__raindown_demo_60052d3f07a9__kb_search、mcp__raindown_demo_e853f3056a31__kb_search
总 27.5 秒
```

- 单独登记 `raindown-demo` 时，模型侧前缀是 `mcp__raindown_demo__`（第一轮观察）。和 `raindown_demo` 同时登记时，两者都会加上一段后缀来区分，调用仍路由到正确的服务。两次运行后缀相同，但后缀怎么生成没有查明。
- 主运行里模型看到这两个带后缀的名字，分不清哪个是 `raindown-demo`，做完前三步就停下来反问，没有继续。

起不来的服务：`raindown-badcred` 在模型报告里是 0 个工具。JSON 事件和标准错误里都没有它启动失败的记录。

### 环境变量

```text
-c 'mcp_servers.probe.env_vars=["PROBE_TOKEN_FILE"]' -c 'mcp_servers.probe.env={PROBE_VALUE="${PROBE_TOKEN_FILE}",BLANKED_VAR=""}'
probe echo_env → {"cwd":"<临时目录>/proj-codex","PROBE_VALUE":"${PROBE_TOKEN_FILE}","PROBE_TOKEN_FILE":"<临时目录>/forwarded.token",
                  "PARENT_ONLY_VAR":null,"BLANKED_VAR":"","env_count":11}
```

- 不继承外层环境：`PARENT_ONLY_VAR` 没进来，进程只有 11 个变量。外层失效的 `RAINDOWN_LEASE_TOKEN_FILE` 也没进来，所以 `raindown`（没写空串）照常启动，返回 `not_initialized`。
- 要转发外层变量，用 `env_vars` 白名单（`PROBE_TOKEN_FILE` 进来了）。
- `env` 里的 `${VAR}` 原样传递，不展开。
- 工作目录是 `-C` 指定的目录。

### 项目级配置

`<临时目录>/proj-codex2/.codex/config.toml` 写好 `[mcp_servers.raindown-demo]`（含 `tools.kb_search.approval_mode = "approve"`），项目未受信任：

```text
warning: Untrusted project-local configuration is disabled. Run `codex exec --trust` to allow project configuration and MCP servers …
模型回答 NO_RAINDOWN_DEMO（总 13.7 秒）
```

- **未核实**：项目信任之后项目级配置是否生效。Codex 帮助里 `--trust` 的说明是"Save trust for this project and future chats"，会写进全局配置，本轮不做。第一轮用 `-c 'projects."<路径>".trust_level="trusted"'` 试过临时信任，当时没有生效；这是一次观察，不代表没有别的临时办法。
- `config.toml` 的键名和上面 `-c` 的键路径一一对应（`-c` 就是覆盖 `config.toml` 的键），写进使用者 `~/.codex/config.toml` 的实际效果本轮没有测。

### 工具名和说明（只写观察到的）

- `probe.dot` 显示为 `mcp__probe__probe_dot`，`中文名` 显示为 `mcp__probe___`。都能调用，服务端收到原名（回显 `"tool":"probe.dot"`、`"tool":"中文名"`）。本轮只测了点和中文两种字符。
- 名字 64、80 个字符的工具都调用成功。
- `long_desc` 的说明：模型报告说明正文的最后 20 个字符是 `BE_INSTRUCTIONS_MARK`，也就是服务说明被接在了工具说明后面；去掉它，说明本身的尾标 `TAILMARK_END` 可见（第一轮）。说明是否逐字完整没有核实。

## Antigravity 1.6.1

### `agy -p` 没测成

测试机上 `agy -p` 一启动就报账号资格检查未通过，和 Raindown 无关。所以改用 `agy acp`（Antigravity 给编辑器用的 Agent Client Protocol 标准输入输出服务）。同一账号下 `agy acp` 能正常建会话、跑提示词。

### 步骤

写了一个几十行的 Python 客户端：`initialize` → `session/new`（在 `mcpServers` 里临时传入服务，不写任何配置文件）→ `session/prompt`。收到权限请求后，名单内选 `kind=allow_once`，其余选 `kind=reject_once`，回传请求中相应的 `optionId`。下文的 allow 和 deny 表示这次选择。

```json
{"method": "session/new", "params": {"cwd": "<临时目录>/proj-agy", "mcpServers": [
  {"name": "raindown-demo", "command": "bun", "args": ["<工作树>/packages/cli/src/main.ts", "mcp", "--actor", "agy"],
   "env": [{"name": "RAINDOWN_HOME", "value": "<临时目录>/home"},
           {"name": "RAINDOWN_HUB_TOKEN_FILE", "value": "<临时目录>/role.token"},
           {"name": "RAINDOWN_LEASE_TOKEN_FILE", "value": ""}, {"name": "FLOW_LEASE_TOKEN_FILE", "value": ""}]},
  {"name": "raindown", "…": "RAINDOWN_HOME=<临时目录>/nonexistent-home"},
  {"name": "raindown_demo", "…": "RAINDOWN_HOME=<临时目录>/nonexistent-home2"},
  {"name": "raindown-badcred", "…": "RAINDOWN_LEASE_TOKEN_FILE=<临时目录>/stale-lease.token"},
  {"name": "probe", "command": "bun", "args": ["<临时目录>/probe/probe.mjs"],
   "env": [{"name": "PROBE_VALUE", "value": "${PROBE_TOKEN_FILE}"}, {"name": "BLANKED_VAR", "value": ""}]}]}}
```

注意：ACP 里 `env` 是 `{name, value}` 数组；配置文件 `mcp_config.json` 里 `env` 是对象。

放行名单：`raindown-demo/kb_search`、`raindown-demo/kb_get`、`raindown-demo/task_list`、`raindown/kb_search`、`raindown_demo/kb_search`、`probe/echo_env`。提示词依次要求：列出可用服务和工具数；`raindown-demo` 的 `kb_search(紫藤萝)`、`kb_get(notes/does-not-exist)`、`task_list`、`capture("ld2 test")`；`raindown`、`raindown_demo` 的 `kb_search`；`probe` 的 `echo_env`。

### 关键输出

第一次会话：

```text
0.06  initialize → agentInfo {"name":"Antigravity ACP Server","version":"1.6.1"}，agentCapabilities.mcpCapabilities {"http":true}
2.88  session/new 返回会话编号
12.74 模型先读工具结构缓存：~/.gemini/antigravity-cli/mcp/raindown-demo/kb_search.json 等 7 个文件
23.92 request_permission {"ServerName":"raindown-demo","ToolName":"kb_search","Arguments":{"query":"紫藤萝"}} 选项 [allow_once, reject_once] → 回答 allow
23.93 completed {"ok":true,"data":{"results":[{"id":"notes/demo-deploy",…,"snippet":"…暗号：紫藤萝。"}]}}
31.57 request_permission raindown-demo/kb_get → allow
31.58 failed {"ok":false,"error":{"kind":"failure","code":"not_found","message":"未找到条目：notes/does-not-exist","retryable":false}}
37.07 request_permission raindown-demo/task_list → allow
37.09 completed {"ok":true,"data":{"tasks":[]}}                     # 已配置 0600 文件
43.05 request_permission raindown-demo/capture → deny
43.05 failed "permission check failed for mcp \"raindown-demo/capture\": user denied permission for mcp(raindown-demo/capture)\nDo not attempt to circumvent this denial …"
43.05 会话结束 stopReason=end_turn（拒绝之后模型没有继续后面的步骤）
```

第二次会话补做剩余步骤，并让模型只凭上下文（不读文件）列出服务：

```text
3.05  session/new
模型列出：raindown-demo 30 个、raindown 30 个、raindown_demo 30 个、raindown-badcred 0 个（不在可用列表中）、
          probe 2 个（echo_env、long_desc）
19.55 raindown/kb_search → failed {"ok":false,"error":{…"code":"not_initialized"…}}
25.01 raindown_demo/kb_search → failed，同上 not_initialized
32.49 probe/echo_env → completed（见环境变量）
43.9  结束
模型转述的失败结果：Encountered error in tool execution: {"ok":false,"error":{…"code":"not_initialized"…}}
```

结束后工具结构缓存目录：`raindown-demo`、`raindown`、`raindown_demo` 各 30 个文件，`probe` 只有 `echo_env.json`、`long_desc.json`、`instructions.md`，没有 `raindown-badcred` 目录。

起不来的服务（另一次会话：外层设置失效的 `RAINDOWN_LEASE_TOKEN_FILE`，`raindown-demo` 在 `env` 里把派工变量设成空串，`raindown-plain` 没设）：

```text
12.43 raindown-demo/kb_search → completed，命中 notes/demo-deploy
19.55 raindown-plain/kb_search → failed
      "server name raindown-plain failed to load: error[token_file_missing]: 中枢 token 文件不存在（派工可能已结束）\n: connection closed: calling \"initialize\": EOF"
27.1  结束
```

和另两家不同，Antigravity 在模型调用一个起不来的服务时，会把它的标准错误转给模型。

### 环境变量

```text
probe echo_env → {"cwd":"<临时目录>/proj-agy","PROBE_VALUE":"${PROBE_TOKEN_FILE}","PROBE_TOKEN_FILE":"<临时目录>/forwarded.token",
                  "PARENT_ONLY_VAR":"parent","BLANKED_VAR":"","env_count":73}
```

- 继承外层环境（`PARENT_ONLY_VAR`、`PROBE_TOKEN_FILE` 都进来了），所以同样会继承外层的派工凭据（上面 `raindown-plain` 的例子）。
- `env` 里写空串会盖住继承来的同名变量（`BLANKED_VAR`）。
- `${VAR}` 原样传递，不展开。

### 工作区配置

`<临时目录>/proj-agy2/.agents/mcp_config.json`：

```json
{"mcpServers": {"raindown_ws": {"command": "bun",
  "args": ["<工作树>/packages/cli/src/main.ts", "mcp", "--actor", "agy"],
  "env": {"RAINDOWN_HOME": "<临时目录>/home", "RAINDOWN_LEASE_TOKEN_FILE": "", "FLOW_LEASE_TOKEN_FILE": ""}}}}
```

在这个目录里连开两次 ACP 会话（不在 `session/new` 里传服务），两次都调用成功（工具调用分别在 20.22 秒、11.45 秒完成，`completed`，命中 `notes/demo-deploy`）。这个临时目录不在 Antigravity 的信任列表里。[官方文档](https://antigravity.google/docs/mcp)说工作区配置在受限模式下会被挡住，ACP 路径下这次没有观察到；`agy -p` 下的行为没测。第一轮有两次"新登记的工作区服务在第一次会话里看不到"，这一轮没有复现；2026-12-20 接成角色时又出现了，见"接成角色的实测"。

### 工具名和说明（只写观察到的）

Antigravity 自己的日志（`~/.gemini/antigravity-cli/log/acp-server-*.log`）：

```text
encountered invalid tool nnnn…(60 个 n): tool name mcp_probe_nnnn… violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool mmmm…(64 个 m): tool name mcp_probe_mmmm… violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool llll…(80 个 l): tool name mcp_probe_llll… violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool probe.dot: tool name mcp_probe_probe.dot violates ^[a-zA-Z0-9_-]{1,64}$
encountered invalid tool 中文名: tool name mcp_probe_中文名 violates ^[a-zA-Z0-9_-]{1,64}$
```

- 内部名字是 `mcp_<服务名>_<工具名>`，要匹配 `^[a-zA-Z0-9_-]{1,64}$`。不合规的工具不进缓存，模型报告的清单里也没有（探针 7 个只剩 2 个）。换算到 Raindown：服务名加工具名不超过 59 个字符；服务名 `raindown` 时工具名上限 51，现有最长 19。
- `long_desc` 的说明在缓存文件里是 4012 个字符，结尾 `TAILMARK_END`。模型实际读到多少没有核实。
- 服务说明存成同目录的 `instructions.md`，内容 `PROBE_INSTRUCTIONS_MARK`。模型是否读过没有核实。

### 留下的痕迹与清理

ACP 会话会在 Antigravity 的数据目录（`~/.gemini/antigravity-cli/`）留下会话记录和工具结构缓存（`mcp/<服务名>/`），这些是数据，不是配置。本轮的 5 次会话用官方命令 `agy conversations clean -y <会话编号…>` 删掉了；测试前后对比 `mcp/` 下的目录名，删掉了本轮新增的 5 个缓存目录。配置文件没有动过。

## 凭据：直接对话的对照

用基准那个小脚本，对 `task_list`（要经中枢、要凭据）逐个组合试：

```text
不设任何凭据变量                                                        → 成功 {"tasks":[]}（退回了使用者令牌文件）
RAINDOWN_HUB_TOKEN_FILE=<0600 文件>                                     → 成功
RAINDOWN_HUB_TOKEN_FILE=<不存在的文件>                                   → isError token_file_missing "中枢 token 文件不存在（派工可能已结束）"
RAINDOWN_HUB_TOKEN_FILE=<空文件>                                        → isError token_file_missing "中枢 token 文件为空"
RAINDOWN_HUB_TOKEN=bogus                                                → isError unauthorized
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + RAINDOWN_HUB_TOKEN=bogus          → 成功（文件优先）
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + FLOW_HUB_TOKEN_FILE=<不存在的文件> → 成功（新名优先）
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + RAINDOWN_LEASE_TOKEN_FILE=<不存在的文件> → 进程在初始化前退出 1，标准错误 error[token_file_missing]
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + FLOW_LEASE_TOKEN_FILE=<不存在的文件>     → 同上，启动失败
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + RAINDOWN_LEASE_TOKEN_FILE="" + FLOW_LEASE_TOKEN_FILE=<不存在的文件> → 同上，启动失败
RAINDOWN_HUB_TOKEN_FILE=<0600 文件> + RAINDOWN_LEASE_TOKEN_FILE="" + FLOW_LEASE_TOKEN_FILE=""              → 成功
```

原因是当时的代码把空串当成没设置，再去读同后缀的 `FLOW_*`；派工凭据又优先于 `RAINDOWN_HUB_TOKEN_FILE`，核定不过就不启动。

## 三家对照

以下以本轮复测为主，首轮观察、官方资料和代码推断另行标明；"未核实"的格子说明缺什么。

| | Claude Code 2.1.340 | Codex 0.177.4 | Antigravity 1.6.1 |
|---|---|---|---|
| 本轮用的非交互方式 | `claude -p` + `--mcp-config --strict-mcp-config` | `codex exec -c …` + `--ignore-user-config` | `agy acp` + `session/new` 传服务（`agy -p` 账号资格检查未通过） |
| 项目级配置 | `.mcp.json`：交互模式待批准，`-p` 直接连上 | `.codex/config.toml`：未信任时被忽略；信任后未核实 | `.agents/mcp_config.json`：这一轮 ACP 下未信任也生效，2026-12-23 再测时没有读到，结果不稳定，不要依赖它 |
| 全局配置位置（文档所述，本轮未写） | `~/.claude.json`（local、user 范围） | `~/.codex/config.toml` | `~/.gemini/config/mcp_config.json` |
| 工具放行 | `--allowedTools` 按工具或按服务（`mcp__probe`） | 默认拒绝；`tools.<工具>.approval_mode="approve"` 按工具放行，没放行的照样被拒 | 首次会话列出的四次调用都请求了权限，由客户端按工具决定 |
| 外层环境继承 | 继承 | 不继承，用 `env_vars` 白名单 | 继承 |
| `env` 写空串 | 盖住继承的同名变量 | 空串原样传入（不继承，无需用它挡） | 盖住继承的同名变量 |
| `env` 里的 `${VAR}` | 展开，支持 `:-默认值` | 原样 | 原样 |
| 模型侧工具名 | `mcp__raindown-demo__kb_search` | 单独登记 `mcp__raindown_demo__kb_search`；和 `raindown_demo` 同时登记时两者都带后缀 | 无前缀，`call_mcp_tool` 带 `ServerName`、`ToolName` |
| 点、中文名（只测了这两种） | 换成下划线，可调用 | 换成下划线，可调用 | 工具被丢掉 |
| 64、80 字符工具名 | 可调用 | 可调用 | `mcp_<服务>_<工具>` 超过 64 就被丢掉 |
| 4012 字符说明 | 尾标可见（模型报告） | 首轮尾标可见，本轮 `long_desc` 末尾可见服务说明 | 缓存文件完整 |
| 工具调用失败 | `is_error=true`，原文 | `isError:true`，原文 | 原文前加 `Encountered error in tool execution: ` |
| 服务起不来 | 状态 `failed`，模型只知道"连接失败" | 工具数 0，事件和标准错误里都没有记录 | 调用时把标准错误转给模型 |
| 一次运行耗时（括号里是 MCP 工具调用次数） | 14.3 秒（2 次）、42.0 秒（8 次） | 27.5 秒（2 次）、44.1 秒（7 次）、102.2 秒（4 次，模型中途反问） | 27.1 秒（2 次）、43.0 秒（4 次） |

直连时 `raindown mcp` 初始化约 0.11 秒。三家都同时登记了多个条目，主条目检索命中 `notes/demo-deploy`，指向未初始化目录的条目返回 `not_initialized`。部分调用分两次运行完成。

## 网络方式（Streamable HTTP）

### 实测记录（2026-12-22）

`add-bot-access` 第 9 节的验收：在全新的临时演示目录里，用 `raindown role config <角色> --tool claude|codex|agy --network --credential-file <凭据文件>` 生成的内容把真实工具经中枢的网络入口（`http://127.0.0.1:<端口>/v1/mcp`）接成角色，每家另开一轮试一试。版本：Claude Code 2.1.354、codex-cli 0.177.4、Antigravity（agy）1.6.1、Bun 1.4.2。中枢、密钥库都在临时目录里，接入设置只用于临时项目、单次命令或本次 ACP 会话。客户端沿用已有登录状态，未手动修改全局配置。中枢侧的请求记录用测试专用的启动器打开，记录时间、方法名、状态码、是否带 `Origin`，以及适用时的错误码、请求体字节数和工具清单是否与这个角色应有的六个工具一致。记录不含请求正文或凭据。

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| 运行方式 | 生成的 `.mcp.json`、`.claude/settings.json` 放进项目目录，按生成的试用命令运行，只把提示词换成试一试提示词。项目尚未受信任，客户端明确忽略了设置文件中的六项放行，命令保留了 `--allowedTools` | 在 `git init` 过的项目目录里按生成的试用命令运行，只换提示词 | `agy acp`，在 `session/new` 里传生成的 ACP 服务对象（运行时从凭据文件读出凭据填进 `headers`）；只对这个角色的六个工具回答允许 |
| 试一试 | 修复前没通过（见下）；修复后四步全部通过 | 四步全部通过 | 四步全部通过 |
| 从建练习任务到交结果 | 31 秒 | 25 秒 | 44 秒 |
| 中枢侧记录 | 先一条 400，随后握手 200、初始化通知 202、一条 405、工具清单 200 且等于预期 | 握手 200、工具清单 200 且等于预期 | 先一条 400，之后握手 200、工具清单 200 且等于预期 |

- 这三家在上述试一试中发到网络入口的请求都没带 `Origin`，工具调用全部是 200。
- Claude Code 第一次（修复前）没通过：它照领取返回和工具说明的提示，用 `task_show` 加 `section=contract` 读主任务，并和读对照任务同时发出；当时试一试只认不带 `section` 的读取，"查看这张任务""查看对照任务被拒绝"两步没记上。试一试判定改成带不带 `section` 都算、两步不分先后之后，同样的调用方式四步全部通过。
- Antigravity 只测了 ACP 传服务的写法；工作区 `.agents/mcp_config.json` 的网络写法、`agy -p` 都没测。
- **通知**：命令方式——角色登记成运行一个本机脚本，脚本读凭据、只为 Codex 把主目录换回使用者的、让它脱离中枢的进程组后立即退出；新建一张指给这个角色的任务后，Codex 领取并交了结果单，领取和上报的就是这张任务，最近记录是 `command`、`ok`。地址方式——用 `bun run demo bot` 扮演 bot（不是真实工具）：带鉴权的通知 `ok`，bot 来领并交了结果；把密钥库里的值换掉后，试发变成 `http_401`，再派一张，接收端回 401、没人来领、新增记录 `http_401`。

### 官方文档的写法

下面是各家官方文档里的写法，只作参考；`mcp add` 一类命令会写全局配置，本轮没有用。

- Claude Code（[文档](https://code.claude.com/docs/en/mcp)）：`claude mcp add --transport http <名字> <地址> --header "Authorization: Bearer …"`；`.mcp.json` 里写 `"type":"http","url":…,"headers":{…}`，`headers` 支持 `${VAR}` 展开；也可以用 `headersHelper` 在连接时运行本机命令生成请求头。
- Codex（[文档](https://developers.openai.com/codex/mcp)、[配置参考](https://developers.openai.com/codex/config-reference)）：`codex mcp add <名字> --url <地址> --bearer-token-env-var <变量名>`；配置键 `url`、`bearer_token_env_var`、`http_headers`、`env_http_headers`、`http_headers_helper`。
- Antigravity（[文档](https://antigravity.google/docs/mcp)）：`mcp_config.json` 里写 `"serverUrl"`（`url` 也行）和 `"headers":{"Authorization":"Bearer …"}`；`agy mcp add --header "Authorization: Bearer TOKEN" <名字> <地址>`。文档写明远程服务必须用 Streamable HTTP。ACP 的 `initialize` 返回里声明了 `"mcpCapabilities":{"http":true}`（这一条是实测看到的）。

## 给接入向导的建议

### 名字

- 服务名用小写字母、数字和下划线，短一些（建议不超过 16 个字符）。理由：Antigravity 要求 `mcp_<服务名>_<工具名>` 不超过 64 个字符；Codex 里规范化后撞名的两个服务会被加上难以预测的后缀，模型因此分不清（实测反问后停下）。
- 角色名不要原样拼到服务名里（例如 `raindown_<角色>`）：角色名可能含连字符、中文或很长。需要区分时，由向导生成一个合规的短后缀。
- **向导不要靠字符替换去猜模型侧的工具名**。Codex 在撞名时会加后缀，规则没有查明；需要告诉使用者工具名时，以客户端实际列出的为准。
- 登记前检查使用者是否已有同名条目。Claude Code 要查 local、project、user 三层（[官方文档](https://code.claude.com/docs/en/mcp)：同名时 local > project > user）；Codex 查 `~/.codex/config.toml` 和项目的 `.codex/config.toml`；Antigravity 查 `~/.gemini/config/mcp_config.json` 和工作区的 `.agents/mcp_config.json`。已有就换名字，不要静默覆盖。

### 工具名和说明

- 加一条检查：所有操作名必须匹配 `^[a-z][a-z0-9_]{0,31}$`（现有 30 个都满足）。本轮只测了点和中文，其他字符的行为不外推；守住这条规则就不用关心。
- Claude Code 报告看到了尾标，Antigravity 缓存完整。Codex 的 `long_desc` 末尾还出现了服务说明，建议服务说明保持简短，工具说明保持一两句话。
- 本轮观察到的工具调用失败（`not_found`、`not_initialized`），三家都把 `{"ok":false,"error":{…}}` 原文交给了模型（Antigravity 加一句前缀），现在的错误格式不用改。**服务起不来时情况不同**，见下面"凭据"。

### 放行

- 默认只放行这个角色要用的工具，不要整服务放行。
  - Codex：写 `tools.<工具>.approval_mode = "approve"`。`default_tools_approval_mode = "approve"` 会放行这个服务下的全部工具，包括写操作和以后新增的工具。
  - Claude Code：`--allowedTools` 或设置里的允许规则按工具写（`mcp__<服务>__<工具>`）；只写 `mcp__<服务>` 等于放行整个服务。
  - Antigravity：由使用者在权限提示里逐个允许；无人值守走 ACP 时，客户端只对预期的"服务/工具"回答允许，其余拒绝（实测拒绝后模型收到拒绝说明并结束本轮）。

### 每家可粘贴的配置

下面三段由 `raindown role config <角色标识> --tool claude|codex|agy --credential-file <凭据文件>` 生成：命令会填好数据目录、凭据文件、本机的启动命令和这个角色实际会列出的工具。这里用占位符，按没开额外能力的角色（六个工具）生成；开了哪项能力就多一个同名工具（`task_create`、`task_propose`、`data_put`、`data_query`、`kb_propose`、`kb_research`）。`<凭据文件>` 是 `raindown role credential issue` 写出的、权限 0600 的文件。生成的配置只是文字，Raindown 不会替你写进任何工具的配置文件。

**Claude Code**（`.mcp.json` 是本轮实测格式；交互模式第一次要批准一次）

<!-- generated:role-config:claude -->

项目根目录的 `.mcp.json`：

```json
{
  "mcpServers": {
    "raindown": {
      "type": "stdio",
      "command": "bun",
      "args": [
        "<raindown 安装目录>/packages/cli/src/main.ts",
        "mcp",
        "--role",
        "<角色标识>"
      ],
      "env": {
        "RAINDOWN_HOME": "<数据目录>",
        "RAINDOWN_HUB_TOKEN_FILE": "<凭据文件>"
      }
    }
  }
}
```

项目的 `.claude/settings.json`：逐个放行这个角色的工具：

```json
{
  "permissions": {
    "allow": [
      "mcp__raindown__task_list",
      "mcp__raindown__task_claim",
      "mcp__raindown__task_show",
      "mcp__raindown__raindown_report",
      "mcp__raindown__kb_search",
      "mcp__raindown__kb_get"
    ]
  }
}
```

先试一试：在放有 `.mcp.json` 的项目里运行，只额外放行 Raindown 的工具：

```sh
claude -p --mcp-config .mcp.json --strict-mcp-config \
  --allowedTools 'mcp__raindown__task_list,mcp__raindown__task_claim,mcp__raindown__task_show,mcp__raindown__raindown_report,mcp__raindown__kb_search,mcp__raindown__kb_get' \
  -- '用 task_list（mine=true）找到指给你的练习任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有练习任务就告诉我。只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'
```

平时干活：在同一个项目里运行，另外放行读、改这个项目里的文件：

```sh
claude -p --mcp-config .mcp.json --strict-mcp-config \
  --allowedTools 'mcp__raindown__task_list,mcp__raindown__task_claim,mcp__raindown__task_show,mcp__raindown__raindown_report,mcp__raindown__kb_search,mcp__raindown__kb_get,Read(./**),Edit(./**)' \
  -- '调用 task_claim 取下一件，不传参数。取到任务，就照返回的说明在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。取到对话，就用 raindown_report 回我。什么都没取到，或者看不到 Raindown 的工具，就停下来告诉我。'
```

- 先在网页的角色页点“试一试”，或运行 `raindown role trial start <角色标识>`，再用“先试一试”那条命令。没看到工具就先检查中枢是否在运行、凭据文件是否选对，再重试。试一试通过后，平时让它领任务就用“平时干活”那条。只在信任的项目里运行。角色权限只管 Raindown 里的操作，同一电脑上用你账号运行的程序可能读到项目外的凭据文件。
- “平时干活”多放行 `Read(./**)` 和 `Edit(./**)`，可以读、改和新建当前文件夹里的文件。两条命令都保留你已有的权限设置，默认允许的查看操作也能用。这里没有额外放行运行命令。要跑测试，先确认项目的测试脚本可信，再在 `--allowedTools` 的引号末尾加 `,Bash(npm test)`。脚本可能改动项目外的文件。不要只写 `Bash`，那会放行全部命令。
- `.mcp.json` 里写着这台电脑上的路径和凭据文件的位置，不要提交到 Git。在项目的 `.gitignore` 里加这一行：`/.mcp.json`。这个文件以前提交过的话，加了这一行也不起作用，提交时请自己留意。
- 两条命令都带 `-p`，只跑这一次提示词。项目还没被信任时，它们不会弹出信任提示，也不会把项目记成已信任。此时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。
- 不带 `-p` 第一次在未信任的文件夹里打开交互模式时，Claude Code 会先问是否信任这个文件夹。选择信任会记进 Claude Code 的配置，并加载项目里的 `.mcp.json` 和 `.claude/settings.json`。
- Raindown 的工具只放行上面列出的 6 个，不要只写 `mcp__raindown`（那等于放行整个服务）。
- `--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。

<!-- /generated:role-config:claude -->

若只登记到项目，也可以用 `claude mcp add -s project raindown -e RAINDOWN_HOME="<数据目录>" -e RAINDOWN_HUB_TOKEN_FILE="<凭据文件>" -- bun "<安装目录>/packages/cli/src/main.ts" mcp --role "<角色标识>"`。使用者范围的登记本轮未测。

**Codex**（键名与本轮 `-c` 实测一致；写进项目级配置文件的效果本轮没测）

<!-- generated:role-config:codex -->

先试一试：配置全写在命令里，跳过个人配置文件：

```sh
codex exec --ephemeral --ignore-user-config \
  -c 'mcp_servers.raindown.command="bun"' \
  -c 'mcp_servers.raindown.args=["<raindown 安装目录>/packages/cli/src/main.ts", "mcp", "--role", "<角色标识>"]' \
  -c 'mcp_servers.raindown.env={RAINDOWN_HOME="<数据目录>",RAINDOWN_HUB_TOKEN_FILE="<凭据文件>"}' \
  -c 'mcp_servers.raindown.tools.task_list.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.task_claim.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.task_show.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.raindown_report.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.kb_search.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.kb_get.approval_mode="approve"' \
  -- '用 task_list（mine=true）找到指给你的练习任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有练习任务就告诉我。只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'
```

平时干活：在你的项目里运行，能改这个项目里的文件：

```sh
codex exec --sandbox workspace-write --ephemeral --ignore-user-config \
  -c 'mcp_servers.raindown.command="bun"' \
  -c 'mcp_servers.raindown.args=["<raindown 安装目录>/packages/cli/src/main.ts", "mcp", "--role", "<角色标识>"]' \
  -c 'mcp_servers.raindown.env={RAINDOWN_HOME="<数据目录>",RAINDOWN_HUB_TOKEN_FILE="<凭据文件>"}' \
  -c 'mcp_servers.raindown.tools.task_list.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.task_claim.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.task_show.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.raindown_report.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.kb_search.approval_mode="approve"' \
  -c 'mcp_servers.raindown.tools.kb_get.approval_mode="approve"' \
  -- '调用 task_claim 取下一件，不传参数。取到任务，就照返回的说明在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。取到对话，就用 raindown_report 回我。什么都没取到，或者看不到 Raindown 的工具，就停下来告诉我。'
```

项目的 `.codex/config.toml` 片段（`[mcp_servers.raindown]`）：

```toml
[mcp_servers.raindown]
command = "bun"
args = ["<raindown 安装目录>/packages/cli/src/main.ts", "mcp", "--role", "<角色标识>"]
env = { RAINDOWN_HOME = "<数据目录>", RAINDOWN_HUB_TOKEN_FILE = "<凭据文件>" }
tools.task_list.approval_mode = "approve"
tools.task_claim.approval_mode = "approve"
tools.task_show.approval_mode = "approve"
tools.raindown_report.approval_mode = "approve"
tools.kb_search.approval_mode = "approve"
tools.kb_get.approval_mode = "approve"
```

- 先在网页的角色页点“试一试”，或运行 `raindown role trial start <角色标识>`，再用“先试一试”那条命令。没看到工具就先检查中枢是否在运行、凭据文件是否选对，再重试。试一试通过后，平时让它领任务就用“平时干活”那条。只在信任的项目里运行。角色权限只管 Raindown 里的操作，同一电脑上用你账号运行的程序可能读到项目外的凭据文件。
- “先试一试”默认只能读文件，也能运行只读命令。“平时干活”多了 `--sandbox workspace-write`，能改当前文件夹和系统临时文件夹里的普通文件，也能运行命令，默认不能联网。Git 的 `.git` 目录通常只读，暂存或提交可能失败。遇到这种情况，请检查改动后自己提交。
- `.codex/config.toml` 里写着这台电脑上的路径和凭据文件的位置，不要提交到 Git。在项目的 `.gitignore` 里加这一行：`/.codex/config.toml`。这个文件以前提交过的话，加了这一行也不起作用，提交时请自己留意。
- 两条命令都不需要配置文件。平时直接打开 Codex 用，才把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。
- 每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。

<!-- /generated:role-config:codex -->

`codex mcp add` 没有放行参数，所以给 TOML 片段而不是命令。

**Antigravity**（工作区文件是本轮实测格式）

<!-- generated:role-config:agy -->

工作区的 `.agents/mcp_config.json`（放在你要让 Antigravity 打开的那个项目目录下）：

```json
{
  "mcpServers": {
    "raindown": {
      "command": "bun",
      "args": [
        "<raindown 安装目录>/packages/cli/src/main.ts",
        "mcp",
        "--role",
        "<角色标识>"
      ],
      "env": {
        "RAINDOWN_HOME": "<数据目录>",
        "RAINDOWN_HUB_TOKEN_FILE": "<凭据文件>"
      }
    }
  }
}
```

- 建议先接 Claude Code 或 Codex：Antigravity 的命令行接法目前不稳定。要接的话，先登录 Antigravity。
- 实测时 `agy -p` 报当前账号在所在地区不可用。改用 `agy acp` 时，它没有读项目里的 `.agents/mcp_config.json`，要由连接它的程序在建会话时把配置传进去；这样做第一次仍没看到工具，在提示词里写明只用 Raindown 的工具后才通过。
- `.agents/mcp_config.json` 里写着这台电脑上的路径和凭据文件的位置，不要提交到 Git。在项目的 `.gitignore` 里加这一行：`/.agents/mcp_config.json`。这个文件以前提交过的话，加了这一行也不起作用，提交时请自己留意。
- 第一次调用时 Antigravity 会逐个问是否允许，只允许这 6 个工具：task_list、task_claim、task_show、raindown_report、kb_search、kb_get。
- ACP（`agy acp`）的做法见 `docs/agent-access.md` 的 Antigravity 一节。
- 只写工作区的文件，不要写进 `~/.gemini` 下的全局配置。

<!-- /generated:role-config:agy -->

`agy mcp add` 会写全局配置，本轮也未验证命令行能否保留两个空值，请用上面的工作区文件。新服务不可见时，可先重开会话排查。

### 网络方式可粘贴的配置

下面四段由 `raindown role config <角色标识> --tool claude|codex|agy|generic --network --credential-file <凭据文件>` 生成：工具经中枢的网络入口连接，命令会填好这台电脑上的入口地址和这个角色实际会列出的工具。网络入口只在这台电脑上监听；bot 在别的电脑上时，按 [private-network.md](private-network.md) 只在你自己的私有网络里转发 `/v1/mcp`，不要发布到公网。实测范围见上文"网络方式（Streamable HTTP）"。这里用占位符，按没开额外能力的角色（六个工具）生成。以下示例里没有真实凭据。Claude Code、Codex 的“先试一试”和“平时干活”命令以及通用自检在运行时才从文件里读凭据。Antigravity 的工作区示例里只有占位符，填入真值之后那个文件里就有凭据了，不要提交它。

**Claude Code**

<!-- generated:role-config-network:claude -->

项目根目录的 `.mcp.json`：

```json
{
  "mcpServers": {
    "raindown": {
      "type": "http",
      "url": "http://127.0.0.1:<端口>/v1/mcp",
      "headers": {
        "Authorization": "Bearer ${RAINDOWN_ROLE_TOKEN}"
      }
    }
  }
}
```

项目的 `.claude/settings.json`：逐个放行这个角色的工具：

```json
{
  "permissions": {
    "allow": [
      "mcp__raindown__task_list",
      "mcp__raindown__task_claim",
      "mcp__raindown__task_show",
      "mcp__raindown__raindown_report",
      "mcp__raindown__kb_search",
      "mcp__raindown__kb_get"
    ]
  }
}
```

先试一试：在放有 `.mcp.json` 的项目里运行，先从凭据文件读出凭据，只额外放行 Raindown 的工具：

```sh
(
  set +x
  set -eu
  CRED='<凭据文件>'
  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }
  RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"
  test -n "$RAINDOWN_ROLE_TOKEN" || exit 1
  export RAINDOWN_ROLE_TOKEN
  claude -p --mcp-config .mcp.json --strict-mcp-config \
    --allowedTools 'mcp__raindown__task_list,mcp__raindown__task_claim,mcp__raindown__task_show,mcp__raindown__raindown_report,mcp__raindown__kb_search,mcp__raindown__kb_get' \
    -- '用 task_list（mine=true）找到指给你的练习任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有练习任务就告诉我。只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'
)
```

平时干活：在同一个项目里运行，另外放行读、改这个项目里的文件：

```sh
(
  set +x
  set -eu
  CRED='<凭据文件>'
  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }
  RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"
  test -n "$RAINDOWN_ROLE_TOKEN" || exit 1
  export RAINDOWN_ROLE_TOKEN
  claude -p --mcp-config .mcp.json --strict-mcp-config \
    --allowedTools 'mcp__raindown__task_list,mcp__raindown__task_claim,mcp__raindown__task_show,mcp__raindown__raindown_report,mcp__raindown__kb_search,mcp__raindown__kb_get,Read(./**),Edit(./**)' \
    -- '调用 task_claim 取下一件，不传参数。取到任务，就照返回的说明在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。取到对话，就用 raindown_report 回我。什么都没取到，或者看不到 Raindown 的工具，就停下来告诉我。'
)
```

- 先在网页的角色页点“试一试”，或运行 `raindown role trial start <角色标识>`，再用“先试一试”那条命令。没看到工具就先检查中枢是否在运行、凭据文件是否选对，再重试。试一试通过后，平时让它领任务就用“平时干活”那条。只在信任的项目里运行。角色权限只管 Raindown 里的操作，同一电脑上用你账号运行的程序可能读到项目外的凭据文件。
- “平时干活”多放行 `Read(./**)` 和 `Edit(./**)`，可以读、改和新建当前文件夹里的文件。两条命令都保留你已有的权限设置，默认允许的查看操作也能用。这里没有额外放行运行命令。要跑测试，先确认项目的测试脚本可信，再在 `--allowedTools` 的引号末尾加 `,Bash(npm test)`。脚本可能改动项目外的文件。不要只写 `Bash`，那会放行全部命令。
- `.mcp.json` 里写的是这台电脑上的入口地址，别人拿去用不了，建议不要提交到 Git。在项目的 `.gitignore` 里加这一行：`/.mcp.json`。
- `.mcp.json` 里的 `${RAINDOWN_ROLE_TOKEN}` 由 Claude Code 在启动时换成环境变量的值，文件里没有凭据。
- 两条命令都带 `-p`，只跑这一次提示词，不会弹出信任提示。项目还没被信任时 Claude Code 会忽略 `.claude/settings.json` 里的放行，请保留命令里的 `--allowedTools`。
- Raindown 的工具只放行上面列出的 6 个，不要只写 `mcp__raindown`（那等于放行整个服务）。
- `--allowedTools` 后面可以跟多个值，所以提示词前面的 `--` 不能省。
- 两条命令都整段放在一对括号里：凭据文件不可读或为空时，它打印一句说明后停下，不会启动工具，也不会关掉你的终端。
- 凭据只在运行时从凭据文件读进环境变量 `RAINDOWN_ROLE_TOKEN`，不写进配置文件和命令参数。启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。只在你信任的项目里使用，先确认 `.mcp.json` 指向的是你自己的中枢。命令开头的 `set +x` 关掉外壳的命令追踪，不要再打开它。
- 网络入口只监听本机。用之前先确认中枢在运行；bot 在别的电脑上时，看 `--tool generic` 的通用说明。
- 有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。

<!-- /generated:role-config-network:claude -->

**Codex**

<!-- generated:role-config-network:codex -->

先试一试：先从凭据文件读出凭据，配置全写在命令里，跳过个人配置文件：

```sh
(
  set +x
  set -eu
  CRED='<凭据文件>'
  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }
  RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"
  test -n "$RAINDOWN_ROLE_TOKEN" || exit 1
  export RAINDOWN_ROLE_TOKEN
  codex exec --ephemeral --ignore-user-config \
    -c 'mcp_servers.raindown.url="http://127.0.0.1:<端口>/v1/mcp"' \
    -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' \
    -c 'mcp_servers.raindown.tools.task_list.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.task_claim.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.task_show.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.raindown_report.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.kb_search.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.kb_get.approval_mode="approve"' \
    -- '用 task_list（mine=true）找到指给你的练习任务，用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。没有练习任务就告诉我。只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'
)
```

平时干活：在你的项目里运行，能改这个项目里的文件：

```sh
(
  set +x
  set -eu
  CRED='<凭据文件>'
  test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }
  RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"
  test -n "$RAINDOWN_ROLE_TOKEN" || exit 1
  export RAINDOWN_ROLE_TOKEN
  codex exec --sandbox workspace-write --ephemeral --ignore-user-config \
    -c 'mcp_servers.raindown.url="http://127.0.0.1:<端口>/v1/mcp"' \
    -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' \
    -c 'mcp_servers.raindown.tools.task_list.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.task_claim.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.task_show.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.raindown_report.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.kb_search.approval_mode="approve"' \
    -c 'mcp_servers.raindown.tools.kb_get.approval_mode="approve"' \
    -- '调用 task_claim 取下一件，不传参数。取到任务，就照返回的说明在当前项目里做完，再用 raindown_report 交结果单；做不下去就用 raindown_report 报卡住，写明缺什么。取到对话，就用 raindown_report 回我。什么都没取到，或者看不到 Raindown 的工具，就停下来告诉我。'
)
```

项目的 `.codex/config.toml` 片段（`[mcp_servers.raindown]`）：

```toml
[mcp_servers.raindown]
url = "http://127.0.0.1:<端口>/v1/mcp"
bearer_token_env_var = "RAINDOWN_ROLE_TOKEN"
tools.task_list.approval_mode = "approve"
tools.task_claim.approval_mode = "approve"
tools.task_show.approval_mode = "approve"
tools.raindown_report.approval_mode = "approve"
tools.kb_search.approval_mode = "approve"
tools.kb_get.approval_mode = "approve"
```

- 先在网页的角色页点“试一试”，或运行 `raindown role trial start <角色标识>`，再用“先试一试”那条命令。没看到工具就先检查中枢是否在运行、凭据文件是否选对，再重试。试一试通过后，平时让它领任务就用“平时干活”那条。只在信任的项目里运行。角色权限只管 Raindown 里的操作，同一电脑上用你账号运行的程序可能读到项目外的凭据文件。
- “先试一试”默认只能读文件，也能运行只读命令。“平时干活”多了 `--sandbox workspace-write`，能改当前文件夹和系统临时文件夹里的普通文件，也能运行命令，默认不能联网。Git 的 `.git` 目录通常只读，暂存或提交可能失败。遇到这种情况，请检查改动后自己提交。
- `.codex/config.toml` 里写的是这台电脑上的入口地址，别人拿去用不了，建议不要提交到 Git。在项目的 `.gitignore` 里加这一行：`/.codex/config.toml`。
- Codex 连接时从环境变量 `RAINDOWN_ROLE_TOKEN` 取凭据。用片段时，也要像上面两条命令开头那样先从凭据文件读出凭据，再在同一个窗口里启动 Codex。
- 两条命令都不需要配置文件。平时直接打开 Codex 用，才把片段写进项目的 `.codex/config.toml`：Codex 只在这个项目被信任之后才读它。不要写进 `~/.codex/config.toml`。
- 每个工具单独一行 `approval_mode`；不要用 `default_tools_approval_mode`，它会放行这个服务下的全部工具，包括以后新增的。
- 请在已经是 Git 仓库的项目目录里运行。
- 两条命令都整段放在一对括号里：凭据文件不可读或为空时，它打印一句说明后停下，不会启动工具，也不会关掉你的终端。
- 凭据只在运行时从凭据文件读进环境变量 `RAINDOWN_ROLE_TOKEN`，不写进配置文件和命令参数。启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。只在你信任的项目里使用，先确认配置里的地址指向的是你自己的中枢。命令开头的 `set +x` 关掉外壳的命令追踪，不要再打开它。
- 网络入口只监听本机。用之前先确认中枢在运行；bot 在别的电脑上时，看 `--tool generic` 的通用说明。
- 有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。

<!-- /generated:role-config-network:codex -->

**Antigravity**

<!-- generated:role-config-network:agy -->

工作区的 `.agents/mcp_config.json`（放在你要让 Antigravity 打开的那个项目目录下；网络方式未实测）：

```json
{
  "mcpServers": {
    "raindown": {
      "serverUrl": "http://127.0.0.1:<端口>/v1/mcp",
      "headers": {
        "Authorization": "Bearer <在这里填凭据>"
      }
    }
  }
}
```

经 ACP 连接时，`session/new` 里的服务写法：

```json
{
  "type": "http",
  "name": "raindown",
  "url": "http://127.0.0.1:<端口>/v1/mcp",
  "headers": [
    {
      "name": "Authorization",
      "value": "Bearer <在这里填凭据>"
    }
  ]
}
```

- 建议先接 Claude Code 或 Codex：Antigravity 的命令行接法目前不稳定。要接的话，先登录 Antigravity。
- 实测时 `agy -p` 报当前账号在所在地区不可用。改用 `agy acp` 时，它没有读项目里的 `.agents/mcp_config.json`，要由连接它的程序在建会话时把配置传进去；这样做第一次仍没看到工具，在提示词里写明只用 Raindown 的工具后才通过。
- Antigravity 官方只给了在文件里直接写请求头的办法。`<在这里填凭据>` 换成真值后，这个文件就含有凭据：不推荐这样做；真要填，绝不要把这个文件提交或发给别人，先在项目的 `.gitignore` 里加这一行：`/.agents/mcp_config.json`。凭据文件是 '<凭据文件>'。
- 经 ACP 连接时，由你的程序在运行时从凭据文件读出凭据填进 `headers`，不要写进任何文件。
- 默认情况下，还没配置过的工具在运行前会请求批准。请逐个确认，只允许下面这 6 个工具：task_list、task_claim、task_show、raindown_report、kb_search、kb_get。
- 只写工作区的文件，不要写进 `~/.gemini` 下的全局配置。
- 网络入口只监听本机。用之前先确认中枢在运行。
- 有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。

<!-- /generated:role-config-network:agy -->

**其他 bot（通用说明）**

<!-- generated:role-config-network:generic -->

先在这台电脑上自检：确认凭据文件是普通文件且有内容，再直接从文件生成请求头，发一次连接请求：

```sh
if test -f '<凭据文件>' && LC_ALL=C grep -q '[^[:space:]]' '<凭据文件>'; then
  sed 's/^/Authorization: Bearer /' '<凭据文件>' | \
  curl -sS --fail-with-body -w '\nHTTP %{http_code}\n' -H @- \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raindown-check","version":"1"}}}' \
    'http://127.0.0.1:<端口>/v1/mcp'
else
  echo '凭据文件不是普通文件、不可读或没有内容' >&2
  false
fi
```

- 地址：`http://127.0.0.1:<端口>/v1/mcp`。这是 Raindown 中枢的网络入口，只在这台电脑上能连，用之前先确认中枢在运行。
- 凭据：`raindown role credential issue <角色标识>` 写出的凭据文件，就是 '<凭据文件>'。bot 在这台电脑上时，每次启动都从这个文件读，不要把内容复制到别处；bot 在别的电脑上时，按最后一段的步骤做。
- 每次请求都用 POST，带三个请求头：`Authorization: Bearer <凭据>`、`Accept: application/json, text/event-stream`、`Content-Type: application/json`。不要带 `Origin` 请求头，带了会被拒绝。
- 连接方式是 MCP 的 Streamable HTTP：每次用 POST 发送一条消息，不建会话，不推送。需要答复时只回一段 JSON；通知发送成功只回 202，没有正文。带着有效的角色凭据用 GET 访问会得到 405。
- 自检连上时会回一段带 `"result"` 的 JSON，最后一行是 `HTTP 200`；凭据不对会显示 `HTTP 401`，命令以非零退出。之后让 bot 拉一次工具清单，应该看到这 6 个工具：task_list、task_claim、task_show、raindown_report、kb_search、kb_get。
- 有的工具第一次连接会先收到一条 400。如果它随后自己重新连上并列出了工具，这条 400 可以忽略。
- 上面的自检只请求一次：收到 400，或者回应里看不到 result，请检查凭据文件和地址。
- 这段自检需要 curl 7.76.0 或更新的版本（用 `curl --version` 查看）；更旧的版本会在发请求之前报不认识的选项。
- 自检命令里凭据不出现在命令参数里。凭据放进环境变量时，启动的工具和继承这个变量的子进程能读到它，同一个用户下的其他程序和诊断记录也可能看到。不要打开调试追踪（`set -x`）。

bot 不在这台电脑上时：

这个入口只在本机监听。要让别处的 bot 连进来，需要你自己先架一条只在私有网络里可达的加密转发，只让指定的设备访问，最好只转发 /v1/mcp 这一个路径并保持路径不变——把整个端口转出去，能连到它的人还能看到网页登录页和别的接口。bot 平台和替你解密请求的转发方都能接触到这份角色凭据，先确认它们可信。收到 401 只说明那头有服务在回应；把凭据发过去之前，先确认这个地址确实指向你自己的中枢。

1. 把地址里的 `127.0.0.1` 换成你自己转发好的私有网络地址。不要把它发布到公网。
2. 在 bot 所在的机器上确认能连到这个地址：不带凭据用 POST 访问一次，回 401 说明那头有服务在回应；再按上面说的确认它是你自己的中枢。
3. 把凭据文件的内容存进 bot 平台带保密功能的密钥栏。
4. 在请求头里引用那个密钥变量，写成 `Authorization: Bearer <那个变量>`，不要直接贴凭据。
5. 让 bot 拉一次工具清单，看到上面列出的工具就说明接好了。
6. 撤销这份凭据后要签发新的，并把平台里存的值换掉。
7. 平台没有保管密钥的地方时，不要把凭据粘贴进去；任何时候都不要把凭据写进提示词、聊天或任务内容。

<!-- /generated:role-config-network:generic -->

### 凭据

- **建议**：凭据放在权限 0600 的文件里，配置的 `env` 里用字面值写这个文件的路径（`RAINDOWN_HUB_TOKEN_FILE=<凭据文件>`）。本轮三家都用这种写法经中枢调通了 `task_list`。它不依赖 `${VAR}` 展开（只有 Claude Code 展开），也不依赖外层环境（Codex 不继承），令牌本身也不进配置文件。
- **分清两类失败**：
  - 工具调用失败（例如凭据文件不存在、令牌不对）：直连时 MCP 以 `isError` 返回 `token_file_missing`、`unauthorized` 这样的原因；本轮在三家里看到的工具调用失败也都是原文转给模型。
  - 服务起不来（例如命令路径不对）：Claude Code 只告诉模型"连接失败"，Codex 里这个服务的工具数是 0 且没有任何提示，Antigravity 会在调用时把原因转给模型。所以向导要自己提供一个接入后的检查步骤，不能指望使用者从模型那里看到原因。
- **按角色发凭据**：角色会话（`raindown mcp --role`）明确绑定一份凭据，凭据缺失或读不到时每次调用都返回 `credential_missing`，**不退回使用者令牌**。2026-12-20 在 Claude Code 和 Codex 里实测：数据目录里留着有效的本人令牌，去掉凭据变量后调用全部被拒，中枢没有收到请求（见"接成角色的实测"）。上面"直接对话的对照"里"不设任何凭据变量也能调通"是 2026-12-19 未绑定会话的行为。
- 网络方式下三家都在请求头里带令牌，写法各不相同；生成的写法见"网络方式可粘贴的配置"，2026-12-22 的实测见"网络方式（Streamable HTTP）"一节（Antigravity 只测了 ACP 写法）。网络方式每次请求都带凭据：Claude Code、Codex 的“先试一试”和“平时干活”两条命令启动时把凭据文件的内容读进 `RAINDOWN_ROLE_TOKEN` 交给工具（Raindown 自己不读这个变量）；Antigravity 的配置只给占位符，要按它自己的说明填；其他工具也按各自的说明配置。把凭据填进配置文件后，那个文件里就有明文，不要提交。撤销后网络入口直接回 401。

## 第一轮测试越过全局配置边界

第一轮为了补两条结论，改过两个工具的全局配置。这违反了 D9 和共同约定，向导和后续测试都不应这样做：

- `codex exec --trust`：为了让项目级 `.codex/config.toml` 生效，往 `~/.codex/config.toml` 追加了一段项目信任，跑完用事先的备份覆盖回去。
- `agy mcp add`：为了确认全局 `mcp_config.json` 的条目格式，登记了一次，随即用备份覆盖回去。
- 当时对比过校验和，但恢复是测试者自己做的，没有经过独立核实；用备份覆盖还可能丢掉同一时间别的进程对这些文件的修改。第一轮还直接删过 Antigravity 数据目录里的会话文件，会话摘要库里可能留有几行摘要。
- 依赖这两次操作的结论，本文已改为"未核实"（Codex 信任后的项目级配置），或改用工作区文件实测加官方文档佐证（Antigravity 配置格式）。本轮没有再改任何全局配置。
