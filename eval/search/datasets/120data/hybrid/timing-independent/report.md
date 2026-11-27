# 12 条四套架构独立端到端实测

查询为 Q001、Q009、Q013、Q019、Q012、Q042、Q051、Q058、Q077、Q086、Q081、Q118。四套架构分开冷嵌入，查询和架构都串行。同一条查询内部，关键词、查询嵌入加相似度、主动召回这三段互不依赖，外层秒表包含它们的并行墙钟，再接该架构自己的融合或重排序。B 不发主动召回。不跨架构复用召回或重排结果。

RAG 阈值 0.600，候选上限 30，评价窗口 15。视频快照 78 条，标准答案 445 行 v16。Prompt 和模型参数没有改动。本轮 HTTP 自动重试关闭。

这 12 条查询的最近秩 P95 等于样本最大值。它只描述这一次独立实测，不是 120 条全库端到端 P95。

## 墙钟分位

主统计保留超时、降级和正常空返回。

A 主统计 n=12：P50 15401 ms，P95 20024 ms。n=12 时最近秩 P95 是这 12 个数里的最大值。
A 去掉该架构召回超时后的对照 n=8：P50 13052 ms，P95 19733 ms。这列不是主统计。
超时：Q001、Q019、Q012、Q058。降级：无。正常空返回：Q042。Q001、Q019、Q058 超时后主动召回没有编号，双路池仍有返回。Q012 的双路池为空。

B 主统计 n=12：P50 2740 ms，P95 7311 ms。n=12 时最近秩 P95 是这 12 个数里的最大值。
B 去掉该架构召回超时后的对照 n=12：P50 2740 ms，P95 7311 ms。这列不是主统计。
超时：无。降级：无。正常空返回：Q012、Q042、Q118。

C1 主统计 n=12：P50 17716 ms，P95 26319 ms。n=12 时最近秩 P95 是这 12 个数里的最大值。
C1 去掉该架构召回超时后的对照 n=8：P50 14059 ms，P95 22503 ms。这列不是主统计。
超时：Q019、Q012、Q058、Q118。降级：无。正常空返回：Q042。Q019、Q058 超时后退回双路仍有返回。Q012、Q118 的双路池为空。

C2 主统计 n=12：P50 16639 ms，P95 20712 ms。n=12 时最近秩 P95 是这 12 个数里的最大值。
C2 去掉该架构召回超时后的对照 n=7：P50 13817 ms，P95 17578 ms。这列不是主统计。
超时：Q001、Q013、Q019、Q012、Q058。降级：无。正常空返回：Q042。Q001、Q013、Q019、Q058 超时后退回双路仍有返回。Q012 的双路池为空。

这 13 条是 A、C1、C2 各自的主动召回超时，不是 13 次重复的同一条查询。主动召回都没有留下编号。其中 9 条退回关键词加向量的双路后仍有返回：A 的 Q001、Q019、Q058，C1 的 Q019、Q058，C2 的 Q001、Q013、Q019、Q058。另外 4 条双路也是空的，所以最终返回空：A 的 Q012，C1 的 Q012、Q118，C2 的 Q012。分位数和费用账目没有因此重算。

## 逐查询外层墙钟

| 架构 | 查询 | 墙钟 ms | 结果 | 召回 | 排序 |
| --- | --- | ---: | --- | --- | --- |
| A | Q001 | 20024 | timeout | TIMEOUT | NOT_USED  |
| A | Q009 | 19733 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q013 | 15401 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q019 | 20015 | timeout | TIMEOUT | NOT_USED  |
| A | Q012 | 20010 | timeout | TIMEOUT | NOT_USED  |
| A | Q042 | 10420 | empty | OK_EMPTY | NOT_USED  |
| A | Q051 | 11822 | ok | OK_NONEMPTY | NOT_USED  |
| A | Q058 | 20015 | timeout | TIMEOUT | NOT_USED  |
| A | Q077 | 13387 | ok | OK_EMPTY | NOT_USED  |
| A | Q086 | 13052 | ok | OK_EMPTY | NOT_USED  |
| A | Q081 | 9499 | ok | OK_EMPTY | NOT_USED  |
| A | Q118 | 19724 | ok | OK_NONEMPTY | NOT_USED  |
| B | Q001 | 3039 | ok | — | OK  |
| B | Q009 | 7311 | ok | — | OK  |
| B | Q013 | 2834 | ok | — | OK  |
| B | Q019 | 7195 | ok | — | OK  |
| B | Q012 | 339 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q042 | 290 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| B | Q051 | 3093 | ok | — | OK  |
| B | Q058 | 5769 | ok | — | OK  |
| B | Q077 | 2495 | ok | — | OK  |
| B | Q086 | 2675 | ok | — | OK  |
| B | Q081 | 2740 | ok | — | OK  |
| B | Q118 | 318 | empty | — | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q001 | 17716 | ok | OK_NONEMPTY | OK  |
| C1 | Q009 | 22503 | ok | OK_NONEMPTY | OK  |
| C1 | Q013 | 22086 | ok | OK_NONEMPTY | OK  |
| C1 | Q019 | 26319 | timeout | TIMEOUT | OK  |
| C1 | Q012 | 20012 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q042 | 15883 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C1 | Q051 | 12805 | ok | OK_NONEMPTY | OK  |
| C1 | Q058 | 24947 | timeout | TIMEOUT | OK  |
| C1 | Q077 | 11691 | ok | OK_EMPTY | OK  |
| C1 | Q086 | 14059 | ok | OK_EMPTY | OK  |
| C1 | Q081 | 13570 | ok | OK_EMPTY | OK  |
| C1 | Q118 | 20018 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q001 | 20509 | timeout | TIMEOUT | OK  |
| C2 | Q009 | 12910 | ok | OK_NONEMPTY | OK  |
| C2 | Q013 | 20498 | timeout | TIMEOUT | OK  |
| C2 | Q019 | 20712 | timeout | TIMEOUT | OK  |
| C2 | Q012 | 20020 | timeout | TIMEOUT | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q042 | 15921 | empty | OK_EMPTY | NO_CANDIDATES NO_CANDIDATES |
| C2 | Q051 | 9215 | ok | OK_NONEMPTY | OK  |
| C2 | Q058 | 20324 | timeout | TIMEOUT | OK  |
| C2 | Q077 | 13817 | ok | OK_EMPTY | OK  |
| C2 | Q086 | 17578 | ok | OK_NONEMPTY | OK  |
| C2 | Q081 | 11148 | ok | OK_EMPTY | OK  |
| C2 | Q118 | 16639 | ok | OK_NONEMPTY | OK  |

## 请求与费用

嵌入 48 次，上限 48，人民币单价未知。主动召回合计 83 次，上限 108；A 26，C1 28，C2 29，各上限 36。B 重排序 9 次，C1 重排序 9 次，C2 10 次，各上限 12。待核 0 次。

hy3 公开单价估算 ¥0.171394，有 Token 的调用 88 次，缺少 Token 的调用 13 次。缺少的费用未知，不记为 0 元。嵌入费用未知。C2 输入 Token 7630，人民币费用未知。这不是账单。
