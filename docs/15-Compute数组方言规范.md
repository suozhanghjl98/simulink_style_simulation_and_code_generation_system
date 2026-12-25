# 15 Compute 数组方言规范（odepy / matlab-subset）

> **文档编号**：15  
> **编制时间**：2026-12-25（GMT+8）  
> **文档性质**：目标形态语法与类型契约；作为 P2 阶段编码输入，不含实现代码。  
> **依据**：`docs/14-向量与矩阵原生支持现状与规划.md` §4 / §7.1 / §7.2 已裁定与澄清事项 R1–R30；`docs/09-ODEPy语言规范.md` v1 标量基线；`docs/10-项目现状与规划输入.md` 架构级 I1–I7 / C01–C10。  
> **关系**：`docs/09` 保留为 v1 历史基线，本规范定义其升版目标；`matlab-subset` 为新增方言。两者共用 `docs/14` §2 定义的 `ShapeSpec` 与 §4.3 定义的静态展开后端。  
> **修订记录**：基线提交 `dcf1b52` 后经两轮独立只读审查（原 2 名子 agent 续接复核 + 2 名新子 agent 独立走查）修订；闭环 B1–B8 阻塞项，用户裁定 R1–R25 实质不变。

---

## 0. 裁决摘要

1. **Python 风格与 MATLAB 风格明确分离**，各自为完整、自洽、互斥的语法子集；**禁止跨方言混写**，由 `Compute.params.language` 唯一决定，不做自动推断。
2. `Compute.params.language`（`COMPUTE_SPEC.params.language` 内联 enum）扩展为 `'python-subset' | 'odepy' | 'matlab-subset'`：`python-subset` 冻结为历史标量方言；`odepy` 承载 Python/NumPy 数组子集；`matlab-subset` 承载 MATLAB 数组子集。
3. 两套前端只共用**形状表（ShapeTable）+ 张量中间表示（TExpr/TStmt）+ 唯一静态展开器**，展开结果为既有标量 `IRExpr` / `IRStatement` 与受控定界循环节点，零新增 IR 值类型。
4. 方言只存在于 `Compute.params.body`；块参数 `x0` / `value` 与 `.odem` 序列化只保留**行主序 JSON 数组**一种 canonical 表达。
5. 存储序统一**行主序**，显式偏离 MATLAB 原生列主序；两套方言的 `M(i,j)` / `M[i,j]` 均表示第 `i` 行第 `j` 列。
6. **双向规范化广播**：`scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]`；禁止单行矩阵与单列矩阵自动转换，以保留点积与秩 1 外积的语法可分辨性。静态展开每维 ≤ 16 / 单 `Compute` ≤ 4096 条语句（超限降级为定界循环，不报错）；绝对资源上限（单动态信号 ≤ 4096、单 ROM ≤ 8192、总槽位 ≤ 65536、运行期循环上界 ≤ 1024）超限报 `E_SHAPE_RANGE`；运行期下标越界报故障码停机；`SignalWrite` / `SignalRead` / `SignalStoreMeta` 严格保持标量；向量使能继续禁止。

---

## 1. 语言分流与跨方言诊断

`packages/odepy/src/dispatch.ts` 按 `Compute.params.language` 唯一分流：

| `language` | 前端 | 数组能力 | 契约状态 |
|---|---|---|---|
| `python-subset` | 既有 `python-subset` 标量路径 | 无 | 冻结，逐字节不变 |
| `odepy` | `parseOdePyProgram`（升版）与 `evaluateOdePy`（升版） | `vec[N]` / `mat[R,C]` 端口与局部 | 由 v1 基线升版 |
| `matlab-subset` | `parseMatlabProgram` 与 `evaluateMatlabProgram`（新增，位于 `packages/odepy/src/matlab/interp.ts`） | `vec[N]` / `mat[R,C]` 端口与局部 | 新增 |

**定向诊断规则**（附 `offset` 字符区间与 `hint` 文案，码值见 §6 唯一码表）：

| 所在方言 | 命中内容 | 诊断提示 |
|---|---|---|
| `matlab-subset` | `@`、`np.`、`import numpy`、`def`、`elif`、`True`/`False`、0-based 下标形态 | 「MATLAB 风格请写 `*` / `zeros` / `function`；如需 NumPy 写法请将 `language` 改为 `odepy`」 |
| `odepy` | `.*`、`./`、`.^`、`v(1)`、`function`、`elseif`、`%` 行首注释、`end` | 「ODEPy 风格请写 `*` / `v[0]` / `def`；如需 MATLAB 写法请将 `language` 改为 `matlab-subset`」 |

注：`odepy` 中 `%` 是取模运算符，**注释只以 `#` 开头**；`matlab-subset` 中 `%` 是注释，**取模用 `mod(a,b)` 注册算子**，无 `%` 运算符。词法层按方言分别构造 token 表，避免歧义。

诊断必须指出**具体错误记号与正确替代写法**，避免 LLM 在两种风格间反复试错。

---

## 2. 共用类型系统与形状规则

### 2.1 形状记法与元素类型

沿用 `docs/14 §2.2` 的 `ShapeSpec`：

```
ShapeSpec := "scalar" | "vec[" N "]" | "mat[" R "," C "]"
N, R, C   := 编译期正整数常量（字面量或求值为整数的 const 参数）
```

- `dtype` 沿用既有 9 种标量元素类型：`bool, int8, int16, int32, uint8, uint16, uint32, float32, float64`。形状与元素类型正交；省略 `shape` 等价于 `"scalar"`。
- 两套方言的注解均映射到同一 `ShapeSpec`：
  - `odepy`：`vec[N,T]` / `mat[R,C,T]`（复用 `header.ts` 既有解析）；允许 `np.ndarray[N]` / `np.ndarray[R,C]` 作为纯编译期别名（元素类型由上下文或 `defaultFloat` 推定）。别名统一归一化为 `ShapeSpec`，不新增第二种形状表示。
  - `matlab-subset`：`vec[N,T]` / `mat[R,C,T]` / 标量 9 种类型可选注解；未注解时由字面量与运算结果静态推导。
