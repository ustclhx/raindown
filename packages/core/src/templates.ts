import { kbFieldDocs } from './kb/schema.ts'
import { LOG_OPS } from './write/render.ts'

/**
 * `raindown init` 写入的模板文件。内容是确定性的（不含时间戳），且不包含任何密钥，
 * 因此初始化提交可以安全地跳过提交前钩子。
 */

/** 各仓库的 gitleaks 配置：在默认规则之上放行 `secret://` 引用（design D7）。 */
export const GITLEAKS_TOML = `# 由 raindown init 生成。在 gitleaks 默认规则之上，放行 secret:// 引用。
# 公开 token 被误报时，可在下方 regexes 中按需逐条加入允许项。
[extend]
useDefault = true

[allowlist]
description = "secret:// 是密钥引用，不是密钥本身"
regexTarget = "match"
regexes = ['''secret://[A-Za-z0-9._/-]+''']
`

/** 仅放行 sops 元数据中的加密 MAC，不放行整个文件或任何明文业务字段。 */
export const SOPS_ALLOWLIST = `
[[allowlists]]
description = "raindown: sops 加密 MAC 元数据"
regexTarget = "line"
regexes = ['''^\\s*mac: ENC\\[AES256_GCM,.*\\]$''']
`

export const CONFIG_GITLEAKS_TOML =
  GITLEAKS_TOML.replace('[allowlist]', '[[allowlists]]') + SOPS_ALLOWLIST

/** 钩子中用于识别 Raindown 管理的标记，`raindown doctor` 据此检查钩子是否就位。 */
export const HOOK_MARKER = 'raindown-managed: gitleaks pre-commit'

/** 提交前钩子：用 gitleaks 扫描暂存区，脱敏输出，发现疑似密钥时阻止提交（secret-hygiene）。 */
export const PRE_COMMIT_HOOK = `#!/bin/sh
# ${HOOK_MARKER}
# 由 raindown init 生成：提交前扫描暂存内容中的密钥。
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "raindown: 未找到 gitleaks，提交已阻止。安装：brew install gitleaks" >&2
  exit 1
fi
exec gitleaks git --pre-commit --staged --redact --no-banner --verbose .
`

export function brainAgentsMd(): string {
  return `# brain 知识库约定

> 由 \`raindown init\` 生成，说明 brain 里知识的写法，供人和各 AI 共同遵守。
> 已有的本文件不会被 Raindown 覆盖。

## 四级

文件属于哪一级只看它在 \`brain/\` 下的第一层目录，头部不写级：

- \`norms/<名>.md\`：规范。本人写的硬性要求，篇幅很短，按版本生效，每条写明怎么核。
- \`internal/<名>.md\` 或 \`internal/<子目录>/<名>.md\`：内部知识。项目说明、计划、资源、决策、笔记。
- \`skills/<名>/SKILL.md\`（及同一文件夹里的其他文件）：技能。按通行的技能文件夹格式写；写了要交什么的是做法页。
- \`research/<项目>/r-<编号>.md\`：外部调研。由 Raindown 生成，未核实，默认检索查不到。

\`<名>\`、技能文件夹名、\`internal/\` 下的子目录名只用小写字母、数字、连字符，以字母或数字开头，1–64 字符。
条目标识是相对 \`brain/\` 的路径去掉 \`.md\`，例如 \`internal/demo-plan\`；技能的标识是 \`skills/<名>\`。
符号链接、嵌套仓库、大小写不合规的名字一律不读。

其他位置的 \`.md\` 是旧格式文件：Raindown 不读，也不改动或删除；可按上面的目录手动挪，或删掉。

原始资料不在 brain 里：\`raw/\` 与 brain 同级，**只追加**，随手记写入 \`raw/inbox/\`，已有文件不得修改。

## 保留文件

- \`index.md\`：按级分组的索引，由 Raindown 重新生成，**不要手动编辑**；不列外部调研。
- \`log.md\`：变更日志，每次 Raindown 写入追加一行，**已有行不得修改**。
  行格式：\`YYYY-MM-DD <操作> <操作者> <简述>\`，操作为
  ${LOG_OPS.map((op) => `\`${op}\``).join('、')} 之一。
- \`journal/YYYY-MM-DD.md\`：按天分文件的工作日志，不是条目。

- \`bots/\`：bot 文件夹的存档，由 Raindown 写入，不是知识：检索和读取都不会给出，**不要手动编辑**。

## 谁能写

- 工作日志、随手记：任何操作者都可以直接追加。
- 规范、内部知识、技能：agent 不能直接改，只能提修改。本人开启自动生效后，只有新写的笔记、
  给笔记或已有的资源（账号和资料库除外）在文末补的一段，出处可靠并通过其他检查的才不用批；新建资源，
  改规范、技能、决策、计划、项目说明、账号、资料库，以及改动原文的，都要本人批准。
- 外部调研：只由 Raindown 的调研流程写入。
- 所有写入都先做密钥扫描，再提交到 git；不要在任何文件里写密钥明文，需要引用凭据时写 \`secret://<路径>\`。

## 链接

正文里的 \`[[<条目标识>]]\` 和指向 \`.md\` 的相对 Markdown 链接、头部 \`sources\` 里的条目标识或 \`raw/\` 路径，
都算知识内部的链接；代码块和行内代码里的不算。规范、内部知识、技能的正文不能链接外部调研，\`sources\` 可以列。

## 字段与篇幅

日期一律写作 \`YYYY-MM-DD\`。以下说明由 Raindown 的模式生成，与校验使用同一份定义。

${kbFieldDocs()}

## 校验

运行 \`raindown kb validate\` 检查全部知识；\`raindown doctor\` 检查数据目录是否完整，并提示旧格式文件。
`
}

export const BRAIN_INDEX_MD = `# 索引

> 由 Raindown 自动生成，请勿手动编辑。

（暂无条目）
`

export const BRAIN_LOG_MD = `# 变更日志

> 由 Raindown 追加，已有行不得修改。格式：\`YYYY-MM-DD <操作> <操作者> <简述>\`

`
