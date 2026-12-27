# delivery-tasks

## ADDED Requirements

### Requirement: 角色建交付任务的核对
角色建任务时 SHALL 先核能力、项目、是不是总入口和父任务，再查幂等键；读完约定、写入之前 MUST 再核一次。项目不在它范围内时返回与项目不存在相同的 `unknown_workspace`，父任务看不到时返回与不存在相同的 `parent_not_found`。它必须写指给谁和幂等键，MUST NOT 能写约定、负责人；带 `readonly` 返回 403 `user_only`，不建任务。

#### Scenario: 角色选了约定
- **WHEN** 总入口建单时带 `deliverable: general`；另一次不写指给谁
- **THEN** 都按请求格式错误被拒，账本不新增事件

### Requirement: 指给谁与亲自看
指给的角色 SHALL 必须存在且能进这个项目，否则返回 `role_not_authorized`；还 MUST 能领这张任务（见"只读任务与含外部内容任务的领取"的第 2、3 条），否则当场按同样的错误码拒绝并说明怎么改。"我要亲自看"在建任务时写进合同，写明是或否，之后重试、换手、退回都不能改；角色建任务时只能要求（写 true），写 false 返回 403 `user_only`，不建任务。

#### Scenario: 重试不改要求
- **WHEN** 一张要亲自看的任务报失败后由使用者重试、再转给别的角色
- **THEN** 合同里仍写要亲自看，交了之后等使用者看

### Requirement: 角色的幂等键怎么存
角色建任务时，中枢 SHALL 给键加前缀再存：先是 `role:<标识>:`，从对话、别处交代、工作流建的再加一层 `role:@<入口>:`（`chat`、`relayed`、`flow`），返回给角色的仍是它给的原键；同一个原键在不同入口互不命中；`role:` 是唯一的保留前缀，使用者和托管入口的请求用它开头 MUST 返回 `reserved_idempotency_key`，账本 MUST 拒绝键前缀与建任务身份不一致的 `task.created`。请求原键为 1–200 字符。落账的键必须恰有与事件作者和建单入口相符的前缀，去掉后按原键规则校验（存储最多 244）；使用者直接建的没有前缀。写入和重建都核对。

#### Scenario: 返回的是原键
- **WHEN** 总入口用键 `k9` 建任务，再看建单返回
- **THEN** 返回里的键是 `k9`，看不到前缀

### Requirement: 给在做的任务补一句
使用者 SHALL 能对待领、在做、等回答和等点头的任务补话，总入口 SHALL 能把这个对话里的原话补进它派出去的任务。没看过的最多 10 条、合计 2000 字，看过之后可以再补；只有正文真的给出去了才算看过：领取时在说明里给的，或交结果被退时附的；换了角色重新算。领取时说明里 MUST 带没看过的全文，放不下的先给最近的、写明还有几条，没给的仍是没看过；看过的写条数、可以翻。收下补话之前 MUST 按正在等的点头关掉以后也放得下来核。交结果时还有没看过的，MUST 不收，返回 409 `notes_unread`、这几句全文和其中最后一条的编号，领取编号仍有效；再交时带上这个编号才算看过，一次给不完的分几次给。补话 MUST 原样存下，像密钥的不收并写明。领取到期和普通卡住的不收补话；已经交了在等使用者看的也不收，页面写明要改请退回并写一句，或另派一张。补话 MUST NOT 改任务的版本和要求。没有补话时，领取和回执一个字符也不多。

#### Scenario: 正在做的时候补一句
- **WHEN** aa 正在做，使用者在卡上补"只看台湾"，aa 不知道，直接交结果；原样再交一次；改好后带上返回的编号再交
- **THEN** 前两次都返回 `notes_unread` 和那句话，任务仍在进行；第三次收下

#### Scenario: 带着编号时又补了一句
- **WHEN** aa 拿到 `notes_unread` 后，使用者又补了一句，aa 带着前一条的编号交
- **THEN** 再次返回 `notes_unread` 和后一句

#### Scenario: 刚好补满以后点了不同意或换了人
- **WHEN** 目标很长的任务在等一件对象很短的点头，使用者补的一句刚好占满还能写的，然后点不同意、点同意，或转给别人，再领取
- **THEN** 说明里都有这一句的全文，说明不超过 8192 字节

