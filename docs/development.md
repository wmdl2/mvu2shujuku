# 开发、验证与排查

变量适配的公共回归为 `node test/run-tests.js --grep '统一变量入口|EJS变量getter'`，实际工厂同时在无 Node 外部作用域的 VM 和冻结 EJS 中执行。`test/fill-adaptation-host.js:verifyVariables` 复用真实宿主入口，检查原生/SQLite 的动态写入、历史、角色筛选和缓存隔离；完整场景为 `node test/real-host.js --only=fill-adaptation`，必须固定数据库实际 commit 和隔离数据。历史选择夹具先检查消息确实存在，别用当前值补缺失历史；EJS 中 `SillyTavern` 是上下文对象。见[本批结果](validation/2026-10-08-variable-adapter.md)。

世界书冲突弹窗布局单独用 `node test/worldbook-conflict-layout.js`，加载实际 `worldbook-save` 工厂、扩展样式和宿主完整 CSS，验证宽屏/窄屏/大字体、按钮文字单行且不溢出、等宽同排、真实鼠标操作和键盘取消。纯排版修改不重启酒馆或重复全量保存验收；此前只有鼠标能点的交互验收不足以证明按钮排版正常。

世界书保存的公开回归入口为 `node test/run-tests.js --grep '世界书保存|世界书存储|保存复核|保存进度|保存后复核'`；宿主验收为 `node test/real-host.js --only=worldbook-save`。这批改变宿主持久化语义，需检查实际保存按钮、可选备份下载、覆盖/另存绑定和刷新后读回；无需因此重复模型填表或完整成本基准。

[文档索引](README.md) · [运行时契约](runtime.md)

本文维护稳定的开发流程；具体测试数量与版本证据见日期验收记录。文中的仓库路径均相对仓库根目录。

## 开始工作

检查 `git status --short`，保留已有未提交改动；按[索引](README.md)定位模块与函数。以对应版本上游源码核对行为，来源见[参考说明](../REFERENCES.md)。

使用通用结构和语义规则，不针对卡名、角色名或某张卡的字段制作特例。无法证明等价的脚本和 EJS 保留并报告。

兼容失败先定位对应版本原实现，复用可合法复用的代码，再处理必要的存储适配。对照验证从相同完整初始状态和实际操作出发，比较结果、结构、事件、校验与失败行为；仅将表格读回再写入自身不能证明 MVU 行为等价。涉及公开/隐藏数据拆分时，覆盖删除、插入、移动和容器替换，包含公开值相同而隐藏值不同的元素，防止通过按值猜测掩盖信息丢失。确认接口缺少操作信息时，记录限制并讨论方案，不另造语义或把失败测试改成接受差异。

### 提示词维护原则

