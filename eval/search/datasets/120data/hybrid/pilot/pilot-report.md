# 12 条工程试运行

这组结果只验证调用、JSON 和失败处理，不纳入 120 条正式评测，也不下正式实验结论。
解析模型：hy3。主动召回使用 hy3，最多 3 次工具调用，每次最多 8 张卡片，预算 20000 毫秒。
findVideos 的视频按编号升序遍历。这是评测环境为了可复现采用的确定性规则，不是线上云函数原来的未指定顺序。
B 和 C1 使用同一模型、同一提示词、温度 0，并关闭深度思考。候选按视频编号升序送入，不含标准答案、相关性等级或评测结果。
只有模型最终输出的视频编号列表算有效排名。失败、超时和 JSON 解析错误单独记录，不补造排名。
空候选在正式实验中不调用重排序。本次试运行只对第一次空候选调用一次模型，其余记为 NO_CANDIDATES。

主动召回成功率 0.250000。JSON 数组正确率 0.250000。
B 重排序成功率 0.750000，未调用 4 条。
C1 重排序成功率 0.875000，未调用 4 条。
主动召回新增候选合计 4。

主动召回 Token：输入 ，输出 。按 TokenHub 广州公开清单，hy3 输入 1 元/百万、输出 4 元/百万，估算  元。
B 重排序 Token：输入 5193，输出 1070。清单估算 0.009473 元。
C1 重排序 Token：输入 5579，输出 1051。清单估算 0.009783 元。
调用走 CloudBase 网关。公开清单只用于估算，不是实际账单，缓存命中未计入。

| 查询 | 类型 | 规模 | B候选 | 召回 | 新增 | B重排 | C1重排 |
| --- | --- | --- | ---: | --- | ---: | --- | --- |
| Q002 项目参数计算 | DIRECT | small | 0 | OK  | 4 | OK  | OK  |
| Q032 主机无线升级 | DIRECT | median | 3 | OK  | 0 | OK  | OK  |
| Q019 RTK点测量 | DIRECT | large | 23 | OK  | 0 | FAILED RERANK_FAILED | FAILED RERANK_FAILED |
| Q042 项目参数在哪里设置？ | NATURAL_LANGUAGE | small | 0 | FAILED BAD_JSON | 0 | NO_CANDIDATES NO_CANDIDATES | NO_CANDIDATES NO_CANDIDATES |
| Q074 图纸底图怎么校正？ | NATURAL_LANGUAGE | median | 1 | FAILED BAD_JSON | 0 | OK  | OK  |
| Q059 怎么用实景画面找放样点？ | NATURAL_LANGUAGE | large | 14 | FAILED BAD_JSON | 0 | FAILED RERANK_FAILED | OK  |
| Q084 外业采集的点位如何交给内业做图？ | SEMANTIC_REWRITE | small | 0 | FAILED BAD_JSON | 0 | NO_CANDIDATES NO_CANDIDATES | NO_CANDIDATES NO_CANDIDATES |
| Q082 图纸上的坐标和仪器测出来的不一致怎么办？ | SEMANTIC_REWRITE | median | 1 | FAILED BAD_JSON | 0 | OK  | OK  |
| Q092 野外没有电脑，能不能直接更新测量软件？ | SEMANTIC_REWRITE | large | 5 | FAILED BAD_JSON | 0 | OK  | OK  |
| Q037 全站仪后方交会 | DIRECT | small | 0 | FAILED BAD_JSON | 0 | NO_CANDIDATES NO_CANDIDATES | NO_CANDIDATES NO_CANDIDATES |
| Q079 无人机怎么生成正射影像？ | NATURAL_LANGUAGE | median | 0 | FAILED BAD_JSON | 0 | NO_CANDIDATES NO_CANDIDATES | NO_CANDIDATES NO_CANDIDATES |
| Q077 全站仪怎么进行导线测量？ | NATURAL_LANGUAGE | large | 3 | FAILED BAD_JSON | 0 | OK  | OK  |

失败时不把工具卡片的插入顺序当作排名。C1 只排序当时已经存在的候选。
接口返回的模型名称：hy3。

