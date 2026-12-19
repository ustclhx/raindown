# 交付任务使用说明

交付任务适合"把一件事交给人去做，做完交一份结果，你看过再收下"的工作。它和托管任务的区别：

- **交付任务**：你写清要做成什么，有人领取，做完交一份**结果单**（说清产出在哪、附上能核对的线索），再由你**签收**或**退回**。
- **托管任务**：交给某个角色，由机器自动执行（`raindown task create --file`）。本文不讲托管任务。

现阶段建任务、领取、交结果单、签收都只能由你本人在命令行操作，agent 还做不了（见文末）。

## 一张交付任务怎么走完

### 1. 建任务

```sh
raindown task new 整理上周的用户反馈 --workspace ws/product-res
```

- 目标直接写在 `task new` 后面，不用加引号。
- `--workspace` 是这件事属于哪个项目。
- 不写 `--deliverable` 时用默认约定 `general`（下面讲约定是什么）。要用别的约定：`--deliverable <名字>`。
- 想防止网络断开后重复建：加 `--idempotency-key <任意一段字>`，同一段字再建一次，返回的是原来那张任务。

建好后任务处于"待领"。

### 2. 领取

```sh
raindown task claim <任务编号>
```

领取后任务进入"进行中"，并给出一个**领取编号**（`c-` 开头）。交结果单时要写上它。同一个人再领一次，拿到的还是这个编号。

### 3. 交结果单

把结果单写成一个 JSON 文件，例如 `result.json`：

```json
{
  "id": "<任务编号>",
  "claim_id": "<领取编号>",
  "status": "ready",
  "summary": "反馈已整理成表，按出现次数排了序",
  "fields": {
    "output": "共享盘 反馈/2026-12.xlsx",
    "evidence": ["https://example.com/feedback-sheet", "commit:abc1234", "path:docs/feedback.md"]
  }
}
```

然后交上去：

```sh
raindown report --file result.json
```

- `summary` 是一句话结论；`fields` 里填约定要求的项目。默认约定要填"产出在哪"（`output`），"证据线索"（`evidence`）可选，一行一条：网址、`commit:<提交编号>` 或 `path:<相对路径>`。
- 有问题时，结果单不会入账，命令会把问题**逐行列出来**（"字段名：问题"），一次列全。改好后直接再交。
- 同一份结果单因为网络原因交了两次，第二次会告诉你"之前已经交过"，不会重复入账。
- 交上去之后任务进入"等你验收"，命令会给出这份结果单的**提交编号**（`s-` 开头）。

做的过程中遇到拿不准的事，也用 `raindown report --file` 上报：

- 提问（`"status": "question"`）：写上 `question`、两个以上的选项 `options`（每个有 `label` 和 `description`）和推荐项 `recommended`。任务进入"等回答"，问题会出现在收件箱。
- 卡住（`"status": "blocked"`）：写上缺什么（`missing`）和试过什么（`tried`）。
- 做不了（`"status": "failed"`）：写上原因（`reason`）。任务结束为失败。

回答提问：

```sh
raindown task reply <任务编号> A
```

回复当场送达，任务继续进行，领取编号不变。

### 4. 签收或退回

先看结果单：

```sh
raindown task show <任务编号>
```

这里会列出约定、每次领取、每份结果单（结论、各项内容、检查结果、谁签收或退回）、提问和回答。

签收：

```sh
raindown task accept <任务编号> --submission-id <提交编号>
```

退回（必须写原因）：

```sh
raindown task return <任务编号> 缺少截图 --submission-id <提交编号>
```

- 签收和退回都**必须写提交编号**，用来确认你签的就是你看过的那一份。编号不是当前等验收的那一份，会被拒绝。
- 退回后任务回到"进行中"，领取不变，改好后重新交一份新的结果单。
- 签收后任务完成。现阶段交和签都是你本人，所以签收记录会标为"本人确认"，如实说明这不是另一个人的独立核对。

### 失败了怎么办

任务失败后可以重试：

```sh
raindown task retry <任务编号>
```

重试后任务回到"待领"，需要重新领取，领取编号会换新；旧编号交上来的东西一律不收。

不想做了可以随时取消：`raindown task cancel <任务编号>`。等验收的结果单会随之作废。

## 查看任务

```sh
raindown task list                         # 全部任务，"种类"一列写着交付或托管
raindown task list --kind delivery         # 只看交付任务
raindown task list --stage unclaimed       # 只看待领的交付任务
raindown task list --stage waiting-human   # 等你处理的（验收、回答、授权）
```

## 约定：交结果单时要填什么、怎么验收

约定是数据目录（默认 `~/raindown-home`）下 `config/deliverables/<名字>.yaml` 文件。初始化时会建好默认约定 `general.yaml`：

- 要填"产出在哪"（必填）和"证据线索"（可选）；
- 交上来时先检查必填项有没有填，没填就不收；
- 收下后，由你对照任务目标看一眼产出是否符合。

**怎么改**：直接编辑这个文件，或者照着它复制一份新文件、起个新名字，建任务时用 `--deliverable <新名字>` 选它。可以调整的有：要填哪些项目（短文本、选项、数字、证据线索四种）、哪些必填、验收时给你看的提示。文件写错时，用它建任务会被拒绝并说明哪里不对，`raindown doctor` 也会指出来。

**改了影响哪些任务**：只影响之后新建的任务。每张任务在建的时候就把当时的约定固定下来了（`task show` 里能看到约定名和版本），之后改文件、甚至删掉文件，都不会影响已经建好的任务。

**观察期**：约定里可以写 `observation: { days: 7 }` 这样的观察期，本版本只记录和显示（`task show` 会注明"本版本不生效"），不影响签收。

## agent 现在能做什么

- agent 能看到"建交付任务"（`task_create`）和"领取"（`task_claim`）这两个工具，但现阶段调用会被拒绝（只有你本人能建和领），不会留下任何记录。
- "签收"（`task_accept`）和"退回"（`task_return`）只给你本人用，agent 根本看不到这两个工具。回复任务、取消订阅、接受或驳回知识提案、转移资源也一样。
- agent 也不能取消或重试交付任务。
- 以前给 agent 用的"建托管任务"工具已经改名为 `task_create_managed`。agent 如果还按旧方式（带角色、执行器）调 `task_create`，会收到提示让它改用新名字。
