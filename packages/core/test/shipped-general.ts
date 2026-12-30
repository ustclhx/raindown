/** 升级前 `raindown init` 写下的 `general.yaml`，连注释一起。 */
export const SHIPPED_GENERAL = `# 通用交付约定：交结果时要填什么、怎么检查。
# 必填项交齐就自动完成。想每张都亲自看，在 checks 里加一条 checker: human_confirm；
# 只想亲自看某一张，建任务时勾上"我要亲自看"。
# 改这个文件只影响之后新建的任务，已经建好的任务用建任务时固定的那一份。
title: 通用交付
description: 适合大多数一次性的工作，交的时候说清产出在哪。
fields:
  - name: output
    label: 产出在哪
    help: 例如文件位置、页面地址或提交编号，写一句话说清楚
    type: text
    max_length: 2000
  - name: evidence
    label: 证据线索
    help: 能帮人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>
    type: evidence
    max_items: 5
checks:
  - checker: required_fields
    params:
      fields: [output]
observation: null
`
