# T25 契约一致性与代码审计报告

**任务卡**：`docs/04-执行任务分解.md` 第 4 节 T25（W4 / T09、T13、T17）
**审计入口**：`pnpm -w run audit` → `node scripts/audit.ts`（[scripts/audit.ts](../../scripts/audit.ts)）
**依据**：`docs/02-初期设计与演进路线.md` 0.3 初期不变式 I1–I7、1.2.1 语义/视图分离；`docs/04-assets/task-cards.json`；T00 四份冻结 Schema
**扫描口径**：只读静态扫描，不 import 任何同批次任务卡实现；`packages/contracts/**` 冻结只读。判定"引用"以**语句级模块说明符**（`import`/`from`/`require`/`import()`）为准，注释与断言文字中的库名不算引用。
**并发声明（修复轮 R7 复核）**：本批次 26 张实现卡 + 2 张补充卡 + 4 张修复卡已完成，T14 / T15 / T23 产物（`runtime/solver/stdio.ts`、`runtime/codegen/equivalence.ts`、`examples/**`、`packages/contracts/fixtures/*.json`）均已落地并按实际结论复核，见第 4、6 节；仅 `tests/e2e/**` 与 `scripts/verify.ts` 属 T24 独占写，仍为 `SKIP`，**待 T24 集成后复核**。审计范围以当前已存在实现为准，不因暂缺文件使关卡失败。

---

## 1. 审计规则与结果

| 规则 ID | 不变式 | 检查内容 | 结果 | 证据 |
|---|---|---|---|---|
| C01 | I1–I7 | `task-cards.json` 与 04 号文档第 4 节一致：26 张卡、W0–W4 波次、依赖（含 `T01–T08` 区间展开）、独占写、检验目标/执行内容 | PASS | [04-执行任务分解.md](../04-执行任务分解.md)、[task-cards.json](./task-cards.json) |
| C02 | I1–I7 | 四份 Schema 存在、`$id` 唯一、`required` 非空；`schema.ts` 的 `SCHEMAS`/`SCHEMA_IDS`/`requiredFields`/`getSchema`/`createValidator` 齐备 | PASS | [schema.ts](../../packages/contracts/src/schema.ts)、[schema.test.ts](../../packages/contracts/src/schema.test.ts) |
| C03 | I1–I7 | `ComputePlan` / `ExecutablePlan` / `Frame`（及 `ModelDocument`）Schema 必填字段与属性 ↔ TS 接口顶层字段逐项一致 | PASS | [plans.ts](../../packages/contracts/src/plans.ts)、[model.ts](../../packages/contracts/src/model.ts) |
| C04 | I5 | `sources` 固定槽位 ↔ `StateLayout` 三组：`Source.required`、`SOURCE_KINDS`、`StateLayoutEntry.slot`、`STATE_GROUPS`/`bySlot`、`fixedSlots`、`real_t v[slots]` | PASS | [ComputePlan.schema.json](../../packages/contracts/schema/ComputePlan.schema.json)、[state.ts](../../runtime/solver/state.ts) |
| C05 | I1 | 库 API 只在 `apps/web/src/adapter/**` 导入；`.eslintrc.json` 的 `no-restricted-imports` 与仅 adapter 的 override 兜底 | PASS | [.eslintrc.json](../../.eslintrc.json)、[xyflow.ts](../../apps/web/src/adapter/xyflow.ts) |
| C06 | I1 | `packages/compiler/**` 非测试实现源无 `.view` / `['view']` 字段读取，无 Web 框架依赖 | PASS | [index.ts](../../packages/compiler/src/index.ts)、[semanticHash.ts](../../packages/compiler/src/semanticHash.ts) |
| C07 | I7 | 生成器模板与 C 产物无 `malloc`/`calloc`/`realloc`/`alloca`、无自调用/互递归；`checkC99Invariants` 静态断言存在 | PASS | [c99.ts](../../runtime/codegen/c99.ts)、[report.ts](../../runtime/codegen/report.ts) |
| C08 | I5 | `sinks` 仅 `unitdelay`：Schema `const`、`SINK_KINDS`、生成器拒绝、夹具 JSON 递归扫描 | PASS | [ComputePlan.schema.json](../../packages/contracts/schema/ComputePlan.schema.json)、[constants.ts](../../packages/contracts/src/constants.ts) |
| C09 | I1–I7 | 本报告逐条覆盖 I1–I7，每条含可点击的相对路径证据与可定位测试名/ID | PASS | 本报告第 3 节 |
| C10 | I2/I3/I4/I6/I7 | 六类封闭块与冻结诊断码、`E_COMPUTE_STATE` 黑名单、`E_LOOP_NO_STATE`/`E_DISCRETE_SRC`、`SolverRuntime` 九方法、前端不引后端计算实现 | PASS | [constants.ts](../../packages/contracts/src/constants.ts)、[runtime.ts](../../packages/contracts/src/runtime.ts) |

