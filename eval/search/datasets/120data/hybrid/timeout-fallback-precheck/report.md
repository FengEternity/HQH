# 超时回退扩大验证预检

没有调用模型，也没有改生产配置。回退规则仍是已执行工具查询按原顺序轮流取卡、按视频 ID 去重、最多 3 个。阈值、关键词和 RRF 不变。

## 样本

无匹配查询 12 条：Q037、Q038、Q039、Q040、Q077、Q078、Q079、Q080、Q117、Q118、Q119、Q120。

有答案对照取自成功名单回放里净增相关对为 0 的查询，共 8 条：Q002、Q013、Q031、Q051、Q052、Q069、Q095、Q100。此前定向复测的四条有历史增益，不放进这组对照。

## 证据

全量计时保存了召回状态、耗时和 Token，没有保存当次执行的工具查询、卡片 ID 和顺序。正式结果同样只有工具调用次数和模型原文，没有卡片顺序。这些记录都标为历史回放证据不足。

Q077、Q118 在 C1 和 C2 都是主动召回超时。Q077 正式结果和 A 组计时是正常空返回。Q118 正式结果是非空，A 组计时是正常空返回。两边都没有可回放的卡片。

| 查询 | 组别 | 正式召回 | A | C1 | C2 | 回放 |
| --- | --- | --- | --- | --- | --- | --- |
| Q037 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q038 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q039 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q040 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q077 | 无匹配 | OK_EMPTY | OK_EMPTY | TIMEOUT | TIMEOUT | 历史回放证据不足 |
| Q078 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q079 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q080 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q117 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q118 | 无匹配 | OK_NONEMPTY | OK_EMPTY | TIMEOUT | TIMEOUT | 历史回放证据不足 |
| Q119 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q120 | 无匹配 | OK_EMPTY | OK_EMPTY | OK_EMPTY | OK_EMPTY | 历史回放证据不足 |
| Q002 | 有答案对照 | OK_NONEMPTY | TIMEOUT | TIMEOUT | OK_NONEMPTY | 历史回放证据不足 |
| Q013 | 有答案对照 | OK_NONEMPTY | OK_NONEMPTY | TIMEOUT | OK_NONEMPTY | 历史回放证据不足 |
| Q031 | 有答案对照 | OK_NONEMPTY | OK_NONEMPTY | OK_NONEMPTY | TIMEOUT | 历史回放证据不足 |
| Q051 | 有答案对照 | TIMEOUT | TIMEOUT | OK_NONEMPTY | OK_NONEMPTY | 历史回放证据不足 |
| Q052 | 有答案对照 | OK_NONEMPTY | TIMEOUT | OK_NONEMPTY | OK_NONEMPTY | 历史回放证据不足 |
| Q069 | 有答案对照 | OK_NONEMPTY | TIMEOUT | OK_NONEMPTY | TIMEOUT | 历史回放证据不足 |
| Q095 | 有答案对照 | OK_NONEMPTY | TIMEOUT | TIMEOUT | OK_NONEMPTY | 历史回放证据不足 |
| Q100 | 有答案对照 | OK_NONEMPTY | OK_NONEMPTY | TIMEOUT | OK_EMPTY | 历史回放证据不足 |

## 已经能够配对的记录

只有定向复测保存的 8 次运行带有工具查询和卡片顺序。其中 6 次超时已按同一批卡片做过配对：空名单对照，以及最多 3 张卡片的回退。Q043 两次不是超时，沿用原名单。

逐次合计：净增相关 8，挤出相关 0，新未标注 2。跨两轮去重后：净增相关 6，挤出相关 0，新未标注 2。

这 8 次都不覆盖 12 条无匹配查询，也不能代表净增为 0 的有答案对照。Q093 第 2 轮是其中唯一净增相关为 0 的超时，回退引入 2 个候选，新进入 1 条未标注视频。

## 前瞻采集

需要新采集的是上面 20 条。每条只跑一次主动召回，用同一份轨迹离线比较空名单和回退。正常完成、实际超时、完全没有工具卡片的运行都保留。

请求上限按全量计时里这些查询的单次最大往返数，定为每条 3 次、合计 60 次。已知标价约 ¥0.068115，来自 60 次历史运行里 120 次有 Token 的调用；另有 15 次超时没有 Token，不记为 0 元。这不是账单。

12 条无匹配里，C1 和 C2 都超时的只有 Q077、Q118。8 条有答案对照里也有单次超时，例如 Q002 的 A 和 C1、Q069 的 A 和 C2，但那些轨迹同样没有卡片。新采集每条只跑一次，实际超时可能不多；少就按少数报告，不把正常完成改记成超时。

这一轮不发请求。确认后再采集。
