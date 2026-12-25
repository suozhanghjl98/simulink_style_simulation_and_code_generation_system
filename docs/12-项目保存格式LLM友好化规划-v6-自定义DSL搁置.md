# 项目保存格式 LLM 友好化规划（`.odem` 格式）

> 编号：docs/12
> 状态：规划稿（v6，已吸收五轮独立子 agent 严谨性审查）
> 关联：`apps/web/src/projectFile.ts`（当前序列化）、`packages/contracts/schema/ModelDocument.schema.json`（契约）、`packages/contracts/src/constants.ts`（schemaVersion = '0.2'）

---

## 1. 背景与目标

### 1.1 现状

项目工程文件当前以 `ModelDocument` 为契约、JSON（2 空格缩进）为唯一存储格式，序列化入口为 `apps/web/src/projectFile.ts` 的 `serializeProject` / `parseProject`。核心结构：

- `semantic.blocks[]`：节点（`SemanticBlock`：`id` / `type` / `params` / 可选 `ports`）
- `semantic.lines[]`：边（`Line`：`id` / `from` / `to` / 可选 `type` / `dimension` / `signal`），`from` / `to` 为 `{ block, port }` 嵌套对象
- `semantic.boundaries`：输入 / 常量 / 输出
- `semantic.config`：求解器 / 探针 / 代码生成
- `semantic.parameters`：全局参数表；`semantic.constants` / `semantic.outputs`：兼容别名
- `semantic.subsystems`：子模块定义表（`defId → { name, parameters, blocks, lines }`）
- `view`：纯显示数据（节点几何 / 边折点 / 注释 / 子模块视图），与 `semantic` 用同一套 id 冗余存储

### 1.2 问题

1. **节点与边物理分离**：节点不含邻接信息，边通过 `from.block` / `to.block` 字符串 id 独立引用两端。读一个节点时不知道它连向谁，读一条边时不知道两端是什么，LLM 理解结构需频繁跨区查找，注意力损耗。
2. **JSON token 冗余极高**：业界量化（GCF 白皮书）显示 JSON 中约 52.4% 的 token 是重复字段名、28.6% 是结构字符，真正承载数据的仅约 19%。本项目 `lines[]` 每条边重复出现 `"from"` / `"block"` / `"port"` / `"to"` 四个字段名。
3. **`view` 与 `semantic` 双份冗余**：几何字段对 LLM 管理模型零语义贡献，却占用大量 token。

### 1.3 目标

引入新的保存/加载格式 `.odem`（ODE Model），**以 LLM 的 token 效率与准确率为唯一优化目标**，人类可读性不作要求（人类阅读完全依赖 UI）。

### 1.4 硬约束与前提（已与用户确认）

- **人类可读性：零优先级**。
- **向后兼容：零优先级**。项目早期，可放开重构，不迁就旧 `.json` 的冗余与顺序。
- **信息无损：最高优先级硬约束**。现有 JSON 能保存的**所有**信息，`.odem` 必须全量承载；只能「重排 + 筛除冗余」，**不得删除任何有语义差异的字段**。无损的精确定义见第 4 节（规范化等价）。
- **双向连接均内联**：出边与入边都挂到节点上下文下，便于 LLM 理解与修改（用户明确取舍，接受 token 代价）。
- **布尔值一律显式布尔字面量 `true` / `false` 记录，禁止标记式布尔**（用户指令「全部改成显式字符串记录」，指文本层面的显式取值，解析后还原为 boolean 类型）：杜绝「出现即 true、缺省即 false」的歧义。
- **`view` 信息仍写入文件，但整块隔离**（独立段 + 段头固定标记），使 LLM 能判定该段与结构无关、不影响注意力。

---

## 2. 设计依据

