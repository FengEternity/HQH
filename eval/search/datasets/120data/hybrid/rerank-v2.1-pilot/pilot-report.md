# rerank-v2.1 小规模验证

模型只对每条候选给出 DIRECT、HIGH、PARTIAL、WEAK、UNRELATED 之一。程序按等级从高到低排序，等级相同则保留该次输入中的相对顺序。程序不改评分，不补评分，也不使用品牌、型号或视频编号做第二次排序。
System Prompt 版本 rerank-v2.1，SHA-256 `459ac116450d47940ddbf5bace52936c827fecdecc8278a9c450f16c319af538`。模型 hy3，温度 0，思考关闭。JSON Schema 要求 ratings 正好包含全部候选编号，且编号枚举顺序固定为 rerank-v2 的原始候选顺序，不随倒序或随机顺序改变。
人工等级没有进入模型输入。Q006、Q059 在调用后的对照里，沿用核查规则把标准答案未收录的候选记为 0。Q019 的未收录候选记为未标注，不记 0 分。失败没有重试。

格式探测 rating_schema_23：HTTP 200，接受 是。这次探测使用合成编号，不计入 9 次查询调用。

## Q006 中海达参数计算

| 条件 | 状态 | 原因 | 覆盖率 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| 原始顺序 | OK |  | 1 | 907 | 129 | 3278 | d99f47b10133f79180784b9ff0ddd0f516ad19644de1519a12778cd2787c9c35 |
| 倒序 | OK |  | 1 | 907 | 130 | 2741 | 768080bd5f4db3a5a79aecacf3ab90153b27d8d16cb83e8e91c30ba877fc671c |
| 随机顺序 | OK |  | 1 | 907 | 130 | 3070 | 5b18aa0c6e469f05275b7568b70478f3796a716527c0fac9a42d7714df16c05d |

| 视频 | 等级 | 原始评分 | 原始名次 | 倒序评分 | 倒序名次 | 随机评分 | 随机名次 | 三次评分相同 |
| --- | --- | --- | ---: | --- | ---: | --- | ---: | --- |
| 中海达rtk新建项目及参数计算 | 3 | DIRECT | 1 | DIRECT | 1 | DIRECT | 1 | 是 |
| 中海达仪器一键固定设置 | 0 | PARTIAL | 2 | PARTIAL | 4 | PARTIAL | 4 | 是 |
| 中海达仪器一键固定功能 | 0 | PARTIAL | 3 | PARTIAL | 2 | PARTIAL | 3 | 是 |
| 中海达仪器数据文件导出 | 0 | WEAK | 4 | UNRELATED | 5 | UNRELATED | 5 | 否 |
| 中海达rtk面测量实操 | 2 | WEAK | 5 | PARTIAL | 3 | PARTIAL | 2 | 否 |

评分三次相同的视频 3/5。
原始顺序：3 分和 2 分都排在全部 0 分之前：否。
倒序：3 分和 2 分都排在全部 0 分之前：否。
随机顺序：3 分和 2 分都排在全部 0 分之前：是。
与 rerank-v2 的原始顺序排序相比，Tau-b 为 0.4。
与 rerank-v2 的倒序排序相比，Tau-b 为 0.8。
与 rerank-v2 的随机顺序排序相比，Tau-b 为 0.6。

## Q059 怎么用实景画面找放样点？

| 条件 | 状态 | 原因 | 覆盖率 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| 原始顺序 | OK |  | 1 | 1763 | 317 | 4069 | 52e63bd333c5af2bd59a73df83990519c2a2fac6b0b058a5fe58b35149169550 |
| 倒序 | OK |  | 1 | 1763 | 321 | 4493 | 4eb5f2cabb4616c4b96065deaa44face6bc4efe3766280a1ac073691bbec2cf3 |
| 随机顺序 | OK |  | 1 | 1763 | 319 | 4879 | dab8bf3edd59d605627648000d7c3af7db1576eecb4e1700bff63cb0fd1583b8 |

