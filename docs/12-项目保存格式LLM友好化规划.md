# 项目保存格式 LLM 友好化规划（`.odem` / B 方案：JSON 重排版）

> 编号：docs/12
> 状态：规划稿（B 方案，取代并搁置自定义 DSL 方案）
> 搁置稿：`docs/12-项目保存格式LLM友好化规划-v6-自定义DSL搁置.md`（已提交 `dbaf7f5`）
> 关联：`apps/web/src/projectFile.ts`、`packages/contracts/src/model.ts`、`packages/contracts/schema/ModelDocument.schema.json`、`packages/contracts/src/constants.ts`（schemaVersion = '0.2'）

---

## 1. 路线选择与依据

### 1.1 为什么从自定义 DSL 改为 JSON 重排版

上一版（v6 自定义 DSL）经五轮审查仍存在语法复杂度膨胀与 1 项 P0，且一个更根本的假设未经检验：**自定义格式是否真的比模型已充分训练的 JSON 掌握得更好**。核查结论：

1. **格式合法性维度，JSON 有结构性优势**：JSON 处于预训练分布内，且主流推理框架（XGrammar / Outlines / SGLang / Structured Outputs）提供 token 级约束解码，可将 JSON Schema 编译为 token mask，从数学上杜绝非法输出。SLOTBENCH（EMNLP 2025 Industry）中 Qwen-2.5-14B 纯 prompt 的 schema 准确率为 0.0%，接入 XGrammar 后 92.2%。自定义语法虽可用 CFG 约束，但需自行编写并验证文法。
2. **紧凑格式的收益幅度有限且依赖数据形态**：TOON 官方基准（4 模型 × 244 题）显示 72.2% vs JSON 71.4%、token 少 42.6%；另一口径 73.9% vs 69.7%、省 39.6%，准确率差仅 0.8–4.2 个百分点；官方明确说明「深层嵌套、结构不齐时与 compact JSON 基本持平」。该基准亦**不测生成自定义格式输出**。本项目 `params` 异构、嵌套、含长 `body`，且要求 LLM 双向编辑，正落在基准未覆盖区间。
3. **自定义语法规则本身成为出错面**：v6 为信息无损累积了位置化 token 双形式、方括号属性引号例外、双向边配对、别名作用域标记、四条规范化等价等规则，全部依赖 prompt 遵守。

**结论**：保留 JSON 语法，只重排结构与筛除冗余。这既消除了最初识别的核心问题（节点/边物理分离、重复字段名），又保留 JSON Schema 约束解码与预训练分布优势。

**B 的定位（规模驱动，而非 token 驱动）**：B 的价值不在于省 token（实测见第 4 节），而在于**大规模下让局部编辑在信息上自足**。A 中 `lines[]` 与块分离，读一个块需在 O(m) 条边中扫描匹配其 id；当模型大到需按块切片或受上下文窗口限制时，A 的切片不含任何连接信息，LLM 无法正确增删块或支路。B 把 `out`/`in` 挂在块内，单次局部查询降为 O(deg)，按块切片仍自带完整邻接。这是规模增大后 B 相对 A 的实质优势。

### 1.2 三种候选路线（阶段 1 对照实验对象）

| 路线 | 做法 | 状态 |
|---|---|---|
| A | 现有格式化 JSON（2 空格缩进、节点/边分离） | 基线 |
| **B** | **仍是 JSON，但邻接内联 + 短键 + 紧凑序列化，后缀 `.odem`** | **本文件方案** |
| C | 自定义行语法 DSL（v6） | 已搁置，作为实验对照 |

### 1.3 目标与硬约束（沿用已确认前提）