维护方向以[转换器职责与独立填表基线](architecture.md#转换器职责与独立填表基线)为准。新增卡片问题先分为数据/API 契约、作者业务文本、输出协议冲突和执行阶段差异；自然语言业务文本不自动成为新解析语法。沿用已有DDL、列说明及JSON列内部定位，不默认新增路径映射提示或分组信息；跨组依赖由用户配置分组处理。保持作者条件、限制和例外；业务文本不能直接推导强制类型或权限。用户已决定在现有书新增统一填表适配条目，完整明确的纯旧格式只从发送视图排除、业务原文保留；已实施范围与证据见[统一适配验收](validation/2026-10-08-fill-adaptation.md)，不把它扩大为任意脚本或真实模型质量保证。

更新计算的验收优先检查实际填表请求、条目路由、EJS 渲染次数、读取状态和写入归属；有副作用时补充失败、重试和取消路径。不以“独立模型”推断正文不会渲染共享条目，不为本轮另建正文/填表共享随机缓存。下面的拆分说明仍描述当前产品实现及限制，后续实现变化需同步更新。

数据库1.2.6的 `manualUpdate(options)` 是手动重建入口，会清空所选表后重新生成；传入消息数组和消息编号不能把它变成增量填表。验证日常更新应走正常自动填表，通过公开 `setUpdateConfigParams/getUpdateConfigParams` 设置并核对实际触发参数。固定响应只更新一个字段时，必须同时比较其他字段以及刷新后的完整状态，不能只检查目标值。

完整静态旧格式只从请求副本保守排除，源条目继续保留。格式槽中的分析正文可能带有业务要求；不能因它位于输出示例中就整段删掉。验证完整标签结构、实际操作对象及明确占位目标后才排除语法/占位载荷；不完整结构、EJS 动态载荷、真实目标/值、引用数据、YAML 共享节点保留。既有纯协议说明识别仅在完整输出结构内使用，不增加自然语言措辞白名单去理解新业务句子。

世界书业务文本不再使用逐句路径改写和动态代码分流。结构/类型/权限解析仍有明确职责，表格说明保持既有契约；保存源条目与实际发送视图分别验收。运行时须调用被公开回归测试的同一工厂，浏览器内联工厂需在无 Node 外部作用域的 VM 中执行。

表格 note 与操作触发条件描述业务约束，新转换仅使用宿主 SQL 填表协议及实际 DDL／行数据；不逐表重复停用协议的定位分支，也不在单例业务句子中固定 `row_id=1`。旧参数 `native`／`both` 仅作为迁移入口接受，生成 SQLite 产物并报告，不能据旧参数名称把回归结果算作原生模式通过。关键范围决定（例如新增响应协议、改变默认行为）先向用户说明并确认，再实现。公开样本对照需区分数据映射与动态说明正文缓存，文案变化可更新缓存，不能笼统声称完整 layout 字符串不变。

提示词以含义完整、字段归属清楚和操作安全为优先，篇幅不是首要目标。不得为了精简删除字段
含义、单位、格式、例外条件、更新规则或有用的操作示范；无法确认内容重复时保留。
列名由表头/DDL 提供，note 应保留原卡给出的业务说明，不凭常识补写作者没有提供的规则。
同一字段内逐字相同的条目可以去重，不把多个字段的说明或条件折叠成一个模糊标签。
规则清洗不能仅凭「指令」、操作名或路径判断内容无用；改写已识别的 MVU 机制时，保留参数值、
前置条件和例外。含义不明或夹杂业务的文本保留原文，并用公开合成用例覆盖这些边界。
调整示例须检查类型、范围、枚举、JSON 编码和完整定位，并明确区分示范值与本轮实际值。
SQL 示例应实际执行并核对结果，不能仅测试其包含 INSERT/UPDATE 字样。

### 变量接口变更检查

以[完整接口清单](validation/2026-10-25-variable-api.md)检查裸函数、命名空间、iframe 绑定及切卡还原，不用某张卡的字段覆盖代替入口覆盖。新增布局路径或存在性字段时，同时核对宏解析、状态分流和实际写入；仅测试读回路径已展开不足以证明守卫也使用相同名称。公共接口回归使用实际工厂和助手真实的 Lodash 合并／bind 方式，VM 夹具须提供真实宿主本来就有的依赖。

## 构建与测试

```bash
node build-extension.js
node test/run-tests.js
node test/run-tests.js --grep "桥|扩展"
node test/run-tests.js --list --grep "初始化"
node test/run-tests.js --verbose
```

维护要求：

- 修改源码后必须运行 `node build-extension.js`。
- 构建后检查 `index.js` 语法，并确认 `manifest.json` 与源码版本一致。
- 提交或推送已完成的产品行为变更前，默认完成发布收尾：递增补丁版本，将“未发布”更新日志转为带版本和日期的正式条目，同步 README／兼容清单并重建产物；用户明确要求保留草稿或指定版本时按其要求处理。纯文档或命名整理不自动升级版本。版本与文档仍使用旧值的一致性检查不能代替版本升级。
- 按可独立验收的行为组成批次：局部修复先跑相关 `--grep`，一批修改稳定后、交付前统一运行一次全量回归和构建；不要求每个编辑步骤或每个待办完成后都跑全量。
- 默认模式只输出运行数量和最终汇总；通过用例的 `console.log/info/debug/warn/error` 均不打印。
- 每个用例单独保留最后 20 条日志，单条最多 2000 字符；失败时在断言堆栈后回放，既保留现场又限制输出/上下文占用。
- 仅在主动诊断时使用 `--verbose` / `-v` 或 `TEST_VERBOSE=1`；详细模式显示分组、每条通过用例和完整 VM/数据桥日志。
- 长批次可用 `TEST_PROGRESS=1` 只显示当前用例，保留业务日志抑制，便于识别中断位置。
- `test/real-host.js` 将源码构建到隔离扩展目录；交付时另行构建根目录并比较文件内容，不依赖硬链接。环境与固定版本证据见[实机记录](validation/2026-09-11-host.md)。

## 验证范围

### 测试集与独立验收样本

已有十五张社区卡都经过分析并影响过实现，作为固定社区基准集继续全量验收；不能再从中划出几张，称为从未参与开发的独立测试集。公开合成用例按上游行为与存储契约组织，社区卡中稳定复现的问题应提炼为最小公开回归，避免公共测试依赖私人原卡或被忽略的旧源码。

后续新增样本可在检查前登记为独立验收集，先冻结构建与预期，再执行验收。按 Schema／脚本来源及行为类型覆盖新组合，同一作者模板的近似卡不要分到两边后当成独立证据。失败样本一旦用于修改实现，就转入基准集和对应行为回归；新的独立样本用于下一轮验收。当前尚未登记独立新卡，不虚报盲验数量。

社区基准固定原卡、远程脚本内容和指纹，并记录实际宿主、开关、生成布局与受测构建；重新转换时更新产物身份，保留旧记录。原卡初始化、转换结构、实际 SQL 自动更新、完整状态保存重载和真实模型质量分别报告。固定模型响应通过只能证明实际调用及存储链路，不能证明所有剧情分支可玩。社区原文件默认仅留本地；公开分享前核对作者授权。

旧桥与旧展开布局夹具单独标注版本和用途，不算作当前转换布局的端到端验收。独立验收不是替代上游源码对照：出现失败仍先核对原实现的结果、结构、事件与失败行为，不增加角色卡特例。

状态展示与回复清理使用 `node test/real-host.js --only=reply-status`，可用 `--reply-modes=sqlite` 只补验未通过的存储模式。夹具启用角色脚本并导入内嵌世界书；就绪轮询仅吞掉预期的 `MVU_DATA_NOT_READY`，其他异常继续上抛。助手消息接口返回后仍可能等待宿主防抖保存，重开验证必须先等待对应 `/api/chats/save` 成功响应，不能把即时内存变化当作落盘。

正文回调使用 `node test/real-host.js --only=message-update`；同样支持 `--reply-modes=sqlite` 增量验收。公开运行时夹具需装入实际解析库；涉及稳定时间窗的虚拟定时器同时推进 `Date.now()`，数据库替身必须更新真实持久化帧，不能只修改内存表。

本地 Schema 接入、缺失根组、世界书别名、创角档案和助手入口恢复的公开回归在 `test/card-api-compatibility.js`。完整宿主入口为 `node test/real-host.js --only=card-api`，固定 DB/TH/ST 版本，覆盖 native 与实际 SQLite 的解析、一次业务变换、档案保存和重载。夹具必须开启酒馆助手对该角色的脚本功能，且导入内嵌世界书；单个脚本标为 enabled 不能证明它已运行。

Schema 独立默认初始化、多行成员调用、同名字段类型、`.or(...)` 联合切换及未声明字段删除使用 `test/community-card-contracts.js`；宿主入口为 `node test/real-host.js --only=community-cards`。启动前检查夹具实际默认值能满足共用入口的生命/金币/背包前置条件；新宿主入口须接入角色级助手启用与内嵌世界书导入，不能只复用写入断言。失败清理不应以 UI 模式切换覆盖原异常。

语料批次同时核对世界书初值和实际采用的首分支原值；表格读回后再写入自身只能证明编码自洽，不能证明源数据保真。其他分支先检查根组布局覆盖，并区分原始字段、Schema 归一化字段及实际宿主初始化，不能把不同分支与同一个基线直接比较。

特殊关联提示使用 `node test/real-host.js --only=prompts --filter-initvar --relation-prompts`。
模板库存和同一请求的说明增量由 `test/measure-template-delta.js` 计量，复现与边界见
[增量测量](benchmarks/prompt-2026-09-15.md)。夹具按实际列编码读写，路由回调异常交回主流程收尾。

新增相关源码改动或检查失败时，先运行受影响的场景；实机失败先定位原因，再重跑受影响的场景。纯文档修改无需重跑产品测试。

连续调试时可在隔离环境使用 `--keep-server`，后续用 `--reuse-server --only=...` 复用专用服务器。浏览器仍由测试脚本管理；结束后关闭保留的服务器。不要连接日常使用的酒馆实例。

通用路径、标量类型和规则迁移边界使用公开 `test/converter-contracts.js`；双模式实际保存/重载使用 `--only=converter-contracts`。宿主夹具必须满足共用入口的前置条件；特殊原型键在 Playwright 参数和返回值边界使用 JSON 文本传输，再解析为 own-key，不能把测试工具的键丢失算成产品失败。

使用 Node 22，开始前执行 `node --version`。核心回归使用内置模块、仓库源码和 vendored 解析库。

TauriTavern 的 iframe/global/滚动组件取证使用 `node test/tauritavern-audit.js`，需要参考源码树、参考 SillyTavern 的 jquery/lodash 和 Playwright 浏览器。占位符组件另需参考 SillyTavern 的 TypeScript，脚本从助手源码提取实际函数并去除类型。可用 `MVU_REFERENCE_ROOT`、`MVU_HELPER_ROOT` 选择参考区和助手源码版本，`MVU_TAURI_AUDIT_OUTPUT` 指定结果目录。脚本只用公开合成卡、当前插件构建和实际参考模块，数据库 API 为替代实现；原 MVU 对照运行真实 initGlobals 发布函数，engine/store/watch 为替代实现。默认输出观察记录，退出成功不等于正式 WebView/native/SQLite 验收通过；`MVU_TAURI_ASSERT_FIXED=1` 额外断言 v0.4.9 修复的接口行为、原发布协议冷恢复读值和无浏览器异常；占位符分支由 `test/tauritavern-placeholder.js` 执行实际助手消息更新/刷新函数与 TT updateMessageBlock/渲染事务，格式化、前端挂载、装饰器和数据库为替代实现。覆盖边界见[运行兼容性审查](validation/2026-10-03-tauritavern-runtime-audit.md)。
手机尺寸发送和真实 DOM 虚拟化管理链使用 `node test/tauritavern-mobile.js`，另需支持 participant 的助手 4.11.2 源码和 TT 2.3.0 固定的 virtual-core 3.17.7（默认读参考 TT 的 node_modules，可用 `MVU_TAURI_VIRTUAL_CORE_ROOT` 指定包目录）。使用实际 TT composition/controller、发送函数、助手 participant 与高度测量；Vue 挂载、格式化及数据库替代。`MVU_TAURI_MODES=virtual` 可只补虚拟化路径。脚本断言既包括正常接口，也包括仍存在的宿主滚动现象，退出成功不等于缺陷已修复。版本、复用命令和 Android IME 未覆盖范围见[手机与虚拟化检查](validation/2026-10-04-tauritavern-mobile-virtualization.md)。

同一组件脚本的 `MVU_TAURI_OWNERSHIP=1` 补测提示词模板 1.17.9 实际显示渲染和 vendored EJS 引擎引起的虚拟化节点归属冲突；世界书、环境、正则及收尾回调替代。`MVU_TAURI_OWNERSHIP=all` 与手机／虚拟化原场景统一运行。断言包含预期归属保护触发，不以退出成功宣称模板组合全面兼容。

删楼与重新生成的组件风险检查用 `node test/tauritavern-rollback-risk.js`，需要参考区的 TT、数据库、助手源码，以及参考 SillyTavern 的 TypeScript/lodash。`MVU_REROLL_SCRIPT_JSON` 可指向外部重Roll脚本 JSON，补测其实际原生/全流程/回填函数；只记录文件指纹，不复制正文。`MVU_ROLLBACK_AUDIT_OUTPUT` 指定结果 JSON。17 项基础观察及 6 项可选脚本观察既包含正常对照，也包含已确认的条件风险；数据库事务、完整回放、UI、网络和 I/O 为夹具替代，不能当作 Android 或最新版 native/SQLite 验收。详见[重新生成与表格回退风险](validation/2026-10-05-tauritavern-regeneration-rollback.md)。

SQLite 执行检查另需 Python 3 标准库 `sqlite3`：Windows 默认 `python`，其他平台默认 `python3`，可用 `PYTHON` 指定解释器；测试进程固定 Python UTF-8 输入，与 Node 传入的 JSON 编码一致。实机另需宿主与浏览器依赖。
JSON 路径更新及固定附属字段的填表、重载和删楼场景使用 `node test/real-host.js --only=json-path`，
范围见 [JSON 与合表验收](validation/2026-09-14-json-path.md)。

| 改动 | 验证 |
| --- | --- |
| 纯文档 | 链接、内容准确性、`git diff --check`；无需重建或启动宿主 |
| 转换、运行时、构建代码 | 相关行为回归，再全量测试、构建、产物语法检查 |
| 宿主事件、持久化、保存或 UI | 加测受影响的真实宿主场景 |
| 性能 | 同环境同输入对照，分别记录 CPU、调用数、真实保存耗时 |

`test/synthetic-card.js` 是公开合成卡；`test/fixtures/` 为不提交的参考卡附加数据。公开 checkout 缺失私有 fixture 时明确跳过对应测试，其余核心回归仍运行。异步边界优先使用可控时钟与 deferred Promise。`test/legacy/` 的冻结旧桥只用于兼容测试。

测试数量只在日期验收记录和更新日志中维护，不在本流程复制。`node test/benchmark-diff.js` 测量边界见[差异基准](benchmarks/diff-2026-09-10.md)；`node test/benchmark-refresh.js` 对照完整转换和参数刷新。内存测量不证明真实聊天端到端提速。

## 高频排查

### 初始化失败

1. 看 `[SyncBridge]` / `[游戏初始化]` 的第一个 SQLite 错误。
2. 对照 DDL 检查是否把描述文字当成枚举，或把哨兵值写进数值 range。
3. 检查 JSON 列默认是否为合法 `{}` / `[]`。
4. 确认宏已替换，固定表/列名未被动态宏改写。

### 前端反复刷新或卡顿

1. 统计 `replaceMvuData` 实际调用次数，不要把每个 CRUD 的栈误当成多次前端提交。
2. 统计 `manual_crud`、`MVU 变量更新`和事件总线发送数。
3. 检查批量写入的表更新回调是否被抑制，结束后是否只广播一次。
4. 比较写前与读回 `stat_data` 形状，检查是否人为补入「键名」或丢失部分嵌套字段，形成回声振荡。
5. 若删楼/切 swipe 后表已回退而前端未变，检查 `[聊天回放兜底/*]` 是否取得完整快照；旧值和半物化表不应被提前广播。

### 表格有值、前端缺字段

1. `window.getAllVariables()` 检查数据库映射结果。
2. `Mvu.getMvuData()` 检查前端实际视角。
3. `AutoCardUpdaterAPI.exportTableAsJson()` 检查运行时表格。
4. 核对 layout 的 `path` / `writePaths` / 展开列路径。
5. 检查 `_扩展数据` 是否含未建列叶子，读回时是否“只补缺失”深度合并。

### 切卡后读到上一张卡

- 检查当前 layout 表名与 `exportTableAsJson()` 的表名差集。
- 确认写库在运行时异步加载窗口内被拒绝，而不是把上张卡的表作为当前基线。

## 改动检查清单

交付任何转换/兼容修复前，至少检查：

- [ ] 是否为通用结构规则，而非卡名/字段特例。
- [ ] 轻量桥登记、扩展运行时及历史桥退出交接是否仍符合各自契约。
- [ ] 完整初始化与普通差量更新是否没有混淆。
- [ ] 无变化写入是否跳过持久化和事件。
- [ ] 动态键、有限通配键与真无限结构是否正确分类。
- [ ] JSON 类型、默认值和 CHECK 是否一致。
- [ ] 未知脚本/EJS 是否被保守保留。
- [ ] 宏是否调用 SillyTavern 原生替换。
- [ ] 切卡、首楼替换、多 swipe 和 iframe 路径是否考虑。
- [ ] 相关测试与全量回归是否通过。
- [ ] `node build-extension.js`、`node --check index.js`、`git diff --check` 是否通过。
- [ ] 版本号、`README.md`、`COMPATIBILITY.md` 和对应架构文档的对外声明是否一致。

## 文档与行尾

架构与流程变化更新对应现行章节；验证结果记录在日期验收文档。公开文档不包含私有角色卡内容、凭据或机器绝对路径。

| 内容 | 保存位置与提交规则 |
| --- | --- |
| 产品源码、构建产物、可持续运行的回归测试 | 按对应目录维护，审查后提交 |
| 架构、使用说明、可复用的产品验证摘要 | `docs/`、`docs/validation/`；保留版本与证据边界，避免重复过程日志 |
| issue／PR 草稿、未定责调查、一次性诊断说明 | `docs/audits/`；本地忽略，不放入公开验证目录 |
| 临时取证脚本、私有卡、原始请求、截图、日志和备份 | `.tools/`；本地忽略。脚本成为可复用产品回归后再迁入 `test/` |

任务结束时提炼稳定结论并更新现行文档，过程与草稿归档；无复用价值的大文件在证据被替代后清理，不按日期自动删除未完成调查的唯一证据。公开文档不链接本地忽略文件。提交按任务选择文件并检查暂存差异，避免用 `git add .` 混入其他任务；`git push` 只上传提交，`.gitignore` 不会取消已跟踪文件的跟踪。

源码和 Markdown/JSON/CSS/YAML 按 `.gitattributes` 使用 LF；图片和压缩文件不转换行尾。上游仓库遵循各自策略，不混合行为修改与大范围行尾变化。生成包中的 vendor 与模板字面量保留内容。

本轮审查形成的通用检查项：规则迁移核对完整条件和明确表列绑定；变量校验覆盖初始化、更新及保存重开；表名核对宿主物理身份而非显示名；数据归属同时核对布局 `cols`、`path`、`writePaths` 和 `mirrors`，不能据字段简称判断缺失。宿主验收使用正常配置页和实际请求，固定响应仅证明接口行为。具体发现与证据见[15卡审查](validation/2026-10-07-community-deep-audit.md)。

纯 InitVar 的作者 Schema 预处理、数据就绪后登记、开场替换与实际双模式保存重开使用 `node test/real-host.js --only=opening-schema`；夹具公开，不依赖私有角色卡。

## 分批验收与证据复用

每批先写清行为边界、受影响入口与缺失证据，复用上一批已通过且指纹未变的结论。按“转换/读回 → 写入载荷与读回 → 实际运行时 → 必要宿主场景”推进；针对性检查稳定后再跑一次全量，不按每次编辑重复全量。

启动浏览器前，用 Node 检查夹具满足所复用宿主函数的前置条件，包括初值、表头、模式及安装产物。运行宿主验收前固定源码和构建指纹；运行中不要修改受测源码。失败先区分产品、夹具、环境，保存证据后只补失败或尚未覆盖的路径，不能把夹具失败当成产品结论。

实机脚本默认将运行数据、截图和日志写入仓库内被忽略的 `.tools/real-host/`。报告受测版本、命令、结果和未覆盖项时，保留可核对的摘要，避免提交原始数据或长日志。

有限字段、完整声明路径与业务 ID 列使用 `node test/real-host.js --only=bound-fields`，覆盖 SQLite/原生模式的初始化、写入、重载和删除。启动前核对浏览器安装的操作系统；可用 `MVU_TEST_BROWSER` 指定本机可执行文件。模板作用域拒绝等初始化问题可加 `--sp-warnings`：在加载前启用隔离宿主的警告选项，避免只凭最终超时推断根因；诊断可用 `MVU_INIT_TEST_TIMEOUT` 缩短等待。

完整 JSON 容器回归：`node test/run-tests.js --grep '完整JSON容器'`；
夹具预检查：`node -e "console.log(require('./test/full-json-host').preflight())"`；
实机入口：`node test/real-host.js --only=full-json`。若只改变 DDL 默认值，
`--full-json-initial-only` 可补实际初始化/刷新而不重跑全部状态链；证据须区分两次受测包。
静态成本：`node test/measure-json-containers.js`，按模板部件计量，不代替完整请求或真实模型质量测试。


### 转换结果界面验收

结果视图逻辑位于 `src/result-view.js`，运行时调用同一个工厂，装配器通过 `toString()` 内联。
纯逻辑与模板刷新回归用 `node test/run-tests.js --grep '结果设置'`，包括旧配置缺字段、显式 false、其他导出设置保留和布局不变。
宿主用 `node test/real-host.js --only=ui`；直接进入转换界面场景，不先执行聊天写入验收。
公开三表夹具在 `test/frontend-card.js`，两张选中表和一张对照表用于检查选择隔离；
`test/frontend-host.js` 覆盖筛选后选择、批量数值、主注入开关、下载/配置复用、报告文本安全与窄屏截图。
独立组件布局检查用 `node test/frontend-layout.js`，覆盖深色、浅色、自定义主题与宽屏窄侧栏／手机的 9 组组合；同时检查外层编辑器与内部列表的溢出。`MVU_TEST_FONT` 可指定本地中文字体，不把字体资源打包进项目。


### 转换配置与合表验证

配置数据规则直接调用 `src/conversion-profiles.js`，用真实的模板合并和结果视图配置方法：

```sh
node test/run-tests.js --grep '转换配置|手动合表'
node build-extension.js
node test/conversion-profile-ui.js
```

独立浏览器检查复用布局测试的 Playwright/Chromium 安装及 `MVU_REFERENCE_ROOT` 配置。
它加载完整扩展包，通过真实按钮完成转换、配置确认、下载与合表；SP/ST 接口由替身提供，
不启动 SillyTavern 服务，也不证明宿主持久化行为。覆盖拒绝配置不覆盖旧配置、手动合表刷新失败
不提交来源引用，以及成功后保存引用；还检查拖入选择、报告复制、结果区顺序、选项变更提示、取消重转保留编辑、多个导出与保存载荷的一致性，以及保存失败后继续显示未保存状态。世界书模块和 HTTP 是明确的宿主替身，运行真实保存／存储适配器；不能省略已有世界书前置步骤。输入来自公开合成卡，无需私人夹具。

可选第一个参数指定受测 `index.js`；`MVU_PROFILE_UI_TEST_DIR` 指定产物目录，默认
`.tools/conversion-profile-ui`。浏览器退出由 `finally` 清理，错误导致命令失败。


### 表格提示输出对照

`test/table-prompt-cases.js` 提供公开输入，`test/table-prompt-baseline.json` 保存重构前的输出摘要。v0.6.0 按用户确认的方案收敛说明后，33 个公开样本的完整模板与 v0.5.1 一致，冻结基线保持原内容；新增规则迁移由独立回归覆盖。旧版比较过程不成为公开回归对本机旧源码的依赖。
`test/table-prompt-output.js` 同时经过 Node 转换核心与无 `require` 的浏览器装配 VM，比较完整模板、
layout 和逐表 sourceData。模板摘要包含实际字符串，因此说明、空白、SQL 示例及字段内容变化都会被发现。

```sh
node test/run-tests.js --grep '提示输出冻结|表格提示工厂'
```

摘要按 33 种模式/容器/说明配置组合登记。有意修改提示或结构时，先核对失败用例所指向的表，
确认实际文本与结构差异，再更新相应期望；不为让重构通过而整体重新生成基线。
日常措辞修改按相关用例验证，不因存在冻结样本而增加整套宿主或成本基准验收。


### 写入结果与旧接口

新调用使用 `writeStatDiffToDbResult` 的 `ok`，不要用计划数量判断成功，也不要读取旧失败标记。
`test/table-writer.js` 覆盖同一实例的交错结果、降级、回放跳过和部分写入；
`test/runtime-native.js` 经过实际装配的运行时检查候选拒绝与有界重试。

```sh
node test/run-tests.js --grep '写入结果|写入适配模块|开场快照|当前楼批次|写入楼层|数组差量'
```

纯接口调整优先复用这些调用载荷和 VM 行为检查；涉及宿主保存能力或读回语义时再补对应实机场景。


### 内存生命周期验证

```sh
node test/run-tests.js --grep '运行内存|runtime globals|runtime windows|旧桥|切卡'
node test/runtime-memory-browser.js
```

第二条使用与独立界面验证相同的 Playwright 安装（可用 `MVU_REFERENCE_ROOT` 指定资料目录），
执行真实窗口登记工厂，循环创建/移除 100 个 iframe，然后通过 CDP 回收并检查弱引用。
覆盖还原失败的弱键记录，不启动酒馆；结果可用 `MVU_MEMORY_TEST_RESULT` 指定 JSON 输出路径。
这证明受测组件的引用能够释放，不代表完整宿主长时内存曲线。新增缓存时应检查所有顶层持有者，
不能仅凭局部 observer 已 disconnect 判断窗口已释放。


### 数据库安装形态与版本识别

```sh
node test/run-tests.js --grep 'SP版本识别|模板内部列|VWD动态说明：目标 SP'
node test/sp-version-browser.js
```

浏览器组件沿用 Playwright 测试环境，以固定响应模拟旧 `spv9.2.5.1` 和新 `naiv1` 官方模块 URL，验证 iframe 的真实 import
和 ResourceTiming。只模拟数据库公开 API，不运行完整数据库，不将此结果写成新版宿主兼容验收。
官方标签历史用于确认功能存在，最低受测版本与功能引入版本须分别记录。

远程 Schema 与分支契约在 `test/remote-schema.js`；异步生产入口是 `core.convertWithRemoteSchemas(input, options)`，同步 `convert` 继续支持调用方传入 `remoteSchemaSources`。每项快照包含 `url`、`source`，异步入口核对指纹并绑定脚本索引；`preserveRemoteSchemaUrls` 保留原链接，`refreshRemoteSchemas` 强制刷新分析缓存。缓存最多32项、5分钟，失败不缓存。`localizeRemoteSchemas` 是显式核心选项，含 `import.meta` 的模块拒绝直接本地化，其他依赖仍可能外部加载。下载代码仅在隔离执行环境中构造登记所需 Schema，不在宿主页面启动作者业务。

宿主 `--only=remote-schema` 可单独验收远程场景；`--only=community-cards` 同时运行 `test/remote-schema-host.js`，验证原模块登记、实际变换、状态读取不重复下载、分支根组与混合类型切换，以及删行后动态字段的业务键定位。先检查公共夹具的源码/列编码与启动前置条件；固定构建后验收，运行中不修改受测源码。语料输入先使用原始 InitVar 或该分支，不用新表格读回数据充当原始输入；作者脚本的模块导出、启动副作用与 Schema 组件单独处理。

远程夹具应等当前脚本 iframe 完成原登记后再冻结下载计数，不能把尚未完成的脚本启动计入状态读取成本。数据库导出可能返回克隆快照；同批删行后动态字段按最新快照的业务键重新定位，并在成功写入后更新本批快照以合并后续字段。

### Schema 执行依赖与验证

生产 Schema 执行使用固定的 Zod 4.4.3、Acorn 8.16.0、Lodash 4.18.1 与本项目 JSON 修复库，许可证在 `src/vendor/schema-engine-LICENSES.md`。独立公开构建工具 `tools/schema-engine` 带锁文件：在该目录运行 `npm ci --ignore-scripts`、`node build.js`，然后在项目根运行 `node build-extension.js`。普通源码开发无需重新安装或重建依赖包。

`test/schema-execution.js` 通过真实生产入口验证等价属性语法、函数与循环、词法作用域、登记调用链、默认值及数据写读；未知必要依赖、环境字段名和构造超时应明确失败。`node test/schema-execution-browser.js` 检查构建中的浏览器执行器；`node test/real-host.js --only=remote-schema` 另外检查真实宿主浏览器转换，以及原脚本运行时校验和两种存储模式。测试依赖 Node 22；浏览器检查沿用真实宿主测试的 Playwright 环境。不要把旧静态解析辅助 API 的成功当作启用注册 Schema 的生产验收。

## 状态迁移验证

数据库 2.1.3 普通聊天的正文切稿与跨卡复制使用 `node test/real-host.js --only=content-revisions`。该场景从真实迁移面板复制所选候选，并检查两份正文、状态栏 iframe、数据库物理回放和来源 JSONL。 [运行条件与验收值](validation/2026-12-10-content-revisions.md)

聊天复制相关回归：`node test/run-tests.js --grep 聊天迁移`；真实宿主使用 `MVU_HOST_SCENARIO_FILE=test/chat-transfer-host-case.js node test/real-host.js --only=chat-transfer`。夹具创建两条状态不同的源聊天，再用名称不同、增加字段的新卡经真实保存按钮迁移，核对所选分支、源文件不变和新聊天重开状态。`MVU_CHAT_TRANSFER_NATIVE_SOURCE=1` 额外覆盖无须打开来源的普通 MVU 文件路径；复用本批已经生成的来源夹具可用 `MVU_CHAT_TRANSFER_RESUME_SOURCE=1`，不得跨未核对的版本复用。详见[验收记录](validation/2026-11-15-chat-transfer.md)。

公开回归：`node test/run-tests.js --grep 状态存档`；真实宿主：`node test/real-host.js --only=state-transfer`。启动前运行 `node -e "require('./test/state-transfer-host').preflight()"`，冻结源码／根构建。验收实际按钮与预览、全聊天 JSONL 备份、四向迁移、额外表在普通目标匹配、隐藏值、小数、跨布局和重载持久化，并核对取消／过期预览不写入。

状态迁移续验 `node test/real-host.js --only=state-transfer-failure --keep-server` 依赖主迁移夹具已经生成的公开合成档案和普通聊天目标；覆盖真正的 HTTP 保存失败、回退重载、取消备份不下载、原生 chat 部分迁移，以及纯 Zod 字段范围／类型筛选后的 SQLite 重载。自包含 CardApi 工厂也必须在无 Node 外部作用域 VM 中测试，断言恢复检查没有调用作者变换、动态默认、跨字段 refine 或 provider。

精细布局回归入口为 `node test/run-tests.js --grep '布局规划|复杂对象边界|类型契约'`；真实 SQLite 使用 `node test/real-host.js --only=fine-layout`，同一服务补验显式传 `--reuse-server`。复用历史公开夹具时可传 `MVU_HISTORY_REUSE_STATE=1 MVU_HISTORY_RECHECK_WRITES=1` 与 `--only=message-history`，按实际包装读取角色元数据，等待提交值而非待写覆盖值。服务身份从 `MVU_REFERENCE_ROOT` 或真实参考目录、dataRoot 与端口核验，不猜测工作树内另有 refs 副本。


## 历史缓存校验与调度验证

新增来源契约、复制和扫描的相关回归可用 `node test/run-tests.js --grep '历史来源|历史读取复制|历史准备扫描'`。来源身份不是内容修订，仍需存储图、swipe与会话校验；参考[本批验证](validation/2026-11-01-runtime-performance-followup.md)。公开规模夹具位于 `docs/benchmarks/fixtures/runtime-performance-card.js`。

历史缓存修改使用生产工厂，覆盖深层等长修改、数组换位／增项、字段增删与布局原位修改；不能只测根引用或最终值。后台合并须验证实际来源变化后失效、内容未变的通知不清空缓存、显式准备不等待防抖、卸载清理和让出主线程后的过期拒绝。公开断言放在 `test/message-history.js`，性能对照只说明具体合成输入，不推算手机倍率；SQLite 验收固定公开历史接口版本并核对实际 SQL 模式、读回与重开。避免为减少准备次数删掉隔离来源保护。追加／删尾、旧楼深层修改、共享存储别名、并发中的上下文变化及单楼／翻页准备范围使用 `node test/run-tests.js --grep '历史缓存性能|历史准备范围|变量前端准备'`；同一状态固定楼层摘要和真实 SQL 保存重开结果，性能数字注明是否冷缓存、模型请求轮次及计时范围。见[本轮验证](validation/2026-11-01-history-preparation-performance.md)。