1. **图序列化最优长度 O(n+m)**（G2PT，ICML 2025）：边列表优于邻接矩阵 O(n²)。本项目双向内联后边信息为 O(2m)，仍远优于 O(n²)。
2. **字段名只声明一次、数据位置化**（TOON / GCF 实测）：可省 30–60% token 且准确率不降反升。本项目 `params` 异构，故不采用 TOON 表格化，而采用「位置化 + 紧凑分隔符」。
3. **局部信息完整性 > 全局结构**：注意力损耗主因是「读块不知道邻接」。故出边 + 入边均内联到节点，LLM 一次读到「是什么 + 连向谁 + 被谁连入」。
4. **干净分隔符是结构感知的关键**（GCF 白皮书）：LLM 靠分隔符建立结构边界；段头固定标记让模型把 `view` 整段当作「与计算无关的附件」。
5. **双向信息按 lineId 配对交叉校验**：两侧各自携带完整四元组，按 `id` 配对并逐字段校验，防 LLM 半改造成脏数据。

---

## 3. 格式规范（`.odem` v1）

### 3.1 总体结构

```
# .odem — ODE Model (LLM-native)
# 结构：header → #semantic（编译器与 LLM 管理输入）→ #view（纯显示元数据，可整体忽略）
schema: 1
schemaVersion: "0.2"
id: "<模型 id>"
name: "<模型名>"

#semantic
...（块、边、边界、配置、参数、子模块，见 3.3–3.7）

#view — 纯显示元数据：不参与编译与语义，LLM 管理时可整段忽略
...（几何、折点、注释、子模块视图，见 3.8）
```

- 文件编码固定为 UTF-8（无 BOM 要求），因此中文 / Unicode 值可直接出现。
- 头部字段值除 `schema` 外一律用双引号包裹，遵循 3.9 转义规则。

### 3.2 段头与注释约定

- 段头固定标记为 `#semantic` 与 `#view`：行首匹配后必须紧接**行尾或空白字符（空格 / TAB）**，可跟 ` — 说明` 尾注；`#viewXYZ` 之类不得识别为段头。二者是硬边界，与块行 / 边行 / 配置行语法可明确区分。
- `#` 注释行**仅允许**出现在文件头（第一个段头之前）及段头行本身；段内不得出现 `#` 注释行，以免与颜色值等冲突。不逐行加注。

### 3.3 块声明与双向内联邻接

核心结构：**每个 `block` 行后紧跟该节点的出边（`->`）与入边（`<-`）子行**，实现「是什么 + 连向谁 + 被谁连入」的局部完整。

```
block <id> = <Type>(<k=v, ...>) [ports=<block>.<port>,...]
  -> <fromPort>@<dst>.<toPort> id="<lineId>" [signal="<name>"] [type=<vt>] [dim=<n>]
  <- <fromPort>@<src>.<toPort> id="<lineId>" [signal="<name>"] [type=<vt>] [dim=<n>]
```

其中 `<id>` / `<fromPort>` / `<dst>` / `<toPort>` / `<src>` 均为 3.9 定义的**位置化 token**（裸形式或引号形式）。

**边行的端点编码（两侧各自完整，四元组重建公式）**：

- 一条 `Line` 由 4 个端点分量唯一确定：`from.block`、`from.port`、`to.block`、`to.port`。出边行、入边行**各自都给出完整四元组**：
  - 出边行 `-> <t1>@<t2>.<t3>`（挂在块 `B` 下）：`from = { block: B, port: t1 }`，`to = { block: t2, port: t3 }`。
  - 入边行 `<- <t1>@<t2>.<t3>`（挂在块 `B` 下）：`from = { block: t2, port: t1 }`，`to = { block: B, port: t3 }`。
- `id="<lineId>"` **必填**（`Line.id` 为契约必填字段），不可省略；边行的 `id` 与 `[signal="<name>"]` 一律双引号包裹。
- 同一逻辑边在文件里出现两次：一次作为源节点的出边（`->`），一次作为目标节点的入边（`<-`）。
- 块类型 `<Type>` 覆盖 `BLOCK_TYPES` 全部 15 类（`constants.ts:153-169`）：Integrator / ZOH / UnitDelay / Compute / Constant / Goto / From / Observer / SignalWrite / SignalRead / Subsystem / Inport / Outport / TypeSpec / Convert。
- `params` 以 `k=v` 紧凑序列、`, ` 分隔；键名规则见 3.9，`v` 按 3.9 的 `<val>` 递归编码。`Subsystem` 实例的 `params.definition`（字符串）与 `params.parameterValues`（嵌套对象，如 `{steps:2}` / `{gain:0.4,steps:2}`）按同一 `<val>` 编码表达。
- `ports`（`SemanticBlock.ports`，`PortRef[]`）以 `ports=<block>.<port>,...` 位置化表达，缺省不写；每个分量遵循 3.9 位置化 token 规则，故 `.` 分隔无歧义。

