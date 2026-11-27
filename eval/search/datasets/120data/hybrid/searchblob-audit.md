# 关键词正文核查

完整 searchBlob 使用生产代码 buildSearchBlob，包含标题、简介、摘要、口播稿、转写片段、品牌、型号、标签、实体和别名。
内容哈希只覆盖：title、intro、tags、brandName、modelName、transcript。口播稿为空时才改用转写片段。
哈希未覆盖、但检索正文包含：searchAbstract、entities.models、entities.actions、entities.menus、entities.aliases、transcriptSegments。
生产数据没有修改，第一阶段关键词结果没有改写。

视频 78 条。
内容哈希与 Baseline V2 快照一致 78 条。
库里存有 searchBlob 78 条。
库存正文与生产规则重建的完整正文一致 78 条。
库存正文与重建正文没有差异。
完整正文与只含哈希字段的正文一致 0 条。
摘要非空 0 条。
实体或别名非空 0 条。
带转写片段 78 条。

用完整 searchBlob 重跑 120 条关键词后，与第一阶段 keyword-results.csv 不同的查询有 0 条。
120 条查询的名次、视频编号、档位和上架时间一致。
仅去掉哈希未覆盖字段后，排序发生变化的查询有 0 条。
去掉这些字段后，120 条关键词排序没有变化。

模型调用门槛：库存正文必须等于重建正文，并且 120 条关键词结果必须与第一阶段逐条一致。任一不成立就停止，不调用模型。
