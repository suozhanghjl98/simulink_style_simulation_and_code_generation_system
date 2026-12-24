# 08 Compute 函数体 if 条件分支已知问题与修复说明

本文记录整模型编译/仿真路径中 Compute 函数体 `if` 条件分支的已知缺陷、根因、修复方案与验证结果，面向后续维护者。组件级 C99 代码生成不受该缺陷影响。

## 1. 背景与现象

以如下受限函数体为例：

```
def f(u):
    t = u
    if flag:
        t = neg(u)
    return t
```

在整模型编译/仿真路径中，当 `flag = 0`、`u = 1` 时，正确结果应为 `1`，实际输出却是 `-1`，即未选中的 `then` 分支仍然生效。

- 该问题对静态常量条件（全局参数 `parameters.flag`、子模块局部参数）和动态条件（输入端口如 `sel`、运行时表达式如 `u > 0`）均存在。
- 组件级 C99 代码生成不受影响：`runtime/codegen/component/emit.ts` 直接读取函数体 IR 并发射 C `if (...) { ... } else { ... }`，没有经过整模型的算子图降级路径。

## 2. 根因分析

问题由主流水线断点与图展开语义缺失共同造成，逐环如下：

1. **IR 与静态分析**：`packages/contracts/src/ir.ts` 中 `if_else` 语句自带 `staticallyDecidable`，修复前不携带编译期求值结果。`packages/compiler/src/body/flow.ts` 的 `analyzeFlow` 已能正确判定静态分支，并在 `unrolledStatements` 中只保留选中分支；但 `branchValue` 字段此前未写入 IR。
2. **`elaborateBody` 回填**：`packages/compiler/src/body/elaborateBody.ts` 把 `flow.statements`（保留 `if_else` 双分支的标注 IR）回填到 `bodies[blockId].statements`，供 `buildGraph` 消费；已正确选支的 `flow.unrolledStatements` 只进入旧的 `statements` / `opNodes` 阶段产物。主流水线 `packages/compiler/src/index.ts` 调用 `buildGraph(flat, b.bodies, rateInfo)`，因此图构造阶段拿到的是未选支的 IR。
3. **`graph.ts` 的 `expandBody` 无条件展开双分支（修复前）**：对 `if_else` 仅添加一个 `in` 只有条件、`op` 为 `if_else` 的 `statement` 节点，随后依次展开 `then` 与 `else` 的全部语句；两个分支的局部变量赋值都通过 `kind: 'alias'` 边写入同一个 `${blockId}:local:${name}` 键，`if_else` 节点不门控任何写边。别名键只有一个静态目标，后写入的分支会覆盖前写入的结果；`return` 读取的正是该别名键，于是 `flag = 0` 时仍读到 `then` 分支写入的 `-1`。
4. **解释器未能补偿**：`runtime/solver/interp.ts` 的 `statementValue` 仅在 `ins.kind === 'if' && args.length >= 3` 时按 `[condition, ...thenOuts, ...elseOuts]` 选支。而图构造出的 `if_else` 语句节点只有 1 个输入（条件），分支语句已经被展平为独立节点，形态不匹配，选支逻辑不生效，最终退化为 `return args[0]`（条件本身）。

局部参数并非根因：子模块局部参数在展开阶段已通过 `__localParams` 与 `rewriteIRConstants` 映射为命名空间常量，并并入常量表，`analyzeFlow` 对其静态判定是正常的；缺陷在于主流水线没有消费这一判定结果。

## 3. 影响范围

- 整模型编译/仿真路径中的全部 Compute `if` 分支：静态可判定条件与动态条件均受影响；表现为未选中分支覆盖局部变量或返回路径。
- 动态上界 `for` 循环仍保留既有近似行为（通用 `for_loop` 语句节点与固定槽位复用），本次修复未改变其语义，只是保证循环体内的 `if` 按新方案降级。
- 子模块局部参数参与的静态条件与全局参数一样受影响，但局部参数本身不是成因。
- 组件级 C99 生成（`runtime/codegen/component/emit.ts`、`infer.ts`）直接发射 C `if`，不在影响范围内，本次也未改动其行为。

## 4. 修复方案（方案 2 的最终落地）

核心思路：静态可判定分支在展开阶段直接选支；动态分支在 `graph.ts` 内做纯函数式 SSA 降级，用已注册算子 `mux(sel, a, b)` 合并局部变量与返回状态，使下游解释器、类型化仿真与整模型 C99 无需感知分支语义。

### 4.1 IR 契约