| 视频 | 等级 | 原始评分 | 原始名次 | 倒序评分 | 倒序名次 | 随机评分 | 随机名次 | 三次评分相同 |
| --- | --- | --- | ---: | --- | ---: | --- | ---: | --- |
| 中海达 CAD 点AR点放样  实景点放样 | 3 | DIRECT | 1 | DIRECT | 8 | DIRECT | 3 | 是 |
| 司南RTK仪器实景点放样AR点放样 | 3 | DIRECT | 2 | DIRECT | 7 | DIRECT | 4 | 是 |
| 司南仪器CAD实景点放样 | 3 | DIRECT | 3 | DIRECT | 6 | DIRECT | 2 | 是 |
| 中海达实景点放样 | 3 | DIRECT | 4 | DIRECT | 5 | DIRECT | 7 | 是 |
| 南方仪器CAD实景点放样 | 3 | DIRECT | 5 | DIRECT | 4 | DIRECT | 6 | 是 |
| 千寻仪器AR实景点放样 | 3 | DIRECT | 6 | DIRECT | 3 | DIRECT | 1 | 是 |
| 南方仪器实景点放样 | 3 | DIRECT | 7 | DIRECT | 2 | DIRECT | 5 | 是 |
| 中海达CAD点AR放样 | 3 | DIRECT | 8 | DIRECT | 1 | DIRECT | 8 | 是 |
| 中海达RTK仪器CAD点放样 | 2 | PARTIAL | 9 | PARTIAL | 12 | WEAK | 10 | 否 |
| 南方仪器CAD点放样 | 0 | PARTIAL | 10 | PARTIAL | 11 | WEAK | 9 | 否 |
| 司南仪器CAD点放样 | 0 | PARTIAL | 11 | PARTIAL | 9 | WEAK | 13 | 否 |
| 南方RTK点放样 | 0 | WEAK | 12 | UNRELATED | 14 | WEAK | 12 | 否 |
| 司南点放样 | 2 | WEAK | 13 | UNRELATED | 13 | WEAK | 14 | 否 |
| 千寻rtk测绘仪器点放样 | 2 | WEAK | 14 | PARTIAL | 10 | WEAK | 11 | 否 |

评分三次相同的视频 8/14。
简介正文相同的视频：中海达 CAD 点AR点放样  实景点放样、中海达CAD点AR放样。三种顺序下等级都相同：是。
与 rerank-v2 的原始顺序排序相比，Tau-b 为 0.758242。
与 rerank-v2 的倒序排序相比，Tau-b 为 0.978022。
与 rerank-v2 的随机顺序排序相比，Tau-b 为 0.758242。

## Q019 RTK点测量

| 条件 | 状态 | 原因 | 覆盖率 | 输入 Token | 输出 Token | 延迟毫秒 | 输入 SHA-256 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| 原始顺序 | OK |  | 1 | 2515 | 557 | 6284 | 773f1b69d6e08b248c6d9a7fcf9b6b62524222fcc18fa55fec0bd9cc583b0466 |
| 倒序 | OK |  | 1 | 2515 | 578 | 6625 | 8f2f9eff056d292e5f5bb361495a9bc4b0e909311b9a5d4e174e5648bc53efd3 |
| 随机顺序 | OK |  | 1 | 2515 | 566 | 8836 | c16c969bd6534e9a3d516b6de8a2dfa2df57e0186a6cfd341b1b5f84a7d3eaf8 |