### 3.4 双向边的配对与一致性校验

- **作用域**：配对与校验在**同一作用域**内进行（根作用域、或同一个 `subsystem <defId>` 定义内部）；不允许跨作用域配对。同一作用域内若出现重复 `lineId`（多条 `->` 或多条 `<-` 共用同一 id），视为文件损坏并报错。
- 解析时按 **`id`（lineId）配对**：出边行与入边行**各自**都能重建一条完整的 `Line`；配对用于交叉校验，而非「互补拼接」。
- 校验规则：同一 `id` 的两侧，四元组（`from.block` / `from.port` / `to.block` / `to.port`）及 `signal` / `type` / `dimension` 必须逐字段一致。
  - 冲突时以**先出现的 `->` 出边行为准**重建，并产生告警（不阻断加载）。
  - 若某 `id` 只有单侧（缺失 `->` 或 `<-`），视为文件损坏并报错（双向内联要求成对写出）。
- **告警通道**：`ParseProjectResult` 扩展可选 `warnings?: string[]`（失败分支不变）；`parseOdem` 将一致性告警写入该数组，由加载层展示或 `console.warn`，不静默丢弃。
- 序列化时始终成对写出 `->` / `<-`，保证双向可读且一致。

### 3.5 边界元素（boundaries）

```
input <name> <vt> [dim=<n>] [default=<num>] [tunable=<true|false>] [dtype=<dt>]
const <name> = <num>
output <name> [type=<vt>] [dim=<n>] [slot=<n>] [dtype=<dt>]
```

- `input` 对应 `InputDecl`（`name` / `type` / `dimension` / `default` / `tunable` / `dtype`）。
- `const` 对应 `boundaries.constants`（`name → number`）；`name` 为 3.9 定义的位置化 token。
- `output` 对应 `OutputDecl`（`name` / `type` / `dimension` / `slot` / `dtype`）。
- `tunable` 为显式布尔字面量 `true` / `false`（禁止标记式）。
- **兼容别名规则**（`boundaries.outputs` ↔ `semantic.outputs`、`boundaries.constants` ↔ `semantic.constants`）：先按 4.1 步骤 1 做空容器归一，再按下述规则处理：
  - 两处**相等**（含一侧为空、按步骤 1 归一后等价）时只输出一次（`constants` 规范来源为 `boundaries.constants`，见 `schema:65`；`outputs` 规范来源为 `boundaries.outputs`）；解析时回填到规范来源。
  - 两处**均非空且不等**时不得合并：分别输出，非规范来源的行加作用域标记，例如 `output@semantic <name> [type=<vt>] [dim=<n>] [slot=<n>] [dtype=<dt>]` / `const@semantic <name> = <num>`；带 `@semantic` 的行与常规行**语法完全同构**（支持全部可选字段），解析时原样回填，保证该边界情况也不丢信息。

### 3.6 配置（config）

```
solver <type> [h=<num>] [step=<num>] [stop=<num>] [tolerance=<num>] [absTol=<num>] [relTol=<num>] [minStep=<num>] [maxStep=<num>] [order=<n>] [adaptiveRollback=<true|false>] [precisionMode=<strict|fast>]
probe <signal> <name> [id="<...>"] [enabled=<true|false>] [group="<...>"]
codegen targets=<blockId,...> [defaultInt=<it>] [defaultFloat=<ft>]
```