#### Scenario: 攒得太多一次给不完
- **WHEN** 换人以后没看过的五句说明里只放得下最近两句，新的人直接交结果
- **THEN** 前三句仍是没看过，被退时附上它们的全文，都给过之后才收

#### Scenario: 看过一批再补一批
- **WHEN** 使用者补满 2000 字，aa 重新领取后，使用者又补了 500 字；aa 换会话再领
- **THEN** 第二批收下；再领时说明里是后 500 字的全文，前一批写条数并能翻到

#### Scenario: 停住的任务补话
- **WHEN** 对等回答、等点头、领取到期、普通卡住的四张任务各补一句
- **THEN** 前两张收下；后两张被拒绝，错误码为 `invalid_transition`

#### Scenario: 退回后补话，原样再交
- **WHEN** 没用过重发号的 aa 交结果被退回，使用者又补了一句，aa 用旧领取把同样的内容再交一次，之后带上返回的编号再交
- **THEN** 第一次得到原来的回执，另附那句补话和编号，没有新的结果；第二次算新的一次提交

#### Scenario: 已经交了的
- **WHEN** 使用者对一张等他看的任务、一张已完成的任务补话
- **THEN** 都不收，前一张写明要改请退回并写一句，或另派一张；后一张写明任务已结束

## MODIFIED Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作 `task_create`（命令行 `raindown task new`、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务、指给的角色、幂等键、"我要亲自看"（`owner_sign_off`，缺省否；命令行 `--sign-off`）与"只读"（`readonly`，在这个操作里只有使用者本人能选）。能建交付任务的是使用者本人，以及开了建任务能力、并且是这个项目总入口的角色（见 `project-entry`）；负责人 MUST 是使用者本人。项目必须存在，父任务必须存在、对调用者可见、属于同一项目。新任务的状态为 `queued`，并固化创建时的授权依据（角色建的记 `role:<标识>`）；返回的任务不含授权依据。

#### Scenario: 使用者建任务
- **WHEN** 使用者在新初始化的数据目录执行 `raindown task new "整理上周的反馈" --workspace ws/global`
- **THEN** 账本新增一条 `task.created`，合同种类为交付，固定了 `general` 约定及其版本，任务状态为 `queued`

#### Scenario: agent 建任务
- **WHEN** 以固定身份启动的普通绑定会话调用 `task_create`
- **THEN** 工具在列表中可见，调用返回 `user_only`，账本不新增事件

#### Scenario: 负责人不是本人
- **WHEN** 建任务时负责人写成那个固定身份
- **THEN** 返回 `owner_not_allowed`，不创建任务

#### Scenario: 项目不存在
- **WHEN** 建交付任务时项目写成 `ws/unknown`
- **THEN** 返回 `unknown_workspace`，账本不新增事件

#### Scenario: 开了能力的角色建任务
- **WHEN** 能力含建任务、是 `ws/demo-app` 总入口的角色 `demo-bot` 在 `ws/demo-app` 建任务
- **THEN** 任务为 `queued`、负责人为使用者本人、授权依据记 `role:demo-bot`；返回给角色的内容和它之后读到的任务说明、合同里都没有授权依据，使用者的 `task show` 显示"由角色 demo-bot 建"；没开这项能力的角色按名调用返回 `unknown_tool`，直接调接口返回 403 `forbidden`；开了能力但不是总入口的返回 403 `not_entry`

#### Scenario: 指给角色
- **WHEN** 使用者建任务时指给角色 `aa`，而 `aa` 的范围里没有这个项目；再把项目加进 `aa` 的范围后重试
- **THEN** 第一次返回 `role_not_authorized`、不创建任务；第二次成功，合同只记 `assignee: aa`，不记它的类别，`aa` 还没有任何凭据也可以

#### Scenario: 本人建只读任务
- **WHEN** 使用者执行 `raindown task new "调研竞品的公开定价" --workspace ws/demo-app --assignee bb --readonly`，bb 能读外部内容
- **THEN** 任务带"只读"，bb 能领取；不带 `--readonly` 再建一次，返回 403 `external_reader_limit`，说明"这个角色能读外部内容，只能接只读任务：加上只读再建，或换一个执行人"，不创建任务