| 视频 | 等级 | 原始评分 | 原始名次 | 倒序评分 | 倒序名次 | 随机评分 | 随机名次 | 三次评分相同 |
| --- | --- | --- | ---: | --- | ---: | --- | ---: | --- |
| 司南点测量 | 3 | DIRECT | 1 | DIRECT | 4 | DIRECT | 4 | 是 |
| 南方点测量 | 3 | DIRECT | 2 | DIRECT | 3 | DIRECT | 1 | 是 |
| 中海达rtk点测量 | 3 | DIRECT | 3 | DIRECT | 2 | DIRECT | 3 | 是 |
| 千寻仪器点测量 | 3 | DIRECT | 4 | DIRECT | 1 | DIRECT | 2 | 是 |
| 南方RTK点放样 | 未标注 | PARTIAL | 5 | UNRELATED | 23 | UNRELATED | 19 | 否 |
| 中海达rtk新建项目及参数计算 | 未标注 | PARTIAL | 6 | UNRELATED | 22 | PARTIAL | 5 | 否 |
| 南方线测量 | 未标注 | PARTIAL | 7 | UNRELATED | 21 | PARTIAL | 16 | 否 |
| 华测RTK新建项目和参数计算 | 未标注 | PARTIAL | 8 | UNRELATED | 20 | PARTIAL | 15 | 否 |
| 千寻仪器线测量 | 未标注 | PARTIAL | 9 | UNRELATED | 19 | PARTIAL | 12 | 否 |
| 司南RTK仪器实景点放样AR点放样 | 未标注 | PARTIAL | 10 | UNRELATED | 18 | UNRELATED | 17 | 否 |
| 南方面测量 | 未标注 | PARTIAL | 11 | UNRELATED | 17 | PARTIAL | 13 | 否 |
| 司南线测量 | 未标注 | PARTIAL | 12 | UNRELATED | 16 | PARTIAL | 14 | 否 |
| 司南新建项目以及参数计算 | 未标注 | PARTIAL | 13 | UNRELATED | 15 | PARTIAL | 8 | 否 |
| 中海达实景点放样 | 未标注 | PARTIAL | 14 | UNRELATED | 14 | UNRELATED | 21 | 否 |
| 千寻仪器面测量 | 未标注 | PARTIAL | 15 | UNRELATED | 13 | PARTIAL | 6 | 否 |
| 南方仪器CAD点放样 | 未标注 | PARTIAL | 16 | UNRELATED | 12 | UNRELATED | 18 | 否 |
| 千寻仪器AR实景点放样 | 未标注 | PARTIAL | 17 | UNRELATED | 11 | UNRELATED | 20 | 否 |
| 千寻rtk测绘仪器点放样 | 未标注 | PARTIAL | 18 | UNRELATED | 10 | UNRELATED | 22 | 否 |
| 南方仪器实景点放样 | 未标注 | PARTIAL | 19 | UNRELATED | 9 | UNRELATED | 23 | 否 |
| 司南面测量 | 未标注 | PARTIAL | 20 | UNRELATED | 8 | PARTIAL | 9 | 否 |
| 中海达rtk线测量实操 | 未标注 | PARTIAL | 21 | UNRELATED | 7 | PARTIAL | 11 | 否 |
| 中海达rtk面测量实操 | 未标注 | PARTIAL | 22 | UNRELATED | 6 | PARTIAL | 7 | 否 |
| 南方仪器新建项目及参数计算（求转换参数） | 未标注 | PARTIAL | 23 | UNRELATED | 5 | PARTIAL | 10 | 否 |

评分三次相同的视频 4/23。
与 rerank-v2 的原始顺序排序相比，Tau-b 为 0.992095。
与 rerank-v2 的倒序排序相比，Tau-b 为 0.98419。

## 完整性与程序排序

9 次调用中合法 9 次。结构化输出使用的是探测已接受的 JSON Schema。合法结果的程序排序由等级和该次输入顺序唯一确定；同一次评分重复执行程序排序，结果保持不变。同等级视频的相对名次仍由该次输入顺序决定，所以评分不变时，换输入顺序仍会改变组内名次。
三种顺序都成功时评分完全相同的视频 15/42。这 15 条里，Q006 的 3 分视频、Q059 的 8 条 3 分视频、Q019 的 4 条 3 分视频都稳定为 DIRECT；Q006 另有两条 0 分视频稳定为 PARTIAL。不稳定的是中低档。Q019 在原始顺序把其余 19 条都判为 PARTIAL，倒序又都判为 UNRELATED。

## 是否作为 B、C1 的正式重排序器

暂不作为 B、C1 的正式重排序器。完整输出率是 9/9，但同一视频在三种输入顺序下的评分一致比例是 0.357143，Q006 的 3 分和 2 分是否稳定排在 0 分之前：否。逐条评分还没有同时满足稳定和这条已知顺序问题。

局限：只有三条查询、每种顺序一次。温度 0 仍可能在相同输入下改变评分。Q019 的未标注候选不能用来判断等级是否符合人工标准。这次没有证明五档评分在 120 条查询上优于 rerank-v2。