- **人类可读性：零优先级**（人类阅读完全依赖 UI）。
- **向后兼容：零优先级**（项目早期，但旧 `.json` 仍可加载）。
- **信息无损：最高优先级硬约束**。现有 JSON 能保存的所有信息，`.odem` 必须全量承载；只能「重排 + 筛除冗余」，不得删除任何有语义差异的字段。精确定义见第 5 节。
- **双向连接均内联**：出边与入边都挂到节点上下文下，便于 LLM 理解与修改（用户明确取舍，接受 token 代价）。
- **布尔值一律显式 `true` / `false`**，禁止标记式布尔。
- **`view` 信息整块隔离**：作为独立顶层键，LLM 可判定与结构无关、整段忽略。

---

## 2. 核心设计

### 2.1 保留 JSON 数据模型，改动三处

1. **邻接内联**：`semantic.lines[]` 不再作为独立长数组，拆为各块的 `out`（出边）与 `in`（入边）数组。`parseOdem` 按 `id` 重建 `semantic.lines[]`，下游 `ModelDocument` 契约与编译器完全不变。
2. **边字段短键化 + 消除嵌套**：原 `{"id":"L1","from":{"block":"i_theta","port":"x"},"to":{"block":"sin_th","port":"u"},"signal":"theta"}` 改为 `{"i":"L1","fp":"x","tb":"sin_th","tp":"u","sig":"theta"}`；宿主块 id 由所在块提供，无需重复写 `from.block` / `to.block`。
3. **紧凑序列化**：`JSON.stringify` 无缩进、无空格；空白无语义，LLM 可按需展开。

其余字段（boundaries / config / parameters / view）保持原字段名，避免无谓的认知负担与键名冲突。

### 2.2 为什么 `view` 不短键化

`view` 是纯显示附件，LLM 管理时应整段忽略。保留原字段名（`label` / `style` / `icon` / `collapsed` / `portLabelsVisible` / `appearance` / `points` / `text`）能让它一眼被识别为几何元数据，强化隔离效果；压缩它的 token 收益小，却会增加键表复杂度与歧义风险。

---

## 3. 格式规范（`.odem` B 方案）

### 3.1 顶层固定结构与顺序

```json
{"format":"odem-1","schemaVersion":"0.2","id":"demo-model","name":"...","semantic":{...},"view":{...}}
```

| 顶层键 | 含义 | 约束 |
|---|---|---|
| `format` | **格式版本标签**，本版固定 `"odem-1"` | 必填、字符串；详见下方「格式版本判别」 |
| `schemaVersion` | 契约版本原值（当前 `'0.2'`） | 必填、原样回填，不恒写死 |
| `id` / `name` | 同 `ModelDocument` | 必填 |
| `semantic` | 语义段：编译器与 LLM 管理输入 | 必填，见 3.2–3.6 |
| `view` | 纯显示元数据：不参与编译与语义，LLM 可整段忽略 | 可选，见 3.7 |

**格式版本判别（新旧格式与后续扩展的唯一入口）**：

- 旧 `.json`（`ModelDocument`）**没有** `format` 键；新 `.odem` 恒以 `"format":"odem-1"` 开头。加载按内容而非后缀判别，旧文件无需迁移。
- 判别规则：顶层对象含 `format` 且值为 `"odem-1"` → 走 `parseOdem`；不含 `format` → 走 `parseProject`；含 `format` 但为其他值（如未来 `"odem-2"`）→ 明确报错「不支持的工程格式版本：<value>」，不静默按旧格式解析。
- 后续扩展格式时只需新增版本标签与对应解析器，旧版文件继续按标签分派，无需改动加载层判别逻辑。
- `format` 与 `schemaVersion` 职责分离：`format` 标识文件结构版本（本方案），`schemaVersion` 标识 `ModelDocument` 契约版本，两者各自原样回填。

固定键顺序便于 LLM 建立「语义在前、几何在后」的稳定结构预期。`semantic` 内顺序固定为 `blocks` → `boundaries` → `config` → `parameters` → `constants` → `outputs` → `subsystems`；块内顺序固定为 `id` → `t` → `p` → `ports` → `out` → `in`。

### 3.2 块声明与双向内联邻接