#### Scenario: 角色建任务带只读
- **WHEN** 总入口 demo-bot 建任务时带 `readonly: true`
- **THEN** 返回 403 `user_only`，账本不新增事件；去掉后照常建出

#### Scenario: 要亲自看
- **WHEN** 使用者执行 `raindown task new "改首页文案" --workspace ws/demo-app --sign-off`，再不带 `--sign-off` 建一张
- **THEN** 第一张合同 `owner_sign_off` 为 true，第二张为 false，`task show` 分别写明交了之后要不要你看、为什么

#### Scenario: 角色只能要求更严
- **WHEN** 总入口 demo-bot 建任务时分别带 `owner_sign_off: true`、不带、带 `owner_sign_off: false`
- **THEN** 前两次建成，合同分别为 true 和 false；第三次返回 403 `user_only`，账本不新增事件

### Requirement: 建任务防重区分种类
建任务的幂等键 SHALL 按建任务的身份隔离：使用者本人和每个角色各有自己的键空间，互不命中。同一身份内，建交付任务与建托管任务共用键空间。使用者用同一个键再次提交时，已有任务与本次请求种类相同、项目相同、"我要亲自看"的要求也相同（只比交付任务，没写等于否），系统 MUST 返回已有任务且不重新读取约定文件；种类、项目或这项要求不同 MUST 返回 `idempotency_conflict`，且不返回已有任务的内容。角色用同一个键再次提交时 MUST 比整个请求，任何一项不同都是 `idempotency_conflict`。

#### Scenario: 重复建交付任务
- **WHEN** 用同一个幂等键建两次交付任务，第二次之前约定文件已被删除
- **THEN** 第二次返回同一个任务，账本只有一条 `task.created`

#### Scenario: 跨种类重复
- **WHEN** 先用键 `k1` 建了交付任务，再用 `k1` 经 `task_create_managed` 建托管任务
- **THEN** 返回 `idempotency_conflict`，不返回交付任务，也不新建任务；反过来的顺序结果相同；托管任务的建法和取回规则与本变更之前相同

#### Scenario: 角色用了本人用过的键
- **WHEN** 使用者用键 `k1` 在 `ws/demo-app` 建了任务，总入口角色用 `k1` 在 `ws/demo-app` 或别的项目建任务
- **THEN** 角色得到自己的新任务，回给它的键仍是 `k1`；使用者和角色各用 `k1` 再提交一次，都取回自己那张；删除投影重建后再各提交一次，结果相同；返回内容里都没有对方的任务

#### Scenario: 使用者用角色前缀的键
- **WHEN** 使用者经交付或托管入口用键 `role:demo-bot:k1` 建任务，或测试夹具以 `user` 身份写一条键为 `role:demo-bot:k1` 的 `task.created`
- **THEN** 请求返回 `reserved_idempotency_key`，写入被拒绝，没有任务被建

#### Scenario: 角色键的长度与前缀
- **WHEN** 24 字符标识的角色用 200 字符原键建任务并重试，删投影重建后再提交一次；另用 201 字符原键请求；测试夹具分别写入角色漏前缀、前缀是别的角色、非角色带 `role:` 前缀的 `task.created`
- **THEN** 24 字符角色用 200 字符原键建任务并重试，重建后仍命中同一张且返回原键；201 字符请求被拒。账本分别拒绝角色漏前缀、错角色、非角色带前缀，投影不变

#### Scenario: 同一个键要求不同
- **WHEN** 先用键 `k1` 建一张没要求亲自看的任务，再用 `k1` 带 `--sign-off` 建；反过来的顺序再来一次
- **THEN** 第二次都返回 `idempotency_conflict`，不新建任务，原任务的要求不变

#### Scenario: 旧任务用原来的键重试
- **WHEN** 合同里没有 `owner_sign_off` 的旧任务用键 `k0` 建成，升级后用 `k0` 再提交，带或不带 `--sign-off`
- **THEN** 都返回那张旧任务，它仍然等使用者签收