- `vec[N]` / `mat[R,C]` 可直接作为 Compute 函数的输入参数传入、作为局部变量参与运算，并作为返回元组/输出变量传出（与 §4、§5 示例一致）。
- `parameters` 允许存放标量及 `vec[N]` / `mat[R,C]` 编译期常量（R25），可设 `shape` 字段或由数组嵌套层次推导；元素 dtype 从 `ParameterDecl.dtype` 读取，缺省取 `defaultFloat`，与函数体运算对象 dtype 不匹配时报 `E_TYPE_CONFLICT`。参数常量不占输入端口与槽位；与 R10「信号存储严格标量」正交（参数表属编译期常量区，信号存储属运行期动态区）。
- **自由符号自动推定（R24）**：函数体中未声明为形参、但能在全局参数表 `parameters` 中查到的名字，自动推定为编译期常量并内联，无需 `const` 标注；若该名字与输入端口同名，报诊断要求改名，不静默优先取常量。未绑定且不在 `parameters` 中的名字报 `E_BODY_SYNTAX` 并列出可用符号。函数体内局部赋值（如 `k = 0.5`）本身就是不可变局部常量，同样无需 `const`。

**字面量类型适配（R14）**：数组字面量无目标类型上下文时元素类型统一取 `defaultFloat`（默认 `float64`）；有目标类型注解、目标端口或目标局部变量类型时按目标类型适配并做编译期范围检查。这属于**字面量适配**，不是跨精度隐式提升；两个已定型张量之间的运算仍须元素类型相同。

### 2.2 双向规范化广播与类型规则（两套方言一致）

**归一化形状（canonical shape）**：

| 声明形状 | 归一化结果 | 等价类 |
|---|---|---|
| `scalar` / `vec[1]` / `mat[1,1]` | `(1, 1)` | 三者等价，可双向互转 |
| `vec[N]` / `mat[N,1]`（N ≥ 2） | `(N, 1)` | 二者等价，可双向互转 |
| `mat[1,N]`（N ≥ 2） | `(1, N)` | **独立于 `vec[N]`，不得自动转换** |
| `mat[R,C]`（R,C ≥ 2） | `(R, C)` | 仅同形运算 |

**广播判定（逐维相容，且仅沿同轴扩展）**：

1. `(1,1)` ↔ 任意 `(R,C)`：标量填充到目标形状，双向成立。
2. `(N,1)` ↔ `(N,C)`：沿列复制，结果 `(N,C)`；`(1,N)` ↔ `(R,N)`：沿行复制，结果 `(R,N)`。
3. **禁止 `(N,1)` 与 `(1,M)` 在 N > 1 且 M > 1 时互相广播或自动转置**。因此点积与秩 1 外积必须显式区分：`odepy` 中 `np.dot(a, b)` / `a.T @ b` 得标量点积，`a @ b.T` 得外积；`matlab-subset` 中 `a' * b` 得点积，`a * b'` 得外积。裸 `a @ b`（`odepy`）或 `a * b`（`matlab-subset`）因 `(N,1)` 与 `(N,1)` 内维不匹配而报 `E_SHAPE`。**此规则是对 NumPy 一维数组 `a @ b` 直接得点积的显式偏离**，外部参考比对须以 `a.T @ b` 为基准（见 `docs/14 §6`）。
4. 其余不兼容形状报 `E_SHAPE`；禁止 MATLAB implicit expansion 与 NumPy 多维广播。
5. **图连线层仅做归一化等价类判定**（R26）：`scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]` 可直连（零数据变换）；`scalar → vec[N]`（N≥2）与 `vec[N] → mat[N,C]` 等需要复制的广播**不在图连线层隐式发生**，须经 `Compute` 显式表达。

**类型与值规则**：

1. **禁止跨精度隐式提升**：运算两边元素类型必须相同；字面量按目标元素类型适配并做编译期范围检查；改变精度须显式转换 `T(x)`（MATLAB 侧 `int32(x)` / `float64(x)`）；已定型张量 dtype 不兼容报 `E_TYPE_CONFLICT`。
2. **诊断码分工**：编译期常量下标越界、维度非正整数或越界 → `E_TYPE_RANGE`；形状不兼容、端口与连线形状冲突、单行↔单列自动转换 → `E_SHAPE`；所有诊断携带 `offset`。**运行期下标越界**按 R11 触发故障码停机（见 §3.1），不静默钳位。
3. **值不可变**：向量/矩阵遵循 SSA，禁止原地元素赋值（`v[0] = ...` / `v(1) = ...`），违者报 `E_COMPUTE_STATE`；该语法在 EBNF 中可解析（见 §4.2、§5.2 的 `assignTarget`），由语义层统一拦截。
4. **比较与逻辑运算**：同形状数组比较返回同形状 `bool` 数组，标量比较返回标量 `bool`；禁止链式比较（如 `a < b < c`），违者报 `E_BODY_SYNTAX`；单下标空切片 `[]` 与空切片区间 `[ : ]` 报 `E_BODY_SYNTAX`。`&&` / `||` 与 `and` / `or` 仅接受标量 `bool` 操作数并返回标量 `bool`；`if` / `elif` / `elseif` 条件必须是标量 `bool`，数组条件报 `E_SHAPE`。
5. **`all` / `any` 输入**：接受 `bool` 数组或数值数组（数值非零为真），归约返回标量 `bool`。

### 2.3 存储序约定

所有 `vec[N]` 按 `0..N-1` 连续存放；`mat[R,C]` 按**行主序**存放在 `R*C` 个连续标量槽位，`M(i,j)` 的线性偏移为 `i * C + j`（两套方言的下标先换算为 0-based 再套用此式）。

> 与 MATLAB 原生列主序的差异是本规范的显式约定。原因：C99 静态数组与 `SolverState` 扁平槽位均为行主序，避免运行期转置与等价性比对歧义。外部列主序 ROM 数据须在导入时显式转置为行主序，不提供函数体内隐式列主序入口。

### 2.4 切片与单轴索引结果形状（R12）