```json
{
  "id": "i_theta",
  "t": "Integrator",
  "p": {"x0": 0.2},
  "out": [{"i": "L1", "fp": "x", "tb": "sin_th", "tp": "u", "sig": "theta", "ty": "real", "d": 1}],
  "in": [{"i": "L0", "sb": "gain_k", "fp": "y", "tp": "dx/dt"}]
}
```

**块字段映射**（`SemanticBlock`）：

| `.odem` 键 | 契约字段 | 说明 |
|---|---|---|
| `id` | `SemanticBlock.id` | 必填，原样 |
| `t` | `SemanticBlock.type` | 必填，覆盖 `BLOCK_TYPES` 全部 15 类（`constants.ts:153-169`） |
| `p` | `SemanticBlock.params` | 必填，`Record<string, unknown>`，JSON 原生承载任意值（含布尔 / null / 数组 / 嵌套对象 / 中文键） |
| `ports` | `SemanticBlock.ports` | 可选，`PortRef[]`，原名原结构 |
| `out` | 出边数组 | 可选，见下表 |
| `in` | 入边数组 | 可选，见下表 |

**边字段映射**（`Line`）：

| `.odem` 键 | 契约字段 | `out`（挂在源块 `B` 下） | `in`（挂在目标块 `B` 下） |
|---|---|---|---|
| `i` | `Line.id` | **必填** | **必填** |
| `sb` | `from.block` | 宿主块 `B` 提供，不写 | 显式写出 |
| `fp` | `from.port` | 显式写出 | 显式写出 |
| `tb` | `to.block` | 显式写出 | 宿主块 `B` 提供，不写 |
| `tp` | `to.port` | 显式写出 | 显式写出 |
| `sig` | `Line.signal` | 可选，有值必写 | 同 `out` |
| `ty` | `Line.type` | 可选，有值必写（`real`/`vector`/`boolean`） | 同 `out` |
| `d` | `Line.dimension` | 可选，有值必写 | 同 `out` |

**四元组重建公式**：

- `out` 行（宿主块 `B`）：`from = { block: B, port: fp }`，`to = { block: tb, port: tp }`。
- `in` 行（宿主块 `B`）：`from = { block: sb, port: fp }`，`to = { block: B, port: tp }`。

**排序**：`out` 按 `(fp, tb, tp, i)` 排序，`in` 按 `(sb, fp, tp, i)` 排序。宿主块 id 为 `from.block`（`out`）或 `to.block`（`in`），故两键分别与 §5 中 `lines` 的规范排序键 `(from.block, from.port, to.block, to.port, id)` 完全等价，保证确定性往返。

### 3.3 双向边配对与一致性校验

- **作用域**：配对在同一作用域内进行（根作用域、或同一 `subsystem` 定义内部）；不允许跨作用域配对。同一作用域内重复 `lineId`（多条 `out` 或多条 `in` 同 id）视为文件损坏并报错。
- 按 `id` 配对：两侧各自都能重建完整 `Line`，配对用于交叉校验，而非互补拼接。
- 校验规则：四元组与 `sig` / `ty` / `d` 须逐字段一致；冲突时以**先出现的 `out` 行为准**重建并产生告警；某 `id` 只有单侧时报错。
- **告警通道**：`ParseProjectResult` 扩展可选 `warnings?: string[]`（`apps/web/src/projectFile.ts:16-18`），由加载层展示或 `console.warn`，不静默丢弃。

### 3.4 边界元素、配置与全局参数（保持原字段名）

```json
"boundaries": {
  "inputs": [{"name": "u", "type": "real", "dimension": 1, "default": 0, "tunable": false, "dtype": "float64"}],
  "constants": {"g": 9.81},
  "outputs": [{"name": "y", "type": "real", "dimension": 1, "slot": 0, "dtype": "float64"}]
},
"config": {
  "solver": {"type": "ode45", "stop": 2, "absTol": 0.000001, "adaptiveRollback": false, "precisionMode": "strict"},
  "probes": [{"id": "p1", "signal": "theta", "name": "角度", "enabled": true, "group": "状态"}],
  "codegen": {"targets": ["ctrl"], "defaultInt": "int32", "defaultFloat": "float64"}
},
"parameters": {"ki": {"value": 0.4, "type": "float64", "tunable": false}}
```

