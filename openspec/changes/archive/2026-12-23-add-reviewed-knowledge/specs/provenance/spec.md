## ADDED Requirements

### Requirement: 外部调研作为来源
来源标记的 `via` SHALL 多一种 `kb:<外部调研标识>`：知识差异的 `sources` 里每列一条外部调研，标记里就多一项。提议者能读外部内容、`from_task` 带标记、或 `sources` 里有外部调研时，知识差异带来源标记。只有本人批准能摘标记（`provenance_cleared: true`），写进 `brain` 的可信条目文件不带标记；外部调研条目本身永远是未核实，不因被引用而变。

#### Scenario: 普通角色引用不到外部调研
- **WHEN** 只读内部内容的角色提一份差异，`sources` 写了一条存在的外部调研标识
- **THEN** 返回与引用不存在的标识逐字节相同的错误，没有生成建议