| 切片形式 | 结果形状 | 说明 |
|---|---|---|
| `M(i, :)` / `M[i, :]` | `mat[1, C]` | 行切片保持单行矩阵，**不转为 `vec[C]`**，以维持 R7 的单行/单列可分辨性 |
| `M(:, j)` / `M[:, j]` | `vec[R]` | 列切片返回列向量（等价于 `mat[R,1]`） |
| `M(i)` / `M[i]`（`M` 为 `mat[R,C]`） | `mat[1, C]` | 单下标索引矩阵按**行切片**处理，与 `M(i,:)` 等价，非 MATLAB 线性索引 |
| `v(i:j)` / `v[i:j]` | `vec[j-i+1]`（MATLAB 闭区间） / `vec[j-i]`（ODEPy 左闭右开） | 向量切片始终返回向量 |
| `v(i)` / `v[i]`（`v` 为 `vec[N]`） | `scalar` | 编译期常量下标直接选中对应标量槽位 |

`M[i][j]` 与 `M[i,j]` 等价，均先取第 `i` 行（`mat[1,C]`）再取第 `j` 列（`scalar`）。行、列切片返回类型不对称是 R7 的显式后果；需要行向量与列向量互转时必须显式转置。

---

## 3. 共用中间表示与静态展开

两套前端在解析与类型检查后，统一产出 `ShapeTable` 与张量中间表示，再由唯一 `StaticExpander` 降级：

```
TExpr := TScalar(IRExpr)
       | TLiteral(shape, dtype, flatValues)     % 行主序扁平常量表
       | TRef(name, shape, dtype)
       | TIndex(base, indices, shape, dynamic)  % dynamic: 是否含运行期下标
       | TSlice(base, ranges, shape)
       | TTranspose(base)
       | TElemOp(op, lhs, rhs, shape, dtype)    % op: + - * / // % ** 等逐元素算子
       | TMatMul(lhs, rhs, shape, dtype)
       | TReduce(op, arg, shape)                % op: sum | dot | all | any
       | TCall(fnName, args, shape, dtype)      % 42 个注册算子与白名单工厂
       | TMux(cond, thenExpr, elseExpr, shape)

TStmt := TAssign(name, TExpr, shape, dtype)
       | TIf(cond, thenStmts, elseStmts)
       | TFor(index, indexShape, from, to, step, bodyStmts, mode)  % mode: static | bounded
       | TReturn(exprs)
```

`TIf` 表示静态条件分支（条件为编译期常量时选支，否则按 `docs/08` 的 `mux` 投机求值语义展开）；`TMux` 仅用于表达式级条件选择。运行期 `TFor` 携带 `mode = bounded`，其 `index` 作为运行期整型槽位透传至循环体指令，详见 §3.1。

展开规则：

| 中间节点 | 静态展开 / 降级 |
|---|---|
| `TLiteral` / `TRef` | 分配 `size(shape)` 个标量 local，命名 `name__0, name__1, ...`；`flatValues` 按行主序一一映射 |
| `TElemOp` / `TCall` | 生成 `size(shape)` 条标量运算；标量广播端复用同一标量 local；工厂调用在编译期折叠为 `TLiteral` |
| `TMatMul` | 展开为 `sum_k A[i,k] * B[k,j]` 的标量乘加序列，禁止重排与 FMA 收缩 |
| `TIndex` / `TSlice` | 常量下标直接选中对应标量 local；运行期下标走 §3.1 扁平槽位访问与越界停机；切片按 R12 结果形状重新打包 |
| `TTranspose` | 编译期索引重排，零运行期开销 |
| `TReduce` | 静态展开为标量表达式树；`sum`/`dot` 返回标量数值，`all`/`any` 返回标量 `bool` |

### 3.1 小规模静态展开与定界循环分工（R8 / R9 / R26 / R27 / R28）

| 情形 | 降级路径 | 交付阶段 |
|---|---|---|
| 编译期常量下标、每维 ≤ 16、单 `Compute` 静态语句 ≤ 4096 | 静态展开为标量 local 与标量 `IRStatement` | P2 |
| 运行期下标（动态索引） | 扁平槽位 `v[base + idx]` 运行期访问；索引必须为整型，负值按越界处理；**越界时触发 `E_INDEX_OOB = 1` 报错/停机（R11）**，不静默钳位、不返回 0；单次表项读取如 `MTPA[idx]` 不要求遍历循环 | P4（P2 仅语法识别并报 `E_BODY_SYNTAX`「运行期下标与定界循环将在 P4 开放」） |
| 维度 > 16 或大表（如 4D MTPA 约 4561 数） | const ROM + 定界循环（`MODEL_MAX_LOOP` 硬上界）；遍历大表时循环上界 ≤ 1024，超出须分块 | P4 |

**定界循环的语法载体**：两套方言的循环上界 `N` 均为编译期常量（`for i in range(N)` / `for i = 1:N`）。当 `N > 16` 或循环体展开后语句数 > 4096 时，该循环标记为 `TFor.mode = bounded`：**不展开循环体**，发射为定界循环，`i` 作为 `int32` 运行期槽位透传（odepy 从 `0` 起，MATLAB 从 `1` 起；修复 `nodes.ts:134-140` 索引丢弃与 `general-for` 解释执行次数不一致），可在循环体内作为 `v[i]` / `v(i+1)` 等运行期下标使用。`N <= 16` 且展开语句数 ≤ 4096 时静态展开；`N > MODEL_MAX_LOOP`（默认 1024）报 `E_SHAPE_RANGE`。运行期下标只允许出现在有界循环索引变量或整型端口表达式中。4D MTPA 查表糖（P4）落地前，4D 断点→扁平下标的整数算式由调用方以整型表达式显式计算或从整型端口传入，本规范不定义 4D 断点拆解语法。

**动态索引正例（P4 语义参考）**：

```python
# odepy：MTPA 为 parameters 中的 vec[4561] 只读 ROM，idx 为 int32 端口
def mtpa_lookup(idx: int32) -> (v: float64):
    v = MTPA[idx]
    return v
```
```matlab
% matlab-subset：1-based 下标，idx 为 int32 端口（0-based 需 +1）
function [v] = mtpa_lookup(idx)
    v = MTPA(idx + 1);
end
```

两者均满足 `4561 <= 8192` ROM 上限；语义为单次运行期下标读取，不触发循环上界约束；越界产出 `E_INDEX_OOB = 1` 并停机。

