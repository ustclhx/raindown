# suggestions Delta

## MODIFIED Requirements

### Requirement: 只有本人能批或驳回
批准和驳回 SHALL 只能由使用者本人（网页会话或未降级的本人令牌）做；降级身份 MUST 返回 403 `user_only`，角色凭据（含代交凭据）MUST 返回 403 `forbidden`，账本不变。已批、已驳、已被取代的建议再批或驳回返回 409 `suggestion_closed`。驳回可附理由；驳回标了"按规则可以自动生效"的知识差异时 MUST 选"内容有误"或"不需要"。知识差异自动生效的例外见 `knowledge-evolution`；要做的事（`kind: task`）没有例外。批准与驳回都关闭收件箱条目。

#### Scenario: 人带的助手代批
- **WHEN** 人参与类别角色的代交凭据调用批准
- **THEN** 返回 403 `forbidden`，建议仍待处理
