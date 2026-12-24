# Tasks

接口以 design D9 为准，要改先改它。每块一个合并请求以上，都过 `bun test`、lint、typecheck、schemas:check；测试只用临时目录和假平台程序。

依赖：1.1 → 1.2、1.3 并行 → 1.4 上线。1.2 合并后 2.1 → 2.2。1.2、2.1 合并后 3.1 → 3.2 → 3.3。3.1 和 2.2 可以并行。

## 1. 退回（单独先上线）

- [ ] 1.1 `core`：D9 里退回用到的类型、`append_only` 登记项与 JSON Schema、两个接口的协议和错误码、守卫表；登记的新增、修改、渲染和密钥扫描都认新字段
- [ ] 1.2 `core`：把一轮核对拆成"读和算"与"存"；`restorePlan`、`restore`、`replaceFiles`、`addLines`；提交来由、读历史、提醒例外（D2–D4）。测试：每一步失败、写时被改、链接、清空、密钥、换行和末尾无换行、只差大小写的名字
- [ ] 1.3 `hub`、`cli`：排进核对的队、接口、`bot restore`；网页的查看、选择、确认和结果，历史里的"退回到"（D5）。先用 1.1 的类型和假的 `BotArchive` 开工。浏览器走查手机与桌面、深浅色
- [ ] 1.4 文档与上线：`docs/bot-archive.md`、`docs/prd.md` 里"只读、不写"的说法；真实登记补上 `append_only` 和平台生成的文件；按 D10 用新建的演示 bot 试退回，核实 D1，和 D1 不符先改设计

## 2. 平台上的清单

- [ ] 2.1 `core`：`lists` 登记项、试读、`readPlatformList`、写进 `archive.json`、扫描、读不到时留上一份（D6）
- [ ] 2.2 `hub`、`cli`：bot 页和 `bot show` 显示清单，历史里写明清单变了，日报提醒；文档；给真实登记补上日程和工具，核对项数，看一天多出几版

## 3. 换平台

- [ ] 3.1 `core`：`stopped` 登记项与 `readStopped`、`moveBot`、D9 里换平台的类型和协议；装到新端复用 `replaceFiles`；取出时的校验清单
- [ ] 3.2 `hub`、`cli`：`bot-move` 服务和状态文件、四个接口、`bot move start|next|show|cancel`；进行中拒绝退回、修改和移除；bot 页写明停在哪一步和下一条命令（D7）。测试：在每一步前后重启再继续、旧端又打开、取消、旧端迟到的内容、D8 两种情形
- [ ] 3.3 文档（`docs/bot-archive.md`、`docs/roles.md`、`docs/prd.md`）与上线：演示 bot 走一次换平台和一次取消；真 bot 由本人点名再做