- `boundaries`（`InputDecl` / `OutputDecl`）、`config`（`SolverConfig` / `Probe` / `CodegenConfig`）、`parameters`（`ParameterDecl`）、`subsystems[].parameters`（`LocalParameterDecl`）**全部保持契约原字段名与结构**。
- 所有布尔字段（`tunable` / `adaptiveRollback` / `enabled` / `external` / `collapsed` / `portLabelsVisible`）**在原文档中存在时**一律以原生 JSON 布尔 `true` / `false` 显式写出，禁止标记式；**不得为缺省字段补写 `false`**（例如 `ViewNode.portLabelsVisible` 缺省语义为「仅 Compute 类模块显示端口名」，与显式 `false`「全部隐藏」不等价，`model.ts:269`）。
- `codegen.targets` 为契约必填字段，空数组 `[]` 必须写出；整行 `codegen` 省略仅表示 `config.codegen` 缺省。
- **兼容别名与弃用常量**（`semantic.constants` ↔ `boundaries.constants`、`semantic.outputs` ↔ `boundaries.outputs`）：`outputs` 两处均为合法声明，按 §5 步骤 2 归一；旧常量表 `boundaries.constants` / `semantic.constants` 非空时编译给 `W_DEPRECATED_BOUNDARY_CONSTANTS` 警告并仍兼容合并，新文档应将常数统一写入 `semantic.parameters`（`kind:'constant'`）且 `boundaries.constants` 输出空对象 `{}`；两处非空且不等时**两处均原样输出**，无需额外作用域标记。

### 3.5 子模块定义

```json
"subsystems": {
  "def_ctrl": {
    "name": "离散 PI",
    "parameters": {"steps": {"type": "int32", "default": 2, "external": true}},
    "blocks": [ ... 与根作用域同构，含 out / in ... ]
  }
}
```

- `SubsystemDef` 的 `lines` 同根作用域一样拆入各块 `out` / `in`；其余字段（`name?` / `parameters?` / `blocks`）保持原名。
- `name` 显式空字符串 `""` 与缺省可区分；子模块内可再含 `Subsystem`，嵌套深度上限 `SUBSYSTEM_MAX_DEPTH = 16`（`constants.ts:181`）。

### 3.6 视图段（view，整块隔离）

保留 `View` 契约全部字段名与结构：

```json
"view": {
  "nodes": [{"id": "sin_th", "x": 40, "y": 200, "w": 160, "h": 80, "label": "sin(θ)", "style": "...", "icon": "...", "collapsed": false, "portLabelsVisible": false, "appearance": {"background": "#fff", "border": "#000", "text": "#111"}}],
  "edges": [{"id": "L0", "points": [[200, 100], [260, 100]]}],
  "annotations": [{"id": "a1", "text": "说明", "x": 10, "y": 10}],
  "subsystems": {"def_ctrl": { ... }}
}
```

- 覆盖 `ViewNode` / `ViewEdge` / `Annotation` / `View` 全字段；`view.nodes[].id` 与 `semantic.blocks[].id` 对应，`view.edges[].id` 与 `Line.id` 对应。
- 布尔 `collapsed` / `portLabelsVisible` 显式 `true` / `false`。
- `view` 整块位于文件末尾，LLM 可整体忽略；加载时直接恢复用户布局，不触发 `materializeLoadedViewNodes` 补默认网格。

### 3.7 契约与 Schema 关系