- `solver` 覆盖 `SolverConfig` 全部字段；`<type>` 为 3.10 定义的 `<solverType>`。
- `h` 与 `step` 为别名：二者相等或仅有一个时只输出 `h`（规范来源）；二者**同时存在且不等**时两个字段都输出并原样回填（不静默丢弃 `step`）。
- `probe` 对应 `Probe`（`id` / `signal` / `name` / `enabled` / `group`）；`<signal>` 与 `<name>` 为 3.9 定义的位置化 token（可为引号形式，支持中文 / 空格）。
- `codegen` 对应 `CodegenConfig`（`targets` / `defaultInt` / `defaultFloat`）；`targets` 为契约必填字段，空数组时**必须写出** `codegen targets=[]`（不得省略，否则解析产出 schema 非法文档）；非空时元素为位置化 token、`,` 分隔。整行 `codegen` 省略仅表示 `config.codegen` 缺省（可选字段），不等于 `targets: []`。
- `adaptiveRollback`、`enabled` 为显式布尔字面量 `true` / `false`（禁止标记式）。

### 3.7 全局参数与子模块

**全局参数表**（`semantic.parameters`）：

```
param <name> <dt> <num> [tunable=<true|false>]
```

**子模块定义**（`semantic.subsystems`），`defId` 用独立块包裹，内部与根作用域同构：

```
subsystem <defId> "<name>"
  lparam <lname> <dt> [default=<num>] [external=<true|false>]
  block <id> = <Type>(<k=v, ...>)
    -> ...
    <- ...
  ...
end
```

- `subsystem` 头行后可选局部参数声明 `lparam`（对应 `LocalParameterDecl`：`type` / `default` / `external`）。
- `<name>` / `<defId>` / `<lname>` 均为 3.9 定义的位置化 token（可为引号形式）。
- `external` 为显式布尔字面量 `true` / `false`（禁止标记式）。
- `subsystem` 的显示名称 `name` 可选：缺省时不写 `"<name>"` 部分（仅 `subsystem <defId>`）；显式空字符串写 `subsystem <defId> ""`，解析器不得将其视为缺省。
- 子模块内部块 / 边沿用 3.3 的双向内联语法。
- 子模块内可再含 `Subsystem`（嵌套），递归处理；`end` 闭合标记保证块状结构边界清晰。
- 嵌套深度上限遵循 `SUBSYSTEM_MAX_DEPTH = 16`（`constants.ts:181`）。

### 3.8 视图段（view，整块隔离）

```
#view — 纯显示元数据：不参与编译与语义，LLM 管理时可整段忽略
node <id> @ <x>,<y> [w=<num>] [h=<num>] [label="<label>"] [style="<style>"] [icon="<icon>"] [collapsed=<true|false>] [portLabelsVisible=<true|false>] [bg="<#rrggbb>"] [border="<#rrggbb>"] [text="<#rrggbb>"]
edge <id> [points=[[<x>,<y>],...]]
annotation [id="<...>"] [text="<text>"] [x=<num>] [y=<num>]
subsystem <defId>
  node ...
  edge ...
  annotation ...
  subsystem ...
end
```

- `node` 覆盖 `ViewNode` 全部字段：`id` / `x` / `y` / `w` / `h` / `label` / `style` / `icon` / `collapsed` / `portLabelsVisible` / `appearance`（`background` / `border` / `text`）；`<id>` 为位置化 token。
- `appearance` 三个颜色字段在 node 行上以 `bg` / `border` / `text` 平铺（对应 `appearance.background` / `.border` / `.text`），值按字符串加引号。
- `w` / `h` 独立可选：二者都缺省时不写；都出现时可写。
- `collapsed` / `portLabelsVisible` 为显式布尔字面量 `true` / `false`（禁止标记式）。
- `edge` 覆盖 `ViewEdge`：`id` / `points`（折点数组）。
- `annotation` 覆盖 `Annotation`：`id` / `text` / `x` / `y`，四项均独立可选；裸 `annotation` 行表示 `annotations` 数组中的一个空对象 `{}`，即 `annotations: [{}]`——它与 `annotations: []` 或缺失不同（后者按 4.1 等价，前者是长度 1 的非空数组），故可区分「存在一条全缺省注释」与「没有注释」。
- `view.subsystems`（子模块内部视图）以 `subsystem <defId> ... end` 递归表达，与语义段子模块同 id 对应；内部同样可含 `node` / `edge` / `annotation` / 嵌套 `subsystem`。
- **存在即输出**：一旦 JSON 中有值（含显式 `false`、非空容器、非缺省值）就必须写出；仅「空容器≡缺省」依第 4 节规范化等价处理。