**既有基础设施的复用边界（审查核实）**：`runtime/codegen/c99.ts:662-684, 1130` 支持定界循环与发射宏 `MODEL_MAX_LOOP=1024`（非冻结常量，须与 `interp.ts:67` 默认 `DEFAULT_MAX_LOOP_ITERATIONS=65536` 统一），`runtime/codegen/report.ts` 的**代码生成侧** I4/I7 允许定界循环/通用循环，I7 还禁止隐式全局状态并仅白名单两处 static 对象；但 `s.index` 在 `packages/compiler/src/body/nodes.ts:134-140` 生成 PlanNode 时被丢弃，C99 `_loop_i_N` 不进入赋值；`runtime/solver/interp.ts:67, 1049-1059` 的 `general-for` 解释执行仅计 1 次，与 C99 执行至 `(int)bound`（截断于 1024）不一致。因此**本规范要求的运行期定界循环须双路径补齐**：循环索引变量作为运行期整型槽位透传，解释器与 C99 采用同一上界截断与循环次数语义。

**常量 ROM 的合规载体**：代码生成侧 I7 与 `checkC99Invariants`（`runtime/codegen/report.ts:83, 91-94, 223-229`）仅白名单 `static const ModelParams model_params` 与 `static SignalStore g_signal_store`，其余文件作用域 `static` 对象判 `E_GLOBAL_STATE`。常量数组/ROM 必须纳入 `static const ModelParams model_params` 只读常量区并扩展其结构，不新设独立 `static const` 数组。

**运行期越界停机契约与 I6 显式修订（R28）**：故障码常量 `E_INDEX_OOB = 1`。**仅当模型含运行期下标时**，生成入口 `model_init` / `model_step` / `model_task_*` / `model_compute`（`c99.ts:776-780, 1016, 1072`）返回 `int`（`0` = 正常，`E_INDEX_OOB` = 下标越界并终止本步、仿真器停止后续步），不新增全局状态；**无运行期下标的标量/静态向量模型仍返回 `void`**，保证历史回归逐字节不变。同步修订 `runtime/codegen/report.ts` 的 I6 检查口径、`runtime/codegen/harness/compiler.ts:144-146`、`runtime/codegen/c99.test.ts:185,198-199` 与 `scripts/audit.ts:536`。解释执行在同一步设置停机标志并产出同一故障码；逐位等价 harness 同时比对故障码与停机步，`v[base + idx]` 的边界检查在解释执行指令与 C99 发射点采用同一判定式。

**两级规模护栏（R27）**：

1. 静态展开上限（触发降级，不报错）：每维 ≤ 16、单 `Compute` 静态展开 ≤ 4096 条标量语句。
2. 绝对资源上限（报 `E_SHAPE_RANGE` + `offset`）：单动态信号 ≤ 4096 元素、单只读常量 ROM / 参数数组 ≤ 8192 元素、单模型总标量槽位 ≤ 65536、单运行期循环上界 ≤ `MODEL_MAX_LOOP`（默认 1024，解释与 C99 统一）。

---

## 4. `odepy` 方言：Python / NumPy 子集

### 4.1 与 `docs/09` 的继承与差异

继承 `docs/09` 全部标量语法与设计原则（Python 3 语法内核、4 空格缩进、`#` 注释、`#pragma overflow`、`if/elif/else`、`for i in range(N)`、显式类型与无隐式提升）；**注册算子数量按 `packages/blockspecs/src/functions.ts:122-225` 源码订正为 42 个**（`docs/09` 文本中的「36」为历史数字）。本规范对 v1 做四处 additive 扩展：

1. 端口与局部允许数组类型；允许单行 `import numpy as np`（仅语法糖，不执行真实导入，其余 import 报 `E_BODY_SYNTAX`）。
2. EBNF 补全数组字面量、点号白名单函数、元组参数、多轴下标与切片、属性 `.T`、`@` 矩阵乘、`**` 幂、NumPy 工厂与归约函数、完整函数头与语句定义。
3. `parseOdePyHeader` 输出 `inputShapes` / `outputShapes`，供 `computePorts.ts` 派生端口。
4. 开放标量 `/`（含 `2/3`），仅禁用矩阵右除；增 `np.all` / `np.any` / `all` / `any` 与 `matlab-subset` 对等（R30）。

### 4.2 完整 EBNF