关卡命令（`pnpm -w audit` 会被 pnpm 内建命令拦截，必须用 `run audit`）：`pnpm -w run audit`（C01–C10 共 10 条全绿）、`pnpm -w typecheck`（PASS）、`pnpm -w lint`（PASS）、`node scripts/audit.ts --selftest-negative`（4/4 负例 PASS）。修复轮 R7 复核明细见第 6 节。
负例自检：`node scripts/audit.ts --selftest-negative` 对 `xyflow` / `view` / `malloc` / `sink` 四类越界引用分别注入虚拟文件并 spawn 子进程，断言其**退出码非零且命中规则 ID**；`node scripts/audit.ts --inject-violation=xyflow` 可直接复现单条越界的非零退出码。

---

## 2. 契约一致性明细

### 2.1 派发视图
[task-cards.json](./task-cards.json) 含 26 张卡（T00–T25），波次覆盖 W0/W1/W2/W3/W4，G4 关卡为 `pnpm -w verify && pnpm -w audit`。逐卡比对 [04-执行任务分解.md](../04-执行任务分解.md) 第 4 节的标题、波次/依赖注记、依赖集合、独占写、检验目标、执行内容（规范化去反引号、去括号注、去标点空白后全等）一致。T00 基线见 [audit.cjs](../../packages/contracts/src/audit.cjs)。

### 2.2 四份 Schema 与 TS 类型
`requiredFields(name)` 取 `SCHEMAS[name].required`，`getSchema(name)` 取原始定义，`createValidator(name)` 用 ajv `allErrors` 注册四份 Schema（支持跨文件 `$ref`）。字段级比对结果：

| Schema | 必填字段 | TS 接口 | 结果 |
|---|---|---|---|
| `ModelDocument` | `schemaVersion`, `id`, `name`, `semantic`, `config` 等 | [model.ts](../../packages/contracts/src/model.ts) `ModelDocument` | 一致 |
| `ComputePlan` | `partition`, `period`, `rateGroups`, `flow`, `sources`, `nodes`, `slots`, `outputs`, `sinks`, `constants` | [plans.ts](../../packages/contracts/src/plans.ts) `ComputePlan` | 一致（`eval` 为运行时注入，JSON Schema 中不校验） |
| `ExecutablePlan` | `stateLayout`, `initialValues`, `tick`, `discretePlan`, `continuousPlan`, `inputSources`, `probes`, `solverConfig` | [plans.ts](../../packages/contracts/src/plans.ts) `ExecutablePlan` | 一致（`tickTable` 为兼容别名） |
| `Frame` | `kind`, `seq`, `t0`, `t1`, `signals`, `state` | [plans.ts](../../packages/contracts/src/plans.ts) `Frame` | 一致（`window` 可选） |

### 2.3 `sources` 固定槽位 ↔ 状态布局
`Source.required = [slot, kind, id]`，`Source.kind.enum` 与 `SOURCE_KINDS`（`unitdelay-state` / `zoh-latch` / `integrator-state` / `input` / `constant` / `boundary`）逐项一致；[ComputePlan.schema.json](../../packages/contracts/schema/ComputePlan.schema.json) 明确 `sources` 为"固定槽位源，不参与 slot 复用"。[plan.ts](../../packages/compiler/src/plan.ts) 以 `slot: sources.length` 分配、`fixedSlots: sources.length + loopBodySlots` 排除复用；[ExecutablePlan.schema.json](../../packages/contracts/schema/ExecutablePlan.schema.json) 的 `StateLayoutEntry.slot` 描述"对应 ComputePlan.sources 的固定槽位"；[state.ts](../../runtime/solver/state.ts) `STATE_GROUPS = ['continuous','discrete','zoh']` 与 `bySlot` 映射把固定槽位对照到紧凑状态下标；[c99.ts](../../runtime/codegen/c99.ts) 以 `real_t v[slots]` 静态数组与 `case 'unitdelay-state'` / `case 'zoh-latch'` 直接映射状态/输入，`sinks` 仅 `unitdelay` 统一写回。