### 3.9 词法、转义与字符集约束

**位置化 token（双形式）**：位置化标识符（`<id>` / `<Type>` / `<fromPort>` / `<dst>` / `<toPort>` / `<src>` / `<signal>` / `input|output|const <name>` / `param|lparam <name>` / `subsystem <defId>` / `node|edge <id>` / `probe <signal> <name>` / `ports` 与 `targets` 元素）均有且仅有两种形式；**例外**：边行的 `id="<lineId>"` 与 `[signal="<name>"]` 一律引号形式，不适用裸形式。

- **裸形式**：字符集 `[A-Za-z0-9_\-/]+`（不含 `.`、`@`、空白及 `=`,`,`,`]`,`[`,`(`,`)`,`#`,`{`,`}`,`"`），且**不得匹配 `<val>` 的任何非引号形态**（JSON number 正则、`true`、`false`、`null`）。实测 16 个样例共 401 个不同裸 token、1663 次出现，全部满足裸形式，规范输出优先采用裸形式以省 token。
- **引号形式**：`"..."`，遵循下方统一转义表，可承载任意字符串（含中文、空格、`.`、`@`、`=`、`,`、`]`、`#` 等）。凡不满足裸形式条件或易与 `<val>` 混淆的标识符，**必须**用引号形式。中文 / 空格在现有样例中仅出现在引号字段（如 `doc.name`、`SubsystemDef.name`、`view.label`），阶段 1 须补构造引号形式位置化 token 的用例。
- 在 `<fromPort>@<dst>.<toPort>`、`<src>.<fromPort>`、`<block>.<port>` 等复合端点中，`.` 与 `@` 始终位于引号外作分隔符；引号形式的 token 内部即使含 `.` 或 `@` 也不会破坏分隔（引号界定边界）。

**统一值语法 `<val>`**（与 JSON 数据模型同构，`params` 任意值类型均可无损表达）：

| 词法形态 | 还原类型 | 示例 |
|---|---|---|
| `true` / `false` | boolean | `enabled=true` |
| `null` | null | `x=null` |
| `-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?` | number | `x0=-0.2`、`h=1e-4` |
| `"..."` | string | `body="def f(u):\n    return sin(u)"` |
| `[<val>,...]` | array（可嵌套） | `[1,2]`、`[[10,20],[30,40]]`、`[]` |
| `{<key>:<val>,...}` | object（可嵌套） | `{gain:0.4,steps:2}`、`{}` |

