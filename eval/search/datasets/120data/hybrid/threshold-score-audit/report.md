# 重排等级和分数能否支持截断

原始等级和分数都不能覆盖这 120 条。93 条新请求的同次结果只留下排序，20 条复用记录不能代表全部查询。简单截断规则因此没有执行。建议停止在当前低阈值方案上继续调截断。

- 原始记录不可用：C1 可还原 20/120，C2 可还原 20/120，都只来自输入哈希一致的历史复用。
- 简单规则没有验证，所以不能给出精确率提高了多少。
- 现有证据属于缺少记录、无法验证。不值得为当前低阈值方案再投入截断调参。

本轮没有调用模型、Embedding 或 Reranker，没有读云索引，也没有重新打分。

## C1

同次补测文件是 `threshold-pool-compare/runs/C1/Qxxx.json`。新请求里实际写入的是 order、status、token 和指标，没有 `ratings`、`parsed_ratings` 或 `raw_content`。账本 `attempt-ledger.json` 只有 token、耗时和 request_id，C1 的 request_id 还是模型名 hy3，没有响应正文。

新请求 93 条，可还原 0 条。历史复用 20 条，其中输入哈希、候选编号和五档等级都能对齐的有 20 条。等级在 C1.rating.ratings，或在 e2e 标明 reused_b_rating 且 fixed-b 的输入哈希完全相同时，取 B.rating.ratings。取值是 DIRECT、HIGH、PARTIAL、WEAK、UNRELATED。空池 7 条，没有候选。

这 20 条是旧候选池上的同一次历史评分，只因本轮冻结输入哈希相同才复用。不能把它们的等级补到另外 93 个新池上，也不能用这 20 条代替 120 条。C1 到此停止。

## C2

同次补测文件是 `threshold-pool-compare/runs/C2/Qxxx.json`。新请求同样只保存了 order。账本里的 request_id 是供应商追踪号，本地没有对应的原始响应。现有 C2 实现只按 relevance_score 从高到低排序，没有约定一条可解释的分数线；由于新请求分数本身没有留下，这里也不再寻找分数线。

新请求 93 条，可还原 0 条。历史复用 20 条，其中分数能按 video_id 覆盖冻结池、且输入哈希一致的有 20 条，字段是 official/c2 的 relevance_scores[].relevance_score，并与 raw_response.results[].relevance_score 对应。空池 7 条，没有候选。

这 20 条同样不能代表全部 120 条。C2 到此停止。

## 去留

缺少关键的逐视频等级和分数。停止在当前低阈值方案上继续调截断，不追加模型调用，也不再组合其他信号或搜索新参数。