`packages/contracts/src/ir.ts` 为 `if_else` 增加可选字段 `branchValue?: number`：静态可判定分支在编译期已选定的条件值，非 0 选 `then`，仅在 `staticallyDecidable === true` 时有效。旧的结构化 IR 若缺少该字段仍可工作（降级为动态 `mux`）。

### 4.2 静态判定写入

`packages/compiler/src/body/flow.ts` 的 `analyzeFlow` 在构造标注节点时写入 `branchValue`（条件为静态值且 `decidable` 为真时）。`unrolledStatements` 的原有选支逻辑保持不变。

### 4.3 `expandBody` 的 SSA 降级

`packages/compiler/src/graph.ts` 的 `expandBody` 改为基于 `LowerState` 的状态传递：

- `env`：局部变量名到当前值引用（`@lit:`、`@const:`、端点键或算子节点 id）的映射。
- `ret`：路径已返回的条件标志引用；`undefined` 表示当前路径尚未求值到 `return`。
- `outputs`：各输出端口在当前路径上的累计值引用。
- `materializeLocals`：动态 `for` 体内沿用旧的局部变量别名边，避免循环体节点被优化消除。

具体行为：

- **静态分支**：`staticallyDecidable === true` 且 `branchValue` 为数字时，只对 `branchValue !== 0 ? then : else` 执行 `execute`，未选分支不产生任何节点或边，也不生成 `if_else` 语句节点。
- **动态分支**：求值条件后克隆 `state` 为 `thenState` / `elseState`，分别执行两个分支。随后合并 `env`：对两侧出现过的全部局部变量，未赋值的一侧回退到进入 `if` 前的值，两侧引用不同则插入 `mux(cond, then, else)`；引用相同则直接复用。`ret` 在两个分支均未返回时保持 `undefined`，否则以 `mux(cond, tf, ef)` 合并（缺失侧按 `@lit:0` 处理）。`outputs` 按输出槽位逐一合并，一侧缺失时补 `@lit:0`，相同则复用。该合并对嵌套 `if/elif/else` 递归成立。
- **提前 `return` 与多 `return` 路径**：`return` 将当前各返回值写入 `outputs`；若此前已有返回路径（`prevFlag` 非空），用 `mux(prevFlag, prev, next)` 保留先返回路径的值，并把 `ret` 置为 `@lit:1`。`execute` 遇到 `isAlwaysReturned`（`ret === '@lit:1'`）即停止后续不可达语句。两分支都有 `return` 时由 `if_else` 的合并逻辑产生正确结果。
- **多输出**：`outputs` 数组长度取 `body.outputs.length`，所有输出槽位独立合并，函数结束时逐一连到对应块输出端口。
- **定界 `for`**：`staticallyBounded === true` 且 `boundValue` 为 `[0, MAX_UNROLLED_LOOP]`（4096）内整数时，按 `boundValue` 展开循环体，每轮把循环索引绑定为 `@lit:k`，结束后恢复循环前索引。
- **动态 `for`**：保留 `for_loop` 语句节点与原通用路径；进入循环体时临时开启 `materializeLocals`，使 `local_assign` 继续发 alias 边写入 `${blockId}:local:${name}`，维持既有运行期槽位复用语义。

### 4.4 为何选择 `mux`

`packages/blockspecs/src/functions.ts` 中 `mux` 是普通注册算子：`eval` 为 `(sel, a, b) => (sel !== 0 ? a : b)`，C99 模板为 `(({0}) != 0.0 ? ({1}) : ({2}))`，签名元数为 3。因此降级后的图仍是纯算子 DAG：解释器按 `FunctionSpec.eval` 直接求值，类型化仿真与整模型 C99 通过统一模板出口生成代码，无需为分支引入专用运行期语句，也不会破坏 C1/C2 组合环检查。`mux` 的 `a === b` 情形在 `expandBody` 内直接复用原引用，避免冗余节点；为稳定既有节点/边 ID 序列与计划哈希，SSA 模式下不再发 alias 边但仍保留一次 `counter += 1` 占位。

### 4.5 涉及文件与职责

- `packages/contracts/src/ir.ts`：`if_else` 新增 `branchValue` 字段定义。
- `packages/compiler/src/body/flow.ts`：静态判定结果写入标注 IR。
- `packages/compiler/src/graph.ts`：`expandBody` 静态选支与动态 SSA/`mux` 降级。
- `packages/compiler/src/graph.test.ts`：同步更新图结构断言，验证静态分支不生成 `if_else` 节点且未选分支不产生节点。
- `tests/verification/if-branches.test.ts`：端到端回归用例。
- 组件级代码生成文件未改动。

## 5. 验证