- `.odem` 不新增或改动 `ModelDocument` 契约类型；`parseOdem` 产出标准 `ModelDocument`，编译、schema 校验、下游 `response.json()` 全链路复用。
- 阶段 2 新增 `packages/contracts/schema/OdemDocument.schema.json`（draft-07），约束 `out` / `in` 短键结构、必填字段与布尔显式取值。**该文件可直接用于 XGrammar / OpenAI Structured Outputs 约束解码**——这是 B 方案相对搁置的 C 方案的核心工程优势。
- 严格模式：解析拒绝契约外未知键，不静默丢弃；**豁免开放字典映射**——`SemanticBlock.p`（`Record<string, unknown>`）、`semantic.parameters`、`subsystems[].parameters`、`boundaries.constants`、`semantic.constants`、`subsystems`、`view.subsystems` 的键名由用户/模型自由定义，只校验其值符合对应契约，不作为未知键拒绝。

---

## 4. 收益定位与实测数据

基于 `examples/` 全部 16 个样例的字节实测（口径：UTF-8 字节，token 计数以阶段 1 实测为准）：

| 形态 | 总字节 | 相对 A_onDisk | 相对 A_compact |
|---|---:|---:|---:|
| A_onDisk（现有 2 空格缩进 JSON） | 118,189 | 基准 | +91.62% |
| A_compact（仅去缩进） | 61,666 | −47.82% | 基准 |
| **B（双向内联 + 短键 + 紧凑）** | **63,389** | **−46.37%** | **+2.79%** |

**必须承认的事实**：B 相对磁盘 A 的 46.37% 节省几乎全部来自「去缩进」；结构重排相对 compact A 反而多花 2.79%（约 1.7 KB），因为双向内联新增约 9.8 KB 超过短键化节省。此外 `view` 占全文件约 35% 字节，按 §2.2 保持原字段名不压缩，构成收益天花板。因此 **B 不是省 token 方案**；若唯一目标是 token，将 `serializeProject`（`projectFile.ts:47`）改为 compact JSON 即可，无需新格式。

**B 的收益在规模与可编辑性，不在体积**：

1. **局部邻接完整性**：A 中理解或修改一个块需跨区扫描 O(m) 条边；B 中每个块的 `out`/`in` 就在块内，单次查询降为 O(deg)，跨区查找次数由约 O(m) 降为 0。
2. **切片可编辑性（规模大的决定性因素）**：当模型超过单次上下文窗口、需按块或按子模块切片交给 LLM 时，A 的切片不含连接信息，无法正确增删块与支路；B 的切片自带完整邻接，局部编辑在信息上自足。
3. **代价明确**：边记录由 O(m) 增至 O(2m)，半改矛盾风险由 §3.3 的配对交叉校验兜底；约束解码保证语法合法但不能消除语义层不一致。

以上为字节级实测与结构分析，实际 LLM 编辑准确率与 token 数仍以阶段 1 对照实验为准。

---

## 5. 往返等价定义（信息无损判据）

定义 `serializeOdem(doc: ModelDocument): string` 与 `parseOdem(text: string): ParseProjectResult`。

定义 `canonicalize(doc)` 为**依次**执行以下三条规范化后的文档：

1. **空容器 ≡ 缺省，且容器类必填字段按契约构造**：可选字段上 `undefined` 与 `[]` / `{}` 等价；解析时容器类必填字段缺省按契约构造——`semantic.blocks = []`、`semantic.lines = []`、`semantic.boundaries = { inputs: [], constants: {} }`、`semantic.config = { solver: ... }`、`SemanticBlock.p = {}`、`SubsystemDef.blocks = []`、`SubsystemDef.lines = []`、`CodegenConfig.targets = []`（若 `config.codegen` 存在）。标量类必填字段（如 `schemaVersion`、`id`、`name`、`SolverConfig.type`、`InputDecl.name/type`、`OutputDecl.name`、`ParameterDecl.value/type`、`LocalParameterDecl.type`、`Probe.signal/name`、`ViewNode.id/x/y`、`ViewEdge.id`）缺省时直接报错，不构造占位值。
   - **`lines` 顺序归一**：邻接内联按块分组，会改变原 `lines[]` 物理顺序；按契约 `schema:36,52`（规范化按块 ID → 端口名排序），`lines` 顺序不承载语义，故 `canonicalize` 将 `lines` 按 `(from.block, from.port, to.block, to.port, id)` 排序（子模块内同理）。