---

## 3. 不变式 I1–I7 证据

### I1 显示与逻辑解耦
- 证据 ID：`AUD-I1`；规则：C05 / C06 / C03 / C09。
- 证据文件：[index.ts](../../packages/compiler/src/index.ts)（`绝不读取 view`）、[semanticHash.ts](../../packages/contracts/src/semanticHash.ts)（规范化 JSON → SHA-256，键顺序无关）、[.eslintrc.json](../../.eslintrc.json)、[xyflow.ts](../../apps/web/src/adapter/xyflow.ts)、[adapter.test.ts](../../apps/web/src/adapter/adapter.test.ts)。
- 测试名/ID：`同一语义的两份 view 与删除整段 view 产物哈希相同`（[index.test.ts](../../packages/compiler/src/index.test.ts):216）、`两份不同 view 与删除整段 view 哈希相同`（[validate.test.ts](../../packages/compiler/src/validate.test.ts):318）、`全仓 import 语句只在 adapter 目录出现`（[adapter.test.ts](../../apps/web/src/adapter/adapter.test.ts):503）、`四份 Schema 均注册且可取出`（[schema.test.ts](../../packages/contracts/src/schema.test.ts):114）。
- 结论：几何/颜色/折点只经 `EditorAdapter` 与 `View` 派生，编译产物与语义哈希不含 `view`；库 API 唯一导入点在 `apps/web/src/adapter/**`。

### I2 块类型封闭
- 证据 ID：`AUD-I2`；规则：C10 / C02。
- 证据文件：[constants.ts](../../packages/contracts/src/constants.ts)（`BLOCK_TYPES` 六类、`STATE_BLOCK_TYPES`、`ALIAS_BLOCK_TYPES`）、[blocks.ts](../../packages/blockspecs/src/blocks.ts)、[ModelDocument.schema.json](../../packages/contracts/schema/ModelDocument.schema.json)、[contracts.test.ts](../../packages/contracts/src/contracts.test.ts)。
- 测试名/ID：`I2 块类型封闭、八阶段、SolverRuntime 九方法`（[contracts.test.ts](../../packages/contracts/src/contracts.test.ts):37）、`恰好覆盖四类块且 ID 唯一`（[blocks.test.ts](../../packages/blockspecs/src/blocks.test.ts):37）、`检出 BlockSpec 中的几何/颜色字段（I1）`（[registry.test.ts](../../packages/blockspecs/src/registry.test.ts):149）。
- 结论：仅 `Integrator` / `ZOH` / `UnitDelay` / `Compute` 与等价直接连线的 `Goto` / `From`；边界元素不是块。

### I3 运算无状态
- 证据 ID：`AUD-I3`；规则：C10 / C06。
- 证据文件：[parser.ts](../../packages/compiler/src/body/parser.ts)（`E_COMPUTE_STATE` 与 `setInterval`/`random`/`eval` 黑名单）、[elaborateBody.ts](../../packages/compiler/src/body/elaborateBody.ts)、[plans.ts](../../packages/contracts/src/plans.ts)（`ComputePlanEval` 无状态纯函数）、[report.ts](../../runtime/codegen/report.ts)（`CODEGEN_INVARIANTS`）。
- 测试名/ID：`持久变量 / 递归 / I/O / 隐式时间访问一律 E_COMPUTE_STATE`（[elaborateBody.test.ts](../../packages/compiler/src/body/elaborateBody.test.ts):119）、`纯函数：同一输入两次调用逐字段相同`（[elaborateBody.test.ts](../../packages/compiler/src/body/elaborateBody.test.ts):181）、`局部临时变量不产生状态节点，IR 仍是纯表达式树`（[parser.test.ts](../../packages/compiler/src/body/parser.test.ts):153）、`不做数值积分：产物不含运行时注入的 eval，且不读取时钟/全局状态`（[index.test.ts](../../packages/compiler/src/index.test.ts):155）。
- 结论：`Compute` 为纯函数体，状态一律由状态元件承载，可在一步内多 stage 重复求值。