```ebnf
program        = { pragma | numpy_import | comment | NEWLINE } , funcdef , { comment | NEWLINE } , EOF ;
pragma         = "#pragma" , WS , "overflow" , WS , ( "wrap" | "sat" ) , NEWLINE ;
numpy_import   = "import" , WS , "numpy" , WS , "as" , WS , "np" , NEWLINE ;
comment        = "#" , { CHAR } , NEWLINE ;

funcdef        = "def" , WS , NAME , "(" , [ paramlist ] , ")" , "->" , "(" , outparamlist , ")" , ":" , NEWLINE ,
                 INDENT , stmtlist , DEDENT ;
paramlist      = param , { "," , WS , param } ;
outparamlist   = outparam , { "," , WS , outparam } ;
param          = NAME , ":" , [ "const" , WS ] , dtype ;              % "const" 可选，不占输入端口，见 R24/R29
outparam       = NAME , ":" , dtype ;
dtype          = baseType | vecType | matType | npArrayType ;
baseType       = "bool" | "int8" | "int16" | "int32" | "uint8" | "uint16" | "uint32" | "float32" | "float64" ;
vecType        = "vec" , "[" , constexpr , [ "," , WS , baseType ] , "]" ;
matType        = "mat" , "[" , constexpr , "," , WS , constexpr , [ "," , WS , baseType ] , "]" ;
npArrayType    = "np.ndarray" , "[" , constexpr , [ "," , WS , constexpr ] , "]" ;

stmtlist       = { stmt | comment | NEWLINE } ;
stmt           = assign | ifstmt | forstmt | returnstmt ;
assign         = assignTarget , "=" , expr , NEWLINE ;                % 含下标左部由语义层报 E_COMPUTE_STATE
assignTarget   = NAME , { "[" , sliceOrIndex , "]" } ;
ifstmt         = "if" , expr , ":" , NEWLINE , INDENT , stmtlist , DEDENT ,
                 { "elif" , expr , ":" , NEWLINE , INDENT , stmtlist , DEDENT } ,
                 [ "else" , ":" , NEWLINE , INDENT , stmtlist , DEDENT ] ;
forstmt        = "for" , NAME , "in" , "range" , "(" , constexpr , ")" , ":" , NEWLINE ,
                 INDENT , stmtlist , DEDENT ;
returnstmt     = "return" , exprlist , NEWLINE ;
exprlist       = expr , { "," , WS , expr } ;

expr           = orTest ;
orTest         = andTest , { "or" , andTest } ;
andTest        = notTest , { "and" , notTest } ;
notTest        = "not" , notTest | comparison ;
comparison     = addExpr , { compOp , addExpr } ;                     % 链式比较报 E_BODY_SYNTAX
compOp         = "<" | "<=" | ">" | ">=" | "==" | "!=" ;
addExpr        = mulExpr , { ( "+" | "-" ) , mulExpr } ;
mulExpr        = unaryExpr , { ( "*" | "/" | "//" | "%" | "@" ) , unaryExpr } ;
unaryExpr      = ( "+" | "-" ) , unaryExpr | powerExpr ;
powerExpr      = postfix , [ "**" , unaryExpr ] ;                    % 右结合；** 高于一元负号
postfix        = atom , { "[" , sliceOrIndex , "]" | "." , "T" } ;
atom           = INT_LIT | FLOAT_LIT | "True" | "False"
               | listLiteral | callExpr
               | NAME
               | "(" , expr , ")" ;
listLiteral    = "[" , [ expr , { "," , WS , expr } ] , "]" ;         % 可嵌套；空列表禁止
dottedName     = NAME , { "." , NAME } ;                              % 仅白名单 np.* 可解析
callExpr       = dottedName , "(" , [ arglist ] , ")" ;
arglist        = arg , { "," , WS , arg } ;
arg            = expr | "(" , [ expr , { "," , WS , expr } ] , [ "," ] , ")" ;  % 元组参数仅白名单工厂开放
sliceOrIndex   = indexPart , { "," , WS , indexPart } ;
indexPart      = [ expr ] , [ ":" , [ expr ] ] ;                      % 支持 M[:,0]、M[1,:]、M[i,j]；空下标报 E_BODY_SYNTAX
constexpr      = constAdd ;
constAdd       = constMul , { ( "+" | "-" ) , constMul } ;
constMul       = constAtom , { ( "*" | "/" ) , constAtom } ;
constAtom      = INT_LIT | NAME | "(" , constexpr , ")" ;
```

**运算符优先级**（由高到低，同一行左结合，标注除外）：`postfix` → `**`（右结合，高于一元负号：`-2**2` = `-(2**2)`）→ 一元 `+ -` → `* / // % @` → `+ -` → 比较 → `not` → `and` → `or`。

- `listLiteral` 可为嵌套列表，`[[1,0],[0,1]]` 推导为 `mat[2,2]`，`[1,2,3]` 推导为 `vec[3]`；空列表禁止。
- `callExpr` 白名单：`T(x)` 显式类型转换、42 个注册算子、`np.array` / `np.zeros` / `np.ones` / `np.eye` / `np.sum` / `np.dot` / `np.all` / `np.any` / `sum` / `dot` / `all` / `any`。其余报 `E_BODY_OPERATOR`。`dottedName` 仅允许白名单中的 `np.*` 形式，其余 `.` 成员访问报 `E_BODY_SYNTAX`。`NAME "(" ... ")"` 为调用，`NAME "[" ... "]"` 为索引，二者无词法歧义。
- 元组参数形态仅对 `np.zeros((R,C))` / `np.zeros(N,)` / `np.ones(...)` 等白名单工厂开放，其余函数调用传 tuple 报 `E_BODY_SYNTAX`。
- **P2 与 P4 边界**：P2 的常量下标与切片仅接受编译期常量整数；运行期下标按 §3.1（R8）在 P2 报 `E_BODY_SYNTAX`，P4 开放定界循环 / 扁平槽位下标访问；`v[-1]` 负索引不开放（运行期负值按越界停机）。
- `constexpr` 允许 `N-1` 等编译期常量表达式，用于维度与循环上界求值。

### 4.3 支持的 NumPy 子集白名单

| 类别 | 支持形式 | 语义 |
|---|---|---|
| 构造 | `np.array([...])` / `[[...]]` | 定长数组字面量，形状由嵌套层次推导 |
| 工厂 | `np.zeros((R,C))`、`np.zeros(N,)`、`np.ones(...)`、`np.eye(N)` | 编译期常量展开；形状参数必须为编译期常量；元组参数按 §4.2 解析 |
| 运算 | `+ - * / // % **` 逐元素与标量广播；`@` 矩阵乘 | 按 §2.2 双向规范化广播；标量 `/` 开放（含 `2/3`），矩阵右除 `A / B` 禁用（报 `E_BODY_OPERATOR`）；`mat @ vec`、`mat @ mat` 合法；`vec @ vec` 因 `(N,1)@(N,1)` 报 `E_SHAPE`，点积须写 `np.dot(a,b)` 或 `a.T @ b` |
| 索引 | `v[0]`、`M[i,j]`、`M[i][j]` | 常量下标直接选中标量 local；运行期下标按 §3.1（P4） |
| 切片 | `v[0:2]`、`M[:,0]`、`M[1,:]` | 左闭右开，常量切片，按 R12 重新打包；运行期切片不开放 |
| 转置 | `M.T` | 编译期索引重排 |
| 归约 | `np.sum(v)`、`np.dot(a,b)`、`sum(v)`、`dot(a,b)`、`np.all(v)`、`np.any(v)`、`all(v)`、`any(v)` | 静态展开为标量表达式；`all`/`any` 返回标量 `bool`，输入约定见 §2.2 |

**不引入**：可变长度列表、原地元素赋值、负步长切片、动态 shape、`np.linalg`、跨精度隐式提升、任意 `np.*` 属性与函数、矩阵右除、链式比较。

### 4.4 示例