2. **兼容别名归一**：在步骤 1 之后，`semantic.constants` 归一到 `boundaries.constants`，`semantic.outputs` 归一到 `boundaries.outputs`；两处非空值不同时各自保留。
3. **`h` / `step` 归一**：二者相等或**仅 `step` 存在**时归一到 `h`；二者同时存在且不等时各自保留。

**硬不变式**：`canonicalize(parseOdem(serializeOdem(doc))) ≡ canonicalize(doc)`，对 `semantic` 与 `view` 全字段成立，含显式 `false` 的布尔字段。

**允许的冗余筛除清单**：上述三条归一化涉及的重复别名、空容器与缺省等价、`lines` 顺序。除此之外任何字段、取值、键值类型均不得丢弃或退化。

---

## 6. 实施步骤

### 实施分工（并行，文件集互不重叠）

已决定直接实施，不以前置对照实验作为放行门槛；对照实验作为实施后的效果验证项保留。

| 分工 | 文件集 | 职责 |
|---|---|---|
| A 核心模块 | `apps/web/src/projectFormat.ts`、`apps/web/src/projectFormat.test.ts` | 序列化/解析/规范化等价/双向边配对/单测 |
| B 契约 Schema | `packages/contracts/schema/OdemDocument.schema.json` | draft-07 schema，冻结 `format` 常量与短键结构 |
| C 文件层与 UI | `apps/web/src/projectFile.ts`、`apps/web/src/projectFiles.ts`、`apps/web/src/app.ts` 及相应现有测试 | 后缀、`format` 分派、MIME、accept、warnings 提示 |

**冻结接口**（A 导出、C 导入，保证可并行）：

```ts
export const ODEM_FORMAT = 'odem-1';
export const ODEM_FILE_EXTENSION = '.odem';
export type OdemParseResult =
  | { readonly ok: true; readonly document: ModelDocument; readonly warnings?: string[] }
  | { readonly ok: false; readonly error: string };
export function serializeOdem(doc: ModelDocument): string;
export function parseOdem(text: string): OdemParseResult;
```

`projectFormat.ts` 不依赖 `projectFile.ts`（避免循环）；`projectFile.ts` 可导入 `ODEM_FILE_EXTENSION` 与 `ODEM_FORMAT`。

### 阶段 1：核心模块与单测（A）

- 纯函数模块 `projectFormat.ts`：`serializeOdem` / `parseOdem`，含 §3.3 双向边按作用域 + `id` 配对交叉校验、告警写入 `warnings`、§3.7 严格模式与开放字典豁免、§5 `canonicalize` 三条归一。
- 单测覆盖：16 个样例的往返规范化等价、显式 `false`、空容器、别名冲突、`h`/`step` 冲突与单侧、`lines` 顺序归一、非 `'0.2'` `schemaVersion`、双向边半改/单侧缺失/重复 id 报错、`format` 标签判别（`"odem-1"` / 缺失 / 未知版本）、子模块递归、`params` 任意 JSON 值。

### 阶段 2：契约 Schema（B）

- 新增 `packages/contracts/schema/OdemDocument.schema.json`（draft-07）：`format` 常量 `"odem-1"`、`out`/`in` 短键结构、必填字段与布尔显式取值；沿用 `ModelDocument.schema.json` 的 definitions 并对块层做 `out`/`in` 扩展、`lines` 移除。
- 验证可被约束解码引擎加载，且 16 个样例的转换结果全部通过校验。

### 阶段 3：接入文件层与 UI（C）

