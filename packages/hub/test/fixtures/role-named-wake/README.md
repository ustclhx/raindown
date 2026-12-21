# 升级前已有叫 `wake` 的角色（测试夹具）

这里的文件是用上一版代码（提交 07d9bbc，add-bot-access 第 1B 节之前）真实启动中枢、经接口操作建出来的，
之后原样固化，不要手改：

- 建项目 `ws/demo`，经 `POST /v1/roles` 建自动化角色 `wake`，经 `POST /v1/roles/wake/credentials` 签发一份凭据；
- 本人建两张指给 `wake` 的交付任务，角色用这份凭据领走第一张，第二张留在待领（编号见 `tasks.json`）；
- 停下中枢后取出角色文件 `wake.yaml`、项目文件 `demo.yaml`、登记表 `hub-tokens.json` 与账本 `ledger-v2.db`。

`credential-body.txt` 是那份凭据去掉 `fhr_` 前缀后的部分，测试运行时再拼上前缀（仓库里不留整段凭据）。
