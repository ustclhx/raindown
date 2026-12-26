---
type: note
title: 内容站 Meili 中文同义词与茶器别称配置
summary: 维护建盏/天目碗、盖碗/三才杯、紫砂/宜兴陶等 42 组茶器行话同义词，提升读者按俗称搜文章的命中率
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal/blob/main/config/meili-synonyms.json
verified_on: 2026-10-22
aliases:
  - 茶志搜索同义词表
  - 搜天目碗怎么命中建盏
---
茶友搜文章经常用俗称或旧称，而编辑正文偏向规范窑口名。我们在 [[internal/journal/res-svc-journal-search]] 里维护了一份双向同义词文件 `config/meili-synonyms.json`（目前 42 组），每周日全量重建或改文件合 `main` 后同步推送。

## 高频同义词组示例

- `["建盏", "天目碗", "黑釉茶碗"]`
- `["盖碗", "三才杯", "焗盅"]`
- `["公道杯", "茶海", "匀杯"]`
- `["紫砂", "宜兴陶", "紫泥壶"]`
- `["油滴", "鹧鸪斑"]`
- `["德化白瓷", "猪油白", "象牙白"]`

## 踩过的坑

不要把过宽的词做成双向同义词（比如把"白瓷"和"白茶"放一组或把"茶壶"和"茶具"等价），否则搜"白茶冲泡"会把几十篇德化白瓷器物文章全拉到第一页。每月看月度零结果搜索词表时按需增量补充。