`tests/verification/if-branches.test.ts` 共 10 个用例，覆盖：

1. 全局 `bool` 参数静态条件：`flag = 0` 保持 `1`，`flag = 1` 得 `-1`。
2. 动态输入端口 `sel`：`0/1` 分别取 `else/then`。
3. 表达式条件 `if u > 0` 且 `else` 分支赋值。
4. 嵌套 `if / elif / else` 的四条路径合并。
5. `if` 内提前 `return 2`，否则落到 `return 3`。
6. `if/else` 两分支都有 `return`。
7. 子模块局部 `bool` 参数 `0/1` 分别走 `else/then`。
8. 子模块局部数值参数参与条件表达式（`if mode == 2`）。
9. 带全局参数锚点的动态分支通过类型推定，计划中存在 `mux` 节点，两种 `sel` 结果正确。
10. 整模型 C99 生成结果包含 `mux` 条件选择模板片段 `!= 0.0 ?`。

`packages/compiler/src/graph.test.ts` 的表达式展开用例同步调整：静态 `branchValue: 1` 时断言不再出现 `if_else` 语句节点、选中分支的字面量节点存在、未选分支的字面量节点不存在。

实际运行命令与结果：

- `npx vitest run tests/verification/if-branches.test.ts`：1 个文件、10 个用例全部通过。
- `npx vitest run packages/compiler tests/verification`：36 个文件，325 通过、1 跳过。
- `npx vitest run runtime`：12 个文件，193 通过、1 跳过。
- `npx tsc --noEmit -p tsconfig.json`：通过。
- `npx eslint packages/compiler/src/graph.ts packages/compiler/src/body/flow.ts packages/contracts/src/ir.ts tests/verification/if-branches.test.ts --ext .ts`：通过。

## 6. 已知限制与注意事项

- **投机求值**：`mux` 降级会计算两个分支的表达式，再由条件选择结果。受限函数体合约保证无状态、无副作用，因此数值结果等价；但未选分支中的除零、开方负数等表达式仍可能算出 `Inf`/`NaN` 或触发无效运算，只是不会被选中输出。若后续引入可能改变结果或报错的运算，需要重新评估。
- **动态上界 `for`**：仍是既有近似行为，保留通用 `for_loop` 语句节点并按循环体单次执行的最坏情况复用固定槽位；本次未扩展其精确语义。循环体内的 `local_assign` 继续走 alias 物化路径，与新的 SSA 环境在循环边界交接。
- **两条代码生成路径机制不同**：组件级 C99 直接发射 C `if`，整模型 C99 发射 `mux` 三元表达式，两者数值语义一致但生成代码形态不同；排查代码生成差异时应先确认所走路径。
- **后续扩展**：若受限函数体将来支持函数调用、带副作用语句或可观测的短路语义，`mux` 的投机求值前提不再成立，需要重新设计动态分支降级方案。
- **结构化 IR 兼容性**：外部以结构化 IR 直接构造 `if_else` 时，只有同时提供 `staticallyDecidable: true` 与数值型 `branchValue` 才会静态选支；否则按动态 `mux` 处理。不要在 `staticallyDecidable` 为假时写入无意义的 `branchValue`。

## 7. 相关文件清单

- `packages/contracts/src/ir.ts`：`IRStatement` 的 `if_else` 定义与 `branchValue` 字段。
- `packages/compiler/src/body/flow.ts`：`analyzeFlow` 静态分支判定与 `branchValue` 写入、`unrolledStatements` 生成。
- `packages/compiler/src/body/elaborateBody.ts`：函数体解析、局部参数重写、`bodies[blockId].statements` 回填。
- `packages/compiler/src/graph.ts`：`buildGraph` 中 `expandBody` 的静态选支与动态 SSA/`mux` 降级。
- `packages/compiler/src/index.ts`：编译总装，串联 `elaborateBody` 与 `buildGraph` 等阶段。
- `packages/compiler/src/plan.ts`：`planNodeKind` 对 `statement` 节点的分类与计划生成。
- `packages/blockspecs/src/functions.ts`：`mux` 等注册算子的 `eval`、签名与 C99 模板。
- `runtime/solver/interp.ts`：解释器指令执行与 `statementValue` 选支逻辑。
- `runtime/codegen/c99.ts`：整模型 C99 生成，经 `applyCodegenTemplate` 发射 `mux` 模板。
- `runtime/codegen/component/emit.ts`：组件级 C99 生成，直接发射 C `if`。
- `packages/compiler/src/graph.test.ts`：图展开相关单测断言。
- `tests/verification/if-branches.test.ts`：`if` 分支整模型编译/仿真端到端验证。
