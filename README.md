# 教学工具路演证据流核验台

教研活动的主持、演示人员和独立观察席使用离线工作台复核演示片段。所有示例均为合成活动。工作台保存能追及原始字节的内部档案，另提供公开片段清单。

## 协议

输入为 UTF-8，以 LF 或 CRLF 分行，空行完结一条记录。每条包含唯一 event 和 id，id 标识会话，多个 data 行拼成一个 JSON 对象。冒号起始行是注释。坏记录恢复到下一个空行。原件位置用半开字节区间，支持任意读块大小。

来源清单 sources 含唯一 id 与本地相对 path。活动目录有 show、rooms 和 seats，席位含 id、room、role。主持席 moderator 开闭和登记答辩，演示席 operator 登记操作与片段，观察席 observer 独立出具核查。

- 公共事件属性为 sequence、minute、received 和 seat。open 含 team、room。step 含 tool、result（done 或 error）、note。answer 含 topic、text。clip 含 clip、半开范围 start 和 end、access（public 或 internal）。close 的 outcome 为 complete 或 abandoned。
- 独立观察文件的 checks 包含 id、session、clip、seat、seen、观察范围和 verdict（confirmed 或 obscured）。有效观察覆盖整个片段。会话需要有效闭幕与成功操作，观察证据有冲突时暂停放行。
- 发布接收文件格式为 show-receipts/1，含 show、签发摘要 report、distributor 和 copies。每项有 session、clip、begin、end、received、disposition（ready 或 declined）。签发之前的来单与未批准的片段单独登记。

## 使用

使用 Node.js 22 和锁定依赖构建。npm run desk -- --help 可查看入口。preview、issue 按收件截止时间计算结论。verify 用原始输入复算。evidence 面向工作人员复核原字节，public 只列出准许发布的片段。changes 比较两个期次。reconcile 和 verify-reconciliation 对签发范围及实际交付接收记录进行复核。

npm test 执行全部测试。npm run acceptance 验收早晚两期、逐字节解析、独立观察、原件核对和历史档复算。

## 排映、现场回单和异常处理

schedule 读取 show-programme/1 计划。该计划指定 show、report、edition、slots 和 requests。场次包含 id、room、begin、end、capacity。申请包含 id、session、clip、audience、priority、submitted 和依先后排列的 preference 场次编号。已批准片段按优先级及收件时点安排，按实用时长和场地冲突检查。一段片只能在一期计划中安排一次。verify-schedule 可复算已签发的安排，compare-schedules 帮助查变动。

venue 对照已签发安排核对 show-venue/1 格式的真实放映复核。填写 programme 摘要、show、具备房间资格的 seats 和 observations。观察行记载 id、seat、request、room、from、to、recorded、audience 和 result。结果为 played、interrupted 或 cancelled。有争议的记录与未经授权的来源分别显示。verify-venue 用原始材料复核已经签发的核对单。

triage 汇总已签发的异常。followup 对比不同期次。audit-intake 复查某个来件原始半开字节区间里与异常相交的确切记录，可能损坏的原文以 Base64 回传。recover 可对原始问题提供另行签认的补证、豁免和重新打开。show-repairs/1 修复日志需绑定原报告摘要和实际问题内容，记录 desks 和 tickets。问题不因其他报告中存在相似条目而被关闭。

## 回访（补问）

revisit 处理主持漏问后发起的公开回访。回访文件格式为 show-revisits/1，含 show、签发报告摘要 report 与 campaigns。每个 campaign 含 id、真实问题 topic、opened 与可空的 closed、授权主持 moderators、样本 samples、responses、consents 与 releases。样本由 session/clip 加备注对象 subject 与实际展示版本 version 共同定位；subject 或 version 不同即拆成独立分块分别判断，永不合并。

- 回访必须绑定真实问题与可比样本：topic 须是签发报告里出现过的 answer 主题，样本须是报告中存在的片段。对不上的问题记 unknown_topic，对不上的样本、授权同意或发布记 unknown_sample，未在 campaign 登记的分块记 undeclared_partition，均进 extras，不会被当成有效答复。
- response 的 kind 区分 answer、fragment、imported、excerpt。中途追加的分块（fragment）、导入的其它队提问（imported）与此前现场摘录（excerpt）只登记到 history，分别标 fragment_only、imported_question、excerpt_only，不能闭合问题；主题不符标 topic_mismatch，非授权主持标 seat_not_authorized。仅完整 answer 计入。闭合后无有效答复为 unanswered，有效答复文本不一致为 disputed，一致为 answered；未闭合一律 open。早于 opened 或晚于 cutoff 的记录进 ignored。重放按内容去重，同一 id 出现不同内容记 competing_response_id 且不参与判断。
- 结论只在 campaign 闭合（closed 不晚于 cutoff）后产出。带 --baseline 复算时，changed 列出同次补录里结论因此改变的样本，opened/closed 列出新出现或消失的分块。verify-revisit 用原始材料复算，并核对 baseline 摘要；compare-revisits 对比两期已签发回访。
- releases 给出同次发布的片段，consents 给出对应受众的同意。公开片段按受众匹配：有同意为 consented，明确拒绝为 denied，缺同意为 missing_consent；内部片段恒为 internal_clip，不要求同意也不发布。
- revisit-public 只列已闭合、公开片段且确认为 answered 的样本与结论，不含答复正文、备注或任何可追及原件的字节区间。仅内部复盘的样本与说明纵使判断正确也不会出现在公开清单；完整说明保留在签发的内部审计与 evidence 流程里。