以下三段为**三个独立 `Compute` 块的函数体示例**；每个 `Compute.params.body` 仅含一个 `funcdef`（与 §5.4 一致）。

```python
# language = 'odepy'
import numpy as np

def clarke(i: vec[3, float64]) -> (alpha: float64, beta: float64):
    A = np.array([[2/3, -1/3, -1/3],
                  [0.0, 0.5773502691896258, -0.5773502691896258]])
    y = A @ i
    return y[0], y[1]
```
```python
# language = 'odepy'
import numpy as np

def rotate90(x: float64, y: float64) -> (rx: float64, ry: float64):
    R = np.array([[0.0, -1.0], [1.0, 0.0]])
    z = R @ np.array([x, y])
    return z[0], z[1]
```
```python
# language = 'odepy'
def vector_pi(e: vec[3, float64], x: vec[3, float64]) -> (u: vec[3, float64]):
    u = kp * e + x                      # kp 为 parameters 表中的自由常量（R24 自动推定）
    return u
```

---

## 5. `matlab-subset` 方言

### 5.1 词法与顶层结构

- 注释：`%` 至行尾；编译指令 `%#pragma overflow wrap|sat` 置于 `function` 之前。**`%#pragma const` 已废弃（R29）**，显式写出时若名字不在 `parameters` 或已在形参中则报 `E_BODY_SYNTAX`。
- 缩进仅影响可读性、不参与语法；规范示例统一 2 空格。
- 标识符、整数/浮点字面量与 `docs/09` 一致；布尔字面量 `true` / `false`；不引入字符串与元胞数组。
- **返回语义**：输出变量 `[o1, o2, ...]` 在函数体末尾的值即返回值，**不写 `return` 语句**；出现 `return` 报 `E_BODY_SYNTAX` 并提示「MATLAB 子集通过给输出变量赋值返回」。**所有输出变量在每条执行路径上必须静态确定赋值**，否则报 `E_BODY_SYNTAX`（V22）。

### 5.2 EBNF

```ebnf
program        = { directive | comment | NEWLINE } , funcdef , { comment | NEWLINE } , EOF ;
directive      = "%#pragma" , WS , "overflow" , WS , ( "wrap" | "sat" ) , NEWLINE ;
comment        = "%" , { CHAR } , NEWLINE ;
funcdef        = "function" , WS , [ "[" , outparam , { "," , WS , outparam } , "]" , "=" ]
                 , NAME , "(" , [ paramlist ] , ")" , NEWLINE ,
                 stmtlist , "end" , NEWLINE ;
paramlist      = param , { "," , WS , param } ;
param          = NAME , [ ":" , dtype ] ;
outparam       = NAME , [ ":" , dtype ] ;
dtype          = baseType | vecType | matType ;
baseType       = "bool" | "int8" | "int16" | "int32" | "uint8" | "uint16" | "uint32" | "float32" | "float64" ;
vecType        = "vec" , "[" , constexpr , [ "," , WS , baseType ] , "]" ;
matType        = "mat" , "[" , constexpr , "," , WS , constexpr , [ "," , WS , baseType ] , "]" ;

stmtlist       = { stmt | comment | NEWLINE } ;
stmt           = assign | ifstmt | forstmt ;
assign         = assignTarget , "=" , expr , ";" ;                   % 含下标左部由语义层报 E_COMPUTE_STATE
assignTarget   = NAME , { indexSuffix } ;
ifstmt         = "if" , expr , NEWLINE , stmtlist ,
                 { "elseif" , expr , NEWLINE , stmtlist } ,
                 [ "else" , NEWLINE , stmtlist ] , "end" , NEWLINE ;
forstmt        = "for" , NAME , "=" , constexpr , ":" , constexpr , NEWLINE ,
                 stmtlist , "end" , NEWLINE ;

expr           = orTest ;
orTest         = andTest , { "||" , andTest } ;
andTest        = notTest , { "&&" , notTest } ;
notTest        = "~" , notTest | comparison ;                        % 逻辑非，返回 bool
comparison     = addExpr , { compOp , addExpr } ;                    % 链式比较报 E_BODY_SYNTAX
compOp         = "<" | "<=" | ">" | ">=" | "==" | "~=" ;
addExpr        = mulExpr , { ( "+" | "-" ) , mulExpr } ;
mulExpr        = unaryExpr , { ( ".*" | "./" | ".^" | "*" | "/" ) , unaryExpr } ;  % 同级左结合，高于 + -
unaryExpr      = ( "+" | "-" ) , unaryExpr | powerExpr ;
powerExpr      = postfix , [ "^" , unaryExpr ] ;                     % 右结合；^ 高于一元负号
postfix        = ( callExpr | indexExpr | NAME | nonNameAtom ) , { indexSuffix | "'" } ;
callExpr       = NAME , "(" , [ arglist ] , ")" ;                    % NAME 为白名单函数
indexExpr      = NAME , indexSuffix ;                                % NAME 为已绑定数组变量
indexSuffix    = "(" , sliceOrIndex , ")" ;
nonNameAtom    = INT_LIT | FLOAT_LIT | "true" | "false" | matrixLiteral | "(" , expr , ")" ;
matrixLiteral  = "[" , row , { ";" , row } , "]" ;
row            = expr , { ( "," | WS ) , expr } ;
arglist        = expr , { "," , WS , expr } ;
sliceOrIndex   = indexPart , { "," , WS , indexPart } ;
indexPart      = ":" | expr , [ ":" , expr ] ;                       % 支持 v(i+1)、A(v(i)+1) 等嵌套动态下标
constexpr      = constAdd ;
constAdd       = constMul , { ( "+" | "-" ) , constMul } ;
constMul       = constAtom , { ( "*" | "/" ) , constAtom } ;
constAtom      = INT_LIT | NAME | "(" , constexpr , ")" ;
```

**`NAME "(" ... ")"` 消歧规则**（编译期符号表决定，消除 `callExpr` 与 `indexExpr` 歧义）：若 `NAME` 是当前作用域已绑定的数组变量或形参，则按 `indexExpr` 解析为索引；否则按 `callExpr` 解析并校验白名单；二者皆不满足报 `E_BODY_OPERATOR`。这与 MATLAB 本身「变量名优先于同名函数」的消歧一致。