### I4 组合子图单向无环
- 证据 ID：`AUD-I4`；规则：C10 / C04。
- 证据文件：[graph.ts](../../packages/compiler/src/graph.ts)（C1/C2/C3、`E_LOOP_NO_STATE`）、[plan.ts](../../packages/compiler/src/plan.ts)（Kahn 拓扑序）、[graph.test.ts](../../packages/compiler/src/graph.test.ts)、[plan.test.ts](../../packages/compiler/src/plan.test.ts)。
- 测试名/ID：`两个 Compute 直接首尾相接（无 bodyIR）报 E_LOOP_NO_STATE 且 origin 可定位`（[graph.test.ts](../../packages/compiler/src/graph.test.ts):135）、`Integrator 打断的连续反馈环合法`（[graph.test.ts](../../packages/compiler/src/graph.test.ts):172）、`组合环报 E_LOOP_NO_STATE 且仍产出可定位诊断`（[plan.test.ts](../../packages/compiler/src/plan.test.ts):111）、`makePlan 的 nodes 线性序满足所有依赖`（[plan.test.ts](../../packages/compiler/src/plan.test.ts):97）。
- 结论：组合子图是 DAG；反馈环只能经 `1/s` / `1/z` / `ZOH` 闭合，无隐式代数环求解。

### I5 离散分区自洽
- 证据 ID：`AUD-I5`；规则：C04 / C08 / C10。
- 证据文件：[ComputePlan.schema.json](../../packages/contracts/schema/ComputePlan.schema.json)（`Sink.kind.const = unitdelay`、`sources` 固定槽位）、[ExecutablePlan.schema.json](../../packages/contracts/schema/ExecutablePlan.schema.json)、[c99.ts](../../runtime/codegen/c99.ts)、[c99.test.ts](../../runtime/codegen/c99.test.ts)、[state.test.ts](../../runtime/solver/state.test.ts)、[unitdelay-ring.json](../../packages/contracts/fixtures/unitdelay-ring.json)、[fixtures.test.ts](../../examples/fixtures.test.ts)。
- 测试名/ID：`ComputePlan 的 sinks 仅允许 unitdelay 并报 /sinks/0/kind`（[schema.test.ts](../../packages/contracts/src/schema.test.ts):196）、`写回值在被 sinks 消费前不被复用；sinks 仅 unitdelay`（[plan.test.ts](../../packages/compiler/src/plan.test.ts):167）、`sources 固定槽位不参与复用；ZOH 锁存值与 1/z 状态各占独立固定槽位`（[plan.test.ts](../../packages/compiler/src/plan.test.ts):152）、`连续侧积分器、连续状态与探针不出现在生成代码中`（[c99.test.ts](../../runtime/codegen/c99.test.ts):332）、`1/z sinks 写回在整张 DAG 之后，且只在所属速率组到期时推进`（[state.test.ts](../../runtime/solver/state.test.ts):327）。
- 结论：离散分区输入链终止于 `1/z` 输出、`ZOH` 保持值、编译器常量或显式 `ModelIn` 输入；写回在整张 DAG 求值之后。

### I6 求解器可替换
- 证据 ID：`AUD-I6`；规则：C10 / C02。
- 证据文件：[runtime.ts](../../packages/contracts/src/runtime.ts)（`SolverRuntime` 九方法、`AsyncSolverRuntime`）、[solverProcess.ts](../../services/api/src/solverProcess.ts)、[solverProcess.test.ts](../../services/api/src/solverProcess.test.ts)、[state.ts](../../runtime/solver/state.ts)、[euler.ts](../../runtime/solver/euler.ts)、[stdio.ts](../../runtime/solver/stdio.ts)。
- 测试名/ID：`按冻结 SolverProcessSpec 启动，九方法逐个按 JSON-RPC 2.0 发送，close 无残留`（[solverProcess.test.ts](../../services/api/src/solverProcess.test.ts):17）、`SolverConfig.type 为扩展预留：非 fixed-step-euler 明确拒绝`（[state.test.ts](../../runtime/solver/state.test.ts):448）、`I2 块类型封闭、八阶段、SolverRuntime 九方法`（[contracts.test.ts](../../packages/contracts/src/contracts.test.ts):37）。
- 结论：接口语言无关，API/前端只经 JSON-RPC 与 `SolverRuntime` 契约交互，换内核不改接口。

