# rerank-v2.1 冻结

冻结时间以本文件写入仓库为准。此后正式实验只使用这一版。

- 版本：rerank-v2.1
- System Prompt SHA-256：`459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538`
- 原文位置：`rerank-v2.1-pilot/prompt.json`，以及 `eval/search/scripts/hybrid-rerank-v21.js` 里的 `RATING_SYSTEM`
- 模型：hy3
- 温度：0
- 思考：disabled
- 输出：JSON Schema 约束的五档评分 `DIRECT`、`HIGH`、`PARTIAL`、`WEAK`、`UNRELATED`
- 程序排序：等级从高到低，同等级保留该次候选输入顺序。不补评分，不按品牌、型号或编号再排序。

不再因为 Q006、Q019、Q059、Q086 或其他查询修改 Prompt、等级、模型或请求参数。扩大稳定性抽查已经达到「8 条里问题查询不超过 2 条」的标准，结果在 `rerank-v2.1-stability/`。