- **字符串一律双引号包裹**（含 `body` / `label` / `name` / `signal` / `id` / `style` / `icon` / `text` / 颜色值 / `params` 的字符串值）。
- **键名规则**（适用于 `params` 顶层 `k=v` 与 `<val>` 对象的 `<key>:<val>`）：裸键遵循 `[A-Za-z0-9_\-/]+`，否则必须双引号包裹并遵循统一转义表（如 `"a,b"=1`、`"中文键":true`）。序列化遇非裸键强制加引号。
- **切分与递归作用域**：`k=v` 按**首个引号外 `=`** 切分，`{k:v}` 按**首个引号外 `:`** 切分；`,` 切分必须**引号感知 + 括号深度感知**——仅切分引号外且括号深度为当前层的逗号；`{...}` / `[...]` 内部的逗号不参与 `params` 顶层分隔，嵌套同理。
- **统一转义表**（引号内）：`\"` → `"`，`\\` → `\`，`\n` → LF，`\r` → CR，`\t` → TAB，`\b` → BS，`\f` → FF，`\uXXXX` → 对应码点；U+0000–U+001F 控制字符必须转义，物理换行禁止出现在任何行内。单遍反转义可区分字面 `\n` 与真实换行（前者写作 `\\n`）。
- **方括号属性**（`[type=<vt>]` / `[dim=<n>]` / `[tunable=<true|false>]` / `[signal="<name>"]` / `[group="<...>"]` 等）：**字符串值一律双引号包裹**并遵循统一转义表，故 `]` 等字符不会造成解析歧义；数值 / 布尔 / 枚举值按 `<val>` 字面量**裸写**（如 `[dim=2]`、`[tunable=false]`、`[type=vector]`），不得加引号。
- **未知结构键报错**：仅针对契约结构字段（头部、方括号属性名、行关键字选项），遇到契约外字段报错，不静默丢弃；`params` 与 `<val>` 对象内的键名按上述键名规则任意承载，头部 `schema` 为 `.odem` 格式自身字段。

### 3.10 类型枚举约定（供 LLM 与实现共同引用）

- `<vt>`（`Line.type` / `InputDecl.type` / `OutputDecl.type`）取值：`real` | `vector` | `boolean`（`model.ts:151,166,176`）；注：`schema:174-176` 对 `Line.type` 为开放字符串，解析器按原样回填，不因非枚举值报错。
- `<dt>`（`DtypeChoice`：`ParameterDecl.type` / `LocalParameterDecl.type` / `InputDecl.dtype` / `OutputDecl.dtype`）取值：`bool` | `int8` | `int16` | `int32` | `uint8` | `uint16` | `uint32` | `float32` | `float64` | `defaultFloat` | `defaultInt`（`constants.ts:266`）。
- `<it>`（`defaultInt`）取值：`int8` | `int16` | `int32` | `uint8` | `uint16` | `uint32`。
- `<ft>`（`defaultFloat`）取值：`float32` | `float64`。
- `<solverType>`（`SolverConfig.type`）：契约（`schema:378-381`）为**开放字符串**（无 enum、无 minLength）；已知标准值 `fixed-step-euler` | `odeN` | `ode45` | `ode23` | `ode113` | `ode15s` | `ode23s` | `ode23t` | `ode23tb`（`model.ts:201`）。解析器按位置化 token 原样回填任意字符串（含空字符串 `""` 的引号形式），不因非标准值报错或丢弃。
- `precisionMode` 取值：`strict` | `fast`（`schema:427-433`）。

### 3.11 header 与 schemaVersion 映射

- `schema: 1` 是 `.odem` 格式自身版本号，裸数字写法。
- `schemaVersion: "<原值>"` 显式记录契约版本（当前 `'0.2'`，`schema:14-18` 仅要求非空字符串），`parseOdem` 原样回填，不恒写死，保证非 `'0.2'` 文档同样无损。

---

## 4. 与 `ModelDocument` 的关系及往返等价定义

`.odem` 是 `ModelDocument` 的**另一条序列化路径**，不新增或改动契约类型：

- `serializeOdem(doc: ModelDocument): string` —— 产出 `.odem` 文本。
- `parseOdem(text: string): ParseProjectResult` —— 解析回 `ModelDocument`（复用 `ParseProjectResult` 结构并扩展可选 `warnings?: string[]`，失败返回可读中文错误）。
- 编译、schema 校验、下游 `response.json()` 全链路复用现有 `ModelDocument`，**不改动**。

### 4.1 规范化等价（信息无损的精确定义）

定义 `canonicalize(doc)` 为**依次**执行以下四条规范化后的文档（**步骤 1 必须先于步骤 2**，否则空别名会被误判为与非空别名冲突）：

1. **空容器 ≡ 缺省，且必填字段按契约构造**：
   - 可选字段上 `undefined` 与 `[]` / `{}` 等价（如 `view` 缺失 ≡ `view:{}`、`view.edges:[]`，`appearance` 缺失 ≡ `appearance:{}`，`semantic.outputs:[]` ≡ 缺失；`codegen` 整行省略 ≡ `config.codegen` 缺省，但 `codegen` 存在时其必填 `targets=[]` 必须显式输出并构造为 `targets: []`）。
   - 解析时对必填字段的缺省空值按契约构造：`semantic.blocks = []`、`semantic.lines = []`、`semantic.boundaries.inputs = []`、`semantic.boundaries.constants = {}`、`semantic.config.solver.type` 必须存在；`SemanticBlock.params = {}`，`SubsystemDef.blocks = []`、`SubsystemDef.lines = []`。必填字段的空值不得省略。
   - **`lines` 顺序归一**：双向内联按 `from.block` 分组写出，会改变原 `lines[]` 的物理顺序；按契约 `schema:36,52`（规范化按块 ID → 端口名排序），`lines` 顺序不承载语义，故 `canonicalize` 将 `lines` 按 `(from.block, from.port, to.block, to.port, id)` 排序（子模块内同理）。`serializeOdem` 也按同一顺序写出 `->` 行，确保双向可读与确定性。
2. **兼容别名归一**：在步骤 1 之后，`semantic.constants` 归一到 `boundaries.constants`，`semantic.outputs` 归一到 `boundaries.outputs`；若两处非空值不同，则不归一、各自保留（3.5 的 `@semantic` 作用域标记）。
3. **`h` / `step` 归一**：二者相等时归一到 `h`；不等时各自保留。

**硬不变式**：`canonicalize(parseOdem(serializeOdem(doc))) ≡ canonicalize(doc)`，对 `semantic` 与 `view` 全字段成立，含显式 `false` 的布尔字段。

**允许的冗余筛除清单**（即「重排 + 筛除冗余」的边界）：上述归一化涉及的重复别名、空容器与缺省等价、`lines` 顺序。除此之外的任何字段、取值、键值类型均不得丢弃或退化。

---

## 5. 实施步骤

### 阶段 1：格式规范定稿

- 冻结 `.odem` v1 语法（本文件第 3 节为正本）。
- 用 `examples/` 下 16 个样例逐一转换校验，并**补充构造用例**覆盖现有样例未覆盖的字段：`Line.type/dimension`、`SemanticBlock.ports`、`InputDecl` 全字段、`OutputDecl` 全字段、`Semantic.constants`、`config.probes`、`solver.tolerance/adaptiveRollback/precisionMode/step`、`ViewNode.appearance/collapsed`、`ViewEdge.points`、显式 `false` 布尔、`params` 的 boolean/null/数组/深层对象、非裸键名、引号形式位置化 token（中文 / 空格 / `.` / `@`）、空容器与别名冲突、`codegen targets=[]`、双向边冲突与单侧缺失。

### 阶段 2：新增 `projectFormat.ts`

- 纯函数模块，与 `projectFile.ts` 并列。
- `serializeOdem`：`ModelDocument → .odem`。
- `parseOdem`：`.odem → ModelDocument`，含双向边按作用域 + `id` 配对与逐字段交叉校验、统一 `<val>` 与位置化 token 递归解析、告警写入 `warnings`。
- 单测覆盖：往返规范化等价（semantic + view 全字段，含显式 false、空容器、别名冲突、h/step 冲突、lines 顺序归一）、双向边配对与一致性、转义 / 嵌套值 / Unicode / 换行 `body` / 引号形式 token / 非裸键名、子模块递归、非法输入报错。

### 阶段 3：接入文件层与 UI

- `apps/web/src/projectFile.ts`：`PROJECT_FILE_EXTENSION`（:11）参数化或新增 `.odem` 常量；`suggestProjectFilename`（:173-181）/ `normalizeProjectFilename`（:188-194）支持按格式返回与剥离后缀（`.json` / `.odem`）。**这是关键前置**：`app.ts:1505-1507`、`:1550`、`:1613-1615` 与 `projectFiles.ts:81` 均调用 `normalizeProjectFilename`，若仅剥离 `.json`，`foo.odem` 会被改写为 `foo.odem.json`，导致按后缀选序列化器失效。
- `apps/web/src/projectFiles.ts`：`FILE_TYPES`（:42-44，MIME 映射在 :43）增补 `.odem`，不得将 `.odem` 挂在 `application/json` 下（可用 `text/plain` 或自定义）；`open()`（:67-70）与 `saveAs()`（:81）的 `types: FILE_TYPES` 随之自动包含 `.odem`。
- `apps/web/src/app.ts`：
  - 导入（:134-137）新增 `serializeOdem` / `parseOdem`。
  - `downloadProject`（:1440，序列化 :1445，MIME :1462）按当前文件名后缀选择序列化器与 MIME；`saveProjectToHandle`（:1494-1509）、`saveProjectAsFile`（:1514-1532）、`saveProject`（:1535-1546）、降级 `saveProjectAs`（:1549-1555）同步按格式切换。
  - 加载 `loadProjectFile`（:1654）与 `openProjectFile`（:1677）统一先 `parseOdem`，失败回退 `parseProject`（按内容识别，兼容旧 `.json`）；`applyLoadedProject`（:1598）接收 `ModelDocument` 本身，不解析，无需改动。`materializeLoadedViewNodes`（:1571-1595）已按 `existing` 集合仅补缺失节点，**无需改动**。
  - 降级文件输入 `accept`（:3361）由 `.json,application/json` 扩为含 `.odem`；另存为对话框注释（:3462）与提示文案（:3510「文件名（可省略 .json 后缀）」）同步更新；`getProjectFilename`（:230, :2138, :3298, :4051）及其 UI 展示 / 默认名随格式后缀联动。
- 测试同步更新：`projectFile.test.ts:186-245`、`projectFiles.test.ts:67,86`、`app.test.ts:1727` 中 `.json` / `application/json` 相关断言。
- 保存新工程默认格式按产品决策定为 `.odem`；旧 `.json` 仍可加载。

### 阶段 4：文档与提示词

- 本文件即格式正本；另产出面向 LLM 的精简提示词片段（说明 `.odem` 语法、双向边约定、布尔显式字面量约定、「`#view` 段可忽略」约定）。

