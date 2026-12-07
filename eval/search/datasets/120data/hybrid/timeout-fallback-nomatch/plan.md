# Q077 与 Q118 采集准备

还没有发送模型请求。

每条只跑一次主动召回。从同一次轨迹离线生成两份 Top-15：确认失败交回空名单，以及确认失败回退最多 3 张。

两条合计最多 6 次模型往返，不重试。Embedding 和 Reranker 为 0。

若两条都没有触发，结论写“本轮未观察到触发，风险仍未知”，到此停止。若触发，只列出实际展示差异，不用两个样本估计发生率。

确认后运行：

```
Set-Location F:\HQHagent\HQH
node eval/search/scripts/hybrid-timeout-fallback-nomatch.js --run --confirmed
```