- `apps/web/src/projectFile.ts`：`PROJECT_FILE_EXTENSION`（:11）支持 `.odem`；`suggestProjectFilename`（:173-181）/ `normalizeProjectFilename`（:188-194）支持按格式返回与剥离后缀（`.json` / `.odem`）。**关键前置**：`app.ts:1505-1507`、`:1550`、`:1613-1615` 与 `projectFiles.ts:81` 均调用 `normalizeProjectFilename`，若仅剥离 `.json`，`foo.odem` 会被改写为 `foo.odem.json`。
- `apps/web/src/projectFiles.ts`：`FILE_TYPES`（:42-44，MIME 在 :43）增补 `.odem`，不得挂在 `application/json` 下（可用 `text/plain` 或自定义）；`open()`（:67-70）与 `saveAs()`（:81）的 `types: FILE_TYPES` 随之生效。
- `apps/web/src/app.ts`：
  - 导入（:132-138）新增 `serializeOdem` / `parseOdem`。
  - 下载 `downloadProject`（:1440，序列化 :1444，MIME :1462）、`saveProjectToHandle`（:1494-1509）、`saveProjectAsFile`（:1514-1532）、`saveProject`（:1535-1546）、降级 `saveProjectAs`（:1549-1555）按当前文件名后缀选择序列化器与 MIME。
  - 加载 `loadProjectFile`（:1646，解析 :1654）与 `openProjectFile`（:1666，解析 :1677）按顶层 `format` 标签判别：`"odem-1"` → `parseOdem`，无 `format` → `parseProject`（兼容旧 `.json`），未知标签 → 明确报错；`applyLoadedProject`（:1598）不解析，无需改动；`materializeLoadedViewNodes`（:1571-1595）已按 `existing` 集合仅补缺失节点，无需改动。
  - 降级文件输入 `accept`（:3361）扩为含 `.odem`；另存为注释（:3462）与文案（:3510）同步；`getProjectFilename`（:230, :2138, :3298, :4051）联动；`warnings` 接入提示展示。
- 测试同步：`projectFile.test.ts:186-245`、`projectFiles.test.ts:67,86`、`app.test.ts:1727`。
- 保存新工程默认格式按产品决策定为 `.odem`；旧 `.json` 仍可加载。

### 阶段 4：提示词与约束解码接入

- 产出面向 LLM 的精简格式说明（短键表、双向边约定、布尔显式约定、`view` 整段忽略约定）。
- 将 `OdemDocument.schema.json` 接入实际调用 LLM 的链路，启用约束解码以保证结构合法率。

---

## 7. 风险与权衡

| 项 | 说明 | 取舍 |
|---|---|---|
| 双向内联 token 翻倍 | 边信息 O(m)→O(2m) | 用户明确取舍：双向更好理解与修改 |
| 双向一致性 | 同一连接写两遍，半改可能矛盾 | 按作用域 + `id` 配对交叉校验 + `out` 优先 + 告警（3.3） |
| `lines` 顺序重排 | 内联分组改变物理顺序 | 契约声明 `lines` 规范化排序，纳入 `canonicalize`（5） |
| 短键认知成本 | `t`/`p`/`fp`/`tb`/`tp` 需查表 | 短键表固定且集中，一次说明即可；消除边段重复嵌套字段名（净体积收益见第 4 节） |
| `view` 保留原字段名 | 几何段 token 未压缩 | 强化「整段可忽略」的隔离信号，避免键名冲突 |
| 信息无损 vs token | 保留全部字段，仅靠重排 + 短键 + 紧凑序列化压缩 | 信息无损是硬约束，token 优化为次 |
| 新格式无人类可读性 | 不满足人肉排查 / diff | 已明确零优先级 |
| 旧 `.json` 未迁移 | 现有 examples 仍为 `.json` | 早期可接受；`parseProject` 保留 |

---

## 8. 附：与搁置稿（C 方案）的关系

搁置稿 `docs/12-项目保存格式LLM友好化规划-v6-自定义DSL搁置.md` 完整保留自定义 DSL 规范与五轮审查结论，仅作为阶段 1 对照实验的 C 候选与历史记录，不作为实施正本。本文件为当前唯一正本。
