# 最低工资通知语义核对台

编辑人员从本地通知中识别金额、单位、适用地区、时间及待遇计入口径，并把结论连回原文。仓库内的通知、机构、地区和金额均为合成示例。请以主管部门发布的正式文件办理实际业务。

## 运行

使用 Node.js 22 和仓库锁定的 TypeScript。在已准备依赖的环境运行 `npm run build`，以 `npm test` 运行回归测试，`npm run acceptance` 从命令行验证抽取、交接、回单、回查及标注核验，`npm run acceptance:dispute` 验证机构通知争议台的受理、裁定、异议与日期回查全流程。命令 `npm start -- --help` 查看完整接口。

- 用 `extract` 读取 `fixtures/demo.json` 生成初始快照。语料含地区目录（编号、名称、别名、父级）及带来源、来源性质、发布日期和版本的原文。
- 用 `queue` 看可核对的事实与疑点。使用 `manifest` 按来源、地区或事实类型发出交接单。示例筛选见 `fixtures/manifest-filter.json`。
- 回单记录交接批次 `batch`、交接单摘要 `manifest` 和 `decisions`。每项决定使用交接单中的事实编号 `fact`，以及 `decision`、`reviewer`、`reason`。用 `receive` 接收。重复提交完全相同的回单可以重放。遇到冲突先向原核对人确认。
- 用 `check` 或 `trace` 查一项案例；输入见 `fixtures/case.json`。用 `calendar` 查询一段时间。用 `compare` 查看两份快照对同一组案例的影响，`edition` 查看事实或证据位置变化。
- 用 `search` 搜原文词语，`source` 和 `diagnose` 查整个文档或单个条款。用 `score`、`gate` 对照独立标注和编辑门限，样例见 `fixtures/book.json` 和 `fixtures/quality-policy.json`。
- 各命令输出 JSON。带 `--out` 写新文件，目标文件若已存在且内容不同会拒绝覆盖。快照记录原文和证据坐标，读取时重新抽取核对。坐标按 JavaScript UTF-16 字符串索引计数，包含起点，结束位置不含在内。

## 查询口径

日期同时用于选择当日能够读到的版本和判断条款有效期。同一来源新版本公开后，旧版退出当日查询。每条有效期包含起止日；缺少结束日则持续有效。编辑批准之前，任何正式金额都处于待核对。草案、转述和生效状态不清的材料可回查，不能成为有效金额。

地区先按具体子区、再按祖先区匹配。正式条款中的地区排除同样作用于被排除区的下级。地区相同时，特定人群优先于一般人群，指定用工形式优先于各类用工。相同优先级出现不同金额或待遇时，输出争议和原文。月金额与小时金额独立判断。

只自动发布可确认含义的直接条款。需要另查档次、分辨多个作用域、识别未登记地区、解释带条件的例外或拆解混杂金额时，先查人工核对队列中的原文。未发现适用条款的输出为空，可以用 `trace` 看排除原因。重新导入编辑过的语料会生成新证据快照，旧核对记录仍可用旧文件回查。

## 机构通知争议核对台

两个机构在同一辖区、同一计量口径给出不同数额时，`dispute-*` 命令把受理来源、争议形成、复核与异议、按日期回查串成一条可审计流程。示例材料包为 `fixtures/dispute-demo.json`（含两份竞争月额通知、两份竞争小时通知、联合发布说明、小时口径委托书、撤回通知、两份裁定、转引与权限外说明、一份无分歧月额），`fixtures/dispute-late-candidate.json` 是裁定签发后才到的新候选增量包。运行 `npm run acceptance:dispute` 可从命令行完整走一遍该场景。

材料包格式为 `{edition,intakeDate,districts,organizations,materials}`：`districts` 与既有语料同构；`organizations` 登记机构编号、名称、别名与地位（`authority`/`adjudicator`/`group`/`other`），仅用于把原文中的署名解析到主体，**是否有裁定权仍由正文里的联合签发、委托与撤回证据决定，不按 `authority` 字段署名**。每份来件含 `id、kind、authority、published、received、effective?、area?、text`，`kind` 取 `notice|joint-release|authorization|withdrawal|ruling|relay|statement`。所有识别结果都带 UTF-16 坐标，回读时重新切片校验。

命令（均输出 JSON，状态型命令用 `--out` 写新核对台文件，目标已存在且内容不同会拒绝覆盖）：

- `dispute-build 材料包 --out 核对台`：受理并生成核对台，去重同内容重发，抽取候选、识别联合签发/委托/撤回/裁定/转引，按争议键形成争议处置项。
- `dispute-queue 核对台`：争议清单与状态、互相竞争的数额、无分歧口径（`settled`）、参考材料分类、未办结补核与重发去重。
- `dispute-show 核对台 查询`：查一项争议；查询为 `{"dispute":"DIS-…","date":"YYYY-MM-DD"}` 或 `{"key":{"area":"mist","basis":"monthly",…},"date":…}`。输出当时的竞争原句（含行号与坐标）、裁定依据与权限评估、委托/撤回状态、确认与异议、参考出处、仍有争议的数额分组。
- `dispute-history 核对台 查询`：`{"dispute":…,"date":…}` 回读某日状态；或 `{"dispute":…,"from":…,"through":…}` 按发布、生效、撤回、确认、异议等变更点分段。
- `dispute-caliber 核对台 案例`：直接复用既有 `check` 判定引擎，争议期间无分歧口径仍可正常给出。
- `dispute-manifest 核对台 筛选` / `dispute-receive 核对台 交接单 回单`：争议候选的交接批次与回单；筛选支持 `{batch,issuedAt?,disputeIds?,materialIds?,maximum?}`，回单每项用候选 `id`、`decision:approve|reject`、`reviewer`、`reason`，并绑定交接单摘要与候选指纹；完全相同的回单可重放。
- `dispute-confirm 核对台 确认声明`：编辑核对裁定后声明 `{dispute,editor,date,targets:[候选id],retainDissent:[候选id],reason}`；`targets` 必须与裁定原文列明的数额、口径、主体对得上，否则拒绝；省略 `retainDissent` 时默认保留其余候选。相同声明重放幂等。
- `dispute-object 核对台 异议`：另一位编辑对确认提交 `{dispute,editor,date,reason,confirmation?,candidate?}`；原确认编辑不能自提异议，异议自动开立只针对该争议的补核项。
- `dispute-ingest 核对台 增量材料包 --out 新核对台`：受理新通知、受托范围修改、撤回、新裁定等增量；同 id 或同内容重发去重（同一份材料重发不产生重复裁定），并只为受影响争议生成带原因的 `rechecks`，返回 `affectedDisputes` 与 `untouchedDisputes`。

关键口径：争议键是 `地区 + 计量口径(monthly/hourly) + 用工形式 + 劳动者人群 + 排除地区`，全部对得上且至少两种数额才建争议；月额与小时独立，指定地区/时段的小时委托不能覆盖月额（委托书的 `excludesBasis` 会参与匹配）。委托有效期含起止日，撤回自其生效日起使委托失效。裁定以 `issuedAt`（签发）与 `effectiveAt`（生效）分别驱动回读：生效前按原争议/委托状态回读，未生效决定与无真实裁定的转引、权限外说明一律进入 `referenceOnly` 并保留出处。裁定后才发现的候选不受原裁定针对；签发早于裁定的旧批次回单若试图覆盖这种候选，`dispute-receive` 以 `receipt-late-candidate` 拒绝；复核与补核只重办受影响争议。