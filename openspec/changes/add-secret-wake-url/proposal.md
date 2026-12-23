# Proposal

## Why

有的平台给每个 bot 一条接收网址，谁拿到这条网址谁就能让 bot 干活，没有另外的鉴权头。现在角色文件里的地址只能写明文，会进 `config/` 的历史、角色页和命令行输出，等于把钥匙到处抄。

## What Changes

- 角色文件的 `wake.url` 除了地址，还能写 `secret://<路径>`：整条网址存在密钥库里，角色里只写位置。
- 命令行 `--wake-url=secret://bots/demo` 和网页表单都能填；这时不用再写要不要带鉴权，写了也照用。
- 发送时现取；取不到或不是合格的网址就不发，提示分清是网址还是鉴权密钥出了问题。
- 已经存进密钥库的网址或密钥，再直接写进地址或命令会被拒绝；网页保存失败时不把可能是钥匙的内容写回页面。
- 缺失诊断（中枢状态、`raindown doctor`、角色页）也看地址里的引用。

中枢搬到别的机器后，只要能连到平台就能叫醒 bot，不依赖和 bot 在同一台电脑。

不加会坏什么：这类平台的 bot 只能靠本机命令叫醒，或者把钥匙写进配置历史。

## 不做

- 新字段、新结果码；改通知内容；按平台写专用代码；替使用者在平台上换网址。

## Impact

- 规格：role-wake、role-identity。代码：`packages/core`（校验、编辑、诊断、提示）、`packages/hub`（发送、状态、角色页）。
- 文档：`docs/roles.md`、`docs/private-network.md`、`docs/secrets.md`、`docs/install.md`、`docs/demo.md`、`docs/prd.md` 6.3。