---

## 6. 风险与权衡

| 项 | 说明 | 取舍 |
|---|---|---|
| token 翻倍 | 双向内联使边信息 O(m)→O(2m) | 用户明确取舍：双向更好理解与修改 |
| 双向一致性 | 同一连接写两遍，半改可能矛盾 | 按作用域 + `id` 配对逐字段交叉校验 + 出边优先 + 告警（3.4） |
| `lines` 顺序重排 | 内联分组改变物理顺序 | 契约声明 `lines` 规范化排序，纳入 `canonicalize`（4.1） |
| 信息无损 vs token | 保留全部字段，冗余仅靠「位置化 + 字符串强制引号 + 规范化等价」压缩 | 信息无损是硬约束，token 优化为次 |
| 布尔显式字面量 | 较标记式略多 token | 用户明确指令：杜绝歧义，换取无损 |
| 字符串强制引号 | 较裸标识符略多 token | 换取 `true`/`false`/`null`/数组/对象等任意 `params` 值无损 |
| 位置化 token 双形式 | 裸形式省 token，引号形式覆盖任意字符串 | 不升格契约字符集约束，保证中文 / 空格等合法名称可承载 |
| 空容器 ≡ 缺省 | 不区分可选字段的 `undefined` 与 `[]`/`{}` | 明确写入规范化等价清单（4.1）；必填字段空值不省略 |
| 新格式无人类可读性 | 不满足人肉排查 / diff | 已明确零优先级 |
| 旧 `.json` 未迁移 | 现有 examples 仍为 `.json` | 早期可接受；`parseProject` 保留 |

---

## 7. 附：token 收益预估（示意）

以 `examples/demo-pi-subsystems.json`（约 22.5 KB）为例：边段由「每条边约 100 字节、`from`/`to` 四个字段名占约 60%」压缩为位置化边行，单条边约 40 token → 约 15 token（含两端端口）；双向内联使边数量翻倍，净节省约 25–35%。叠加 `params` 位置化与 `view` 字段位置化后，全文件预计较当前 JSON 减少约 35–45% token。实际以阶段 2 落码后的基准测试为准（双向内联与字符串强制引号的代价已计入该估算）。