**运算符优先级**（由高到低，同级左结合，标注除外）：`postfix` → `^`（右结合，高于一元负号：`-2^2` = `-(2^2)`）→ 一元 `+ -` → `* / .* ./ .^`（同级）→ `+ -` → 比较 → `~`（逻辑非）→ `&&` → `||`。

### 5.3 语义要点

1. **矩阵字面量**：`[1 0; 0 1]` 与 `[1, 0; 0, 1]` 等价；空格/逗号分隔同行元素，分号分行；按行主序存放，与 §2.3 一致。同行元素个数必须一致，否则报 `E_SHAPE`。
2. **运算符**：`*` 矩阵乘；`^` 方阵整数幂（P3）；`.*` `./` `.^` 逐元素；**标量×矩阵（含标量×向量）`kp * v` 与 `kp .* v` 均允许（R15）**，仅矩阵/向量之间的 `*` 为矩阵乘；标量间 `/` 为普通除法（开放，含 `2/3`），**矩阵右除 `A / B` 不开放**（改用逐元素 `./`），矩阵被除报 `E_BODY_OPERATOR`；`+ -` 按 §2.2 双向规范化广播；`vec * vec` 因 `(N,1)*(N,1)` 报 `E_SHAPE`，点积须写 `a' * b` 或 `dot(a,b)`，秩 1 外积写 `a * b'`。
3. **索引**：1-based，换算为 0-based 后按 §2.3 取偏移。`v(1)`、`M(2,3)`、`M(:,1)`、`M(1,:)`、`v(1:3)` 中 `1:3` 为**闭区间**（含两端），与 `odepy` 的 `0:3` 左闭右开不同；`M(2)` 按行切片处理（§2.4）。运行期下标按 §3.1（R8）在 P2 报 `E_BODY_SYNTAX`，P4 开放定界循环 / 扁平槽位下标访问；禁止 `end` 索引、负下标与越界下标。
4. **转置**：`M'` 编译期索引重排（实数场景下等价于共轭转置；复数类型不在支持范围）。标量后的 `'` 无意义，报 `E_BODY_OPERATOR`。
5. **控制流与常量（R16）**：P2 首版即与 `odepy` 能力对齐，完整包含 `if/elseif/else/end` 与 `for i = 1:N`。上界 `N` 为编译期常量：`N <= 16` 且展开语句数 ≤ 4096 时静态展开；否则标记 `TFor.mode = bounded` 并在 P4 发射为运行期定界循环（`i` 为 `int32` 运行期槽位，从 `1` 起；`N > MODEL_MAX_LOOP` 即 1024 报 `E_SHAPE_RANGE`；P2 阶段命中 bounded 条件报 `E_BODY_SYNTAX`「运行期定界循环将在 P4 开放」）。`~` 仅作逻辑非（返回 `bool`，用于 `if` 条件与 `~=` 比较），位取反使用注册算子，不重复定义一元 `~`。按 R24，函数体引用 `parameters` 的自由符号自动推定为编译期常量并内联；撞名报诊断。输出变量在每个执行路径均须确定性赋值，不写 `return`（§5.1）。
6. **白名单函数**：`zeros(R,C)`、`zeros(N,1)`、`ones(...)`、`eye(N)`、`sum(v)`、`dot(a,b)`、`all(v)`、`any(v)`、`mod(a,b)`、42 个注册算子的同名逐元素形式、`T(x)` 显式类型转换。其余报 `E_BODY_OPERATOR`。

### 5.4 示例

每个代码块为一个独立 `Compute` 块的函数体；`vector_pi` 的 `kp` 与 `odepy` 版统一为 `parameters` 中的自由常量（V15 交叉验证口径一致）。

```matlab
% language = 'matlab-subset'
function [alpha, beta] = clarke(i)
    A = [2/3, -1/3, -1/3; 0, 0.5773502691896258, -0.5773502691896258];
    y = A * i;
    alpha = y(1);
    beta = y(2);
end
```
```matlab
% language = 'matlab-subset'
function [u] = vector_pi(e, x)
    u = kp .* e + x;                % kp 为 parameters 表中的自由常量（R24 自动推定）
end
```
```matlab
% language = 'matlab-subset'
function [rx, ry] = rotate90(x, y)
    R = [0, -1; 1, 0];
    z = R * [x; y];
    rx = z(1);
    ry = z(2);
end
```

---

## 6. 禁止项与唯一诊断码表

| 触发条件 | 唯一诊断码 | 定向 `hint` 要点 |
|---|---|---|
| 可变长度列表 / 动态 shape / 元组参数传非工厂函数 / 空下标 / 链式比较 | `E_BODY_SYNTAX` | 指出允许的定长/常量形态 |
| 非法算子、白名单外函数、`dottedName` 非 `np.*`、矩阵右除、标量后 `'`、运行期下标与 bounded 循环命中 P2 阶段边界 | `E_BODY_OPERATOR` 或 `E_BODY_SYNTAX`（结构错用 `E_BODY_SYNTAX`，算子/白名单错用 `E_BODY_OPERATOR`） | 给出正确算子或说明 P4 开放 |
| 跨方言结构/关键字混写 | `E_BODY_SYNTAX` | 见 §1 定向提示；指明应切换的 `language` |
| 跨方言算子混写（`.*` / `@` 出现在错误方言） | `E_BODY_OPERATOR` | 见 §1 定向提示 |
| 原地元素赋值 `v[0] = ...` / `v(1) = ...` | `E_COMPUTE_STATE` | 「向量值不可变，请构造新变量」 |
| 跨精度隐式提升、已定型张量 dtype 不兼容、参数数组 dtype 与运算对象不匹配 | `E_TYPE_CONFLICT` | 「请用 `T(x)` 显式转换」 |
| 编译期常量下标越界、维度非正整数或越界 | `E_TYPE_RANGE` + `offset` | 给出合法下标/维度范围 |
| 形状不兼容、端口与连线形状冲突、单行↔单列自动转换、裸 `a @ b` / `a * b`（两向量）、数组条件用于 `if`、信号存储使用数组 | `E_SHAPE` + `offset` | 单行↔单列提示「请显式转置或调用 `dot`」；广播提示「图连线仅接受归一化等价类，须经 `Compute` 显式广播」 |
| 独立文件作用域 `static const` ROM 数组 | `E_GLOBAL_STATE` | 「常量数组须纳入 `ModelParams`」 |
| 向量信号驱动 `Enable` 子系统 | `E_ENABLE_TYPE`（R13；`validate.ts`/`expandSubsystems.ts` 新增拦截） | 「须先经 `Compute` 归约为标量 `bool`」 |
| 绝对资源上限超限（4096 信号 / 8192 ROM / 65536 总槽位 / 1024 循环上界） | `E_SHAPE_RANGE` + `offset` | 给出具体上限与分块/拆表建议 |
| 运行期下标越界静默钳位或返回 0 | 禁止（R11 / R28：`E_INDEX_OOB = 1` 故障码停机） | — |