### I7 计算与前端分离
- 证据 ID：`AUD-I7`；规则：C07 / C10 / C05。
- 证据文件：[c99.ts](../../runtime/codegen/c99.ts)、[report.ts](../../runtime/codegen/report.ts)（`checkC99Invariants` / `CODEGEN_INVARIANTS`）、[c99.test.ts](../../runtime/codegen/c99.test.ts)、[equivalence.ts](../../runtime/codegen/equivalence.ts)、[server.ts](../../services/api/src/server.ts)、[scopeController.ts](../../apps/web/src/ui/scope/scopeController.ts)、[scope.test.ts](../../apps/web/src/ui/scope/scope.test.ts)。
- 测试名/ID：`无 malloc / 递归 / 隐式全局状态 / 未定界循环，静态语法结构断言通过`（[c99.test.ts](../../runtime/codegen/c99.test.ts):353）、`静态数组大小等于 plan.slots`（[c99.test.ts](../../runtime/codegen/c99.test.ts):225）、`源码静态检查：只做类型引用契约，不含语义计算/重采样/仿真/步长读取`（[scope.test.ts](../../apps/web/src/ui/scope/scope.test.ts):280）、`提交记录不含 semantic / view，cacheKey 由 compilerCacheKey 派生`（[jobs.test.ts](../../services/api/src/jobs.test.ts):17）。
- 结论：编译与计算在后端，生成 C99 无动态分配/递归；前端只提交模型、接收帧、发控制命令。

---

## 4. 修复轮产物落地复核 / 待 T24 集成后复核

### 4.1 原 `SKIP [PENDING-T24]` 项已落地，改为实际结论