所有诊断携带相对 `Compute.params.body` 的 `offset: { start, end }`，供前端高亮；**除 `E_SHAPE` 与 `E_SHAPE_RANGE` 为本次新增外，其余诊断码沿用既有集合**。

---

## 7. 数据层契约

- `Integrator.x0`、`UnitDelay.x0`、`Constant.value`、`ParameterDecl.value` 的 canonical 表达为行主序 JSON 数组：`[1,2,3]` → `vec[3]`；`[[1,0],[0,1]]` → `mat[2,2]`。
- **`SignalWrite` / `SignalRead` / `SignalStoreMeta` 严格保持标量（R10）**：禁止数组值、禁止 `SignalStoreMeta.shape`，避免长度不定与形状漂移；向量/矩阵信号须先经 `Compute` 降为标量再存储。
- 参数面板接受**定长 JSON 数组字面值**（元素可为数值或既有标量参数引用，不做表达式分析；R17 / R26；数组属「固定字面值」范畴，使 R25 数组全局常量可达）；后续增强方向（R21）为参数面板内的算术常量折叠、工厂函数、`const` 参数/符号引用及其任意组合，与 R24/R25 函数体内自由符号内联正交，均不纳入 P0–P3 范围。
- 向量/矩阵探针统一按行主序展平为 `name[0]`…`name[N-1]` 多列曲线（R18），`name` 为 `Observer` 的探针名/探针 id，不随方言变化；`x0` 推导形状与输入连线冲突报 `E_SHAPE` 并标出冲突两端（R20），不自动补零或截断；图连线仅做归一化等价类判定（R26）。
- 落盘 canonical 一律为 JSON 数组，`.odem` 序列化仅出现 `shape` 字符串与 JSON 数组，不出现方言标记。
- `dtype` 仍为元素标量类型，对全部元素生效；`ParameterDecl.shape` 可选，缺省由数组嵌套层次推导。

---

## 8. 验证与验收映射

| 用例 | 内容 | 对应 `docs/14` |
|---|---|---|
| 双前端交叉验证 | 同一算法（`clarke`、`rotate90`、向量 PI，`kp` 统一为自由常量）以 `odepy` 与 `matlab-subset` 各写一份，端口形状、状态布局、仿真帧、C99 输出逐位一致 | V15 |
| 外部参考 | `odepy` 对齐真实 Python + NumPy；`matlab-subset` 对齐 Octave/MATLAB（行主序映射）；容差 ≤ 2 ULP（`float64`）/ ≤ 4 ULP（`float32`），`TMatMul` 累加顺序固定、禁止重排与 FMA 收缩 | V08、V09 |
| 跨方言诊断 | `matlab-subset` 中写 `@`/`np.`/`def`，`odepy` 中写 `.*`/`v(1)`/`function` | V16、V25 |
| 语言级解释器 | `evaluateOdePy` 与 `evaluateMatlabProgram`（`packages/odepy/src/matlab/interp.ts`）均与编译链路在两套方言下结果一致 | P2 判据 |
| 动态索引与停机逐位一致 | 运行期下标在解释执行与 C99 定界循环路径下选中同一元素，越界故障码 `E_INDEX_OOB=1` 与停机步一致；含运行期下标模型入口返回 `int`，其余仍为 `void` | R8、R11、R28、V19 |
| 双向广播与点积/外积分辨 | `scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]` 通过；单行↔单列自动转换与裸 `a @ b` / `a * b`（两向量）报 `E_SHAPE`；点积与秩 1 外积结果可区分，对照 NumPy 时按 `a.T @ b` | R7、R30、V21 |
| 方言对等与返回语义 | 两套方言均支持 `if/elseif/else`、`for`、切片（行 `mat[1,C]` / 列 `vec[R]`）、`all`/`any`；MATLAB 输出变量赋值即返回且各路径须确定性赋值；`kp * v` 与 `kp .* v` 双写法等价；`k: const T` 不占端口 | R15、R16、R22、R29、R30、V22、V27 |
| 历史回归与形状规范化 | `python-subset` 与既有标量 `odepy` 模型逐字节不变；`dimension: n` → `vec[n]` 与唯一诊断码表通过单测 | V14、V26（P0 门禁） |

---

## 9. 文件索引

| 路径 | 用途 |
|---|---|
| `docs/14-向量与矩阵原生支持现状与规划.md` | 现状核查、架构裁决、阶段与验收用例 |
| `docs/09-ODEPy语言规范.md` | ODEPy v1 标量基线（P2 按本规范升版） |
| `docs/08-Compute条件分支已知问题与修复说明.md` | `TMux` 静态选支 / 投机求值语义 |
| `docs/12-项目保存格式LLM友好化规划.md` | `.odem` 字段白名单（§5 规范化等价判据） |
| `packages/odepy/src/{dispatch,lexer,parser,ast,header,types,lower,interp}.ts` | 方言分流与 `odepy` 前端 |
| `packages/odepy/src/matlab/*`（新增） | `matlab-subset` 前端与语言级解释器 `interp.ts` |
| `packages/compiler/src/body/*`、`packages/blockspecs/src/functions.ts` | 共用 `ShapeTable` / TExpr / 静态展开器；42 个逐元素标量注册算子 |