| 项 | 状态 | 实际结论与证据 |
|---|---|---|
| [stdio.ts](../../runtime/solver/stdio.ts)（T14，1093 行） | PASS（已落地） | 九方法 JSON-RPC 求解器进程存在，纳入 I6 证据链；与 [solverProcess.ts](../../services/api/src/solverProcess.ts) 的冻结 `SolverProcessSpec` 对应 |
| [equivalence.ts](../../runtime/codegen/equivalence.ts)（T15，224 行） | PASS（已落地） | `model_step` 主机编译与逐位一致 harness 存在，纳入 I7 证据链；C07 扫描其无分配器/递归调用模板 |
| [examples/fixtures.test.ts](../../examples/fixtures.test.ts) 与 [fixtures/*.json](../../packages/contracts/fixtures/unitdelay-ring.json)（T23，17 份夹具） | PASS（已落地） | C08 对 `examples|tests|packages/contracts/fixtures` 下 JSON 递归扫描 `sinks`，无越界 `kind`；`goldenApplicable=true` 时 golden 哈希须为 64 位十六进制，审计只校验该口径、不比对具体数值（并发刷新中间态不使关卡失败） |

### 4.2 仍待 T24 集成后复核

| 项 | 当前状态 | 复核内容 |
|---|---|---|
| `tests/e2e/**` | SKIP（T24 独占写，当前仅 `.gitkeep` 占位） | 1.1 节 10 条口径与 1.4.7 用例的稳定测试 ID |
| `scripts/verify.ts` | SKIP（T24 独占写，尚缺） | `pnpm -w verify` 全绿后重跑 `pnpm -w run audit` |

仅上述两项在 `pnpm -w run audit` 输出中以 `SKIP [PENDING-T24]` 标注，不构成关卡失败；集成后无需修改本报告的规则定义，只需重跑关卡并更新结果列。判定口径已改为"实际内容"：目录须含非 `.gitkeep` 内容文件、文件须真实存在（口径修正理由见第 6 节）。

---

## 5. 负例自检（越界引用 → 非零退出码）

| 注入 | 虚拟文件 | 触发规则 | 期望 |
|---|---|---|---|
| `--inject-violation=xyflow` | `apps/web/src/ui/nodes/__audit_negative.ts` | C05 | `exit=1`，报"越界引用 @xyflow/react" |
| `--inject-violation=view` | `packages/compiler/src/__audit_negative.ts` | C06 | `exit=1`，报"编译器实现读取 view 字段" |
| `--inject-violation=malloc` | `examples/__audit_negative.c` | C07 | `exit=1`，报动态分配与递归自调用 |
| `--inject-violation=sink` | `examples/__audit_negative.json` | C08 | `exit=1`，报 `sinks` 非 `unitdelay` |

命令：`node scripts/audit.ts --selftest-negative` —— 对四类越界各 spawn 一次注入模式，断言子进程**退出码非零且输出含 `FAIL [`**，即规则生效且会返回非零退出码。自检本身全绿退出 0。

---

## 6. 修复轮 R7 契约复核记录

修复轮改动 [plan.ts](../../packages/compiler/src/plan.ts)、[optimize.ts](../../packages/compiler/src/optimize.ts)、[euler.ts](../../runtime/solver/euler.ts)、[c99.ts](../../runtime/codegen/c99.ts)、[report.ts](../../runtime/codegen/report.ts) 后，按最终实现复跑 C01–C10（10/10 PASS），并逐项复核关键不变式：

| # | 关键不变式 | 规则 | 结论 | 主要证据 |
|---|---|---|---|---|
| 1 | `@xyflow/react` 只出现在 `apps/web/src/adapter/**` | C05 | PASS | [xyflow.ts](../../apps/web/src/adapter/xyflow.ts)、[adapter.test.ts](../../apps/web/src/adapter/adapter.test.ts)、[.eslintrc.json](../../.eslintrc.json)；语句级模块说明符仅在 adapter 目录命中，其余为注释/断言文字 |
| 2 | compiler 无 view 字段读取、无 Web 框架依赖 | C06 | PASS | [index.ts](../../packages/compiler/src/index.ts)（`绝不读取 view`）、[semanticHash.ts](../../packages/compiler/src/semanticHash.ts)；非测试实现源零命中 |
| 3 | 生成代码无 malloc / 递归 | C07 | PASS | [c99.ts](../../runtime/codegen/c99.ts)（`static void model_compute` 唯一计算函数 + `real_t v[slots]`）、[report.ts](../../runtime/codegen/report.ts)（`FORBIDDEN_ALLOCATORS` / `E_RECURSION` / `checkC99Invariants`）；生成器模板与 C 产物双向扫描 |
| 4 | `sinks` 仅 `unitdelay` | C08 | PASS | [ComputePlan.schema.json](../../packages/contracts/schema/ComputePlan.schema.json)（`Sink.kind.const`）、[constants.ts](../../packages/contracts/src/constants.ts)（`SINK_KINDS`）、[c99.ts](../../runtime/codegen/c99.ts) 拒绝分支、17 份夹具 JSON 递归扫描 |
| 5 | `sources` 固定槽位 ↔ `StateLayout` 仍对齐 | C04 | PASS | [plan.ts](../../packages/compiler/src/plan.ts)（`slot: sources.length`、`fixedSlots: sources.length + loopBodySlots`）、[state.ts](../../runtime/solver/state.ts)（`STATE_GROUPS` / `bySlot`）、[ExecutablePlan.schema.json](../../packages/contracts/schema/ExecutablePlan.schema.json)、[c99.ts](../../runtime/codegen/c99.ts)（`case 'unitdelay-state'` / `case 'zoh-latch'`） |
| 6 | 四份 Schema ↔ TS 接口字段级一致 | C02 / C03 | PASS | [schema.ts](../../packages/contracts/src/schema.ts)（`SCHEMA_IDS` / `requiredFields` / `createValidator`）、[plans.ts](../../packages/contracts/src/plans.ts)、[model.ts](../../packages/contracts/src/model.ts)；四份 `$id` 唯一、必填字段与属性逐项落在接口顶层字段 |
| 7 | 26 卡机读视图与 04 号文档第 4 节一致 | C01 | PASS | [task-cards.json](./task-cards.json) 与 [04-执行任务分解.md](../04-执行任务分解.md) 第 4 节：26 卡、W0–W4、依赖/独占写/检验目标/执行内容全等 |

**规则口径修正（修规则本身，不放宽为无条件通过）**：旧 PENDING 判定以 `p.path.replace('/**', '')` 拼路径，对 `'examples/** 夹具'` 得到不存在伪路径 `'examples 夹具'`，把已落地的 T23 夹具误报为 `SKIP [PENDING-T24]`。现改为按"实际内容"判定——目录须含非 `.gitkeep` 内容文件、文件须真实存在；并从 PENDING 列表移除已落地的 T14 / T15 / T23 项，仅保留 `tests/e2e/**` 与 `scripts/verify.ts`。C01–C10 的判定逻辑与阈值一律未放宽，`--selftest-negative` 与四类 `--inject-violation` 仍各自命中规则并返回非零退出码；涉及 golden 时只校验 `goldenApplicable=true` 为 64 位十六进制的口径，不比对具体数值，不因并发中间态失败。

**本次报告更新条目**（共 20 条 = 1 + 1 + 8 + 5 + 3 + 1 + 1）：并发声明 1、关卡命令结果 1、I4/I5/I7 测试名行号校准 8、I5/I6/I7 落地产物证据链接 5、第 4 节 PENDING → 实际结论 3 项 + 拆分待 T24 表 1、新增本节 1；报告 124 条相对路径链接全部解析存在、I1–I7 的 `AUD-Ix` 与真实 `it()` 测试名逐条可定位。
