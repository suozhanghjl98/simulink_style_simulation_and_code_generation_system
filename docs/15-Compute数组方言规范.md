# 15 Compute 数组方言规范（odepy / matlab-subset）

> **文档编号**：15  
> **编制时间**：2026-12-25（GMT+8）  
> **文档性质**：目标形态语法与类型契约；作为 P2 阶段编码输入，不含实现代码。  
> **依据**：`docs/14-向量与矩阵原生支持现状与规划.md` §4 / §7.1 已裁定事项 R1–R25；`docs/09-ODEPy语言规范.md` v1 标量基线；`docs/10-项目现状与规划输入.md` I1–I7 / C01–C10。  
> **关系**：`docs/09` 保留为 v1 历史基线，本规范定义其升版目标；`matlab-subset` 为新增方言。两者共用 `docs/14` §2 定义的 `ShapeSpec` 与 §4.3 定义的静态展开后端。

---

## 0. 裁决摘要

1. **Python 风格与 MATLAB 风格明确分离**，各自为完整、自洽、互斥的语法子集；**禁止跨方言混写**，由 `Compute.params.language` 唯一决定，不做自动推断。
2. `ComputeLanguage` 扩展为 `'python-subset' | 'odepy' | 'matlab-subset'`：`python-subset` 冻结为历史标量方言；`odepy` 承载 Python/NumPy 数组子集；`matlab-subset` 承载 MATLAB 数组子集。
3. 两套前端只共用**形状表（ShapeTable）+ 张量中间表示（TExpr/TStmt）+ 唯一静态展开器**，展开结果为既有标量 `IRExpr` / `IRStatement`，零新增 IR 类型。
4. 方言只存在于 `Compute.params.body`；块参数 `x0` / `value` 与 `.odem` 序列化只保留**行主序 JSON 数组**一种 canonical 表达。
5. 存储序统一**行主序**，显式偏离 MATLAB 原生列主序；两套方言的 `M(i,j)` / `M[i,j]` 均表示第 `i` 行第 `j` 列。
6. **双向规范化广播**：`scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]`；禁止单行矩阵与单列矩阵自动转换，以保留点积与秩 1 外积的语法可分辨性。静态展开每维 ≤ 16，动态索引与超规模循环交由 C 编译器优化；运行期下标越界报错/停机；`SignalWrite` / `SignalRead` / `SignalStoreMeta` 严格保持标量；向量使能继续禁止。

---

## 1. 语言分流与跨方言诊断

`packages/odepy/src/dispatch.ts` 按 `Compute.params.language` 唯一分流：

| `language` | 前端 | 数组能力 | 契约状态 |
|---|---|---|---|
| `python-subset` | 既有 `python-subset` 标量路径 | 无 | 冻结，逐字节不变 |
| `odepy` | `parseOdePyProgram`（升版） | `vec[N]` / `mat[R,C]` 端口与局部 | 由 v1 基线升版 |
| `matlab-subset` | `parseMatlabProgram`（新增） | `vec[N]` / `mat[R,C]` 端口与局部 | 新增 |

**定向诊断规则**（复用既有诊断码 `E_BODY_SYNTAX` / `E_BODY_OPERATOR`，附 `offset` 字符区间与 `hint` 文案）：

| 所在方言 | 命中内容 | 诊断提示 |
|---|---|---|
| `matlab-subset` | `@`、`np.`、`import numpy`、`def`、`elif`、`True`/`False`、0-based 下标形态 | 「MATLAB 风格请写 `*` / `zeros` / `function`；如需 NumPy 写法请将 `language` 改为 `odepy`」 |
| `odepy` | `.*`、`./`、`.^`、`v(1)`、`function`、`elseif`、`%` 注释、`end` | 「ODEPy 风格请写 `*` / `v[0]` / `def`；如需 MATLAB 写法请将 `language` 改为 `matlab-subset`」 |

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
  - `odepy`：`vec[N,T]` / `mat[R,C,T]`（复用 `header.ts` 既有解析）；允许 `np.ndarray[N]` / `np.ndarray[R,C]` 作为纯编译期别名。**数组字面量无目标类型上下文时，元素类型统一取 `defaultFloat`（R14，与既有标量规定一致，默认 `float64`）**；有目标类型注解或目标端口时按目标类型适配并做编译期范围检查。
  - `matlab-subset`：`vec[N,T]` / `mat[R,C,T]` 可选注解；未注解时由字面量与运算结果静态推导。
- `vec[N]` / `mat[R,C]` 可直接作为 Compute 函数的输入参数传入、作为局部变量参与运算，并作为返回元组条目传出（与 §4、§5 示例一致）。
- `parameters` 允许存放标量及 `vec[N]` / `mat[R,C]` 编译期常量（R25），可被函数体直接引用参与运算，不占输入端口与槽位；与 R10「信号存储严格标量」正交（参数表属编译期常量区，信号存储属运行期动态区）。
- **自由符号自动推定（R24）**：函数体中未声明为形参、但能在全局参数表 `parameters` 中查到的名字，自动推定为编译期常量并内联，无需 `const` 标注；若该名字与输入端口同名，报诊断要求改名，不静默优先取常量。函数体内局部赋值（如 `k = 0.5`）本身就是不可变局部常量，同样无需 `const`。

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
3. **禁止 `(N,1)` 与 `(1,M)` 在 N > 1 且 M > 1 时互相广播或自动转置**。因此点积与秩 1 外积必须显式区分：`odepy` 中 `np.dot(a, b)` / `a.T @ b` 得标量点积，`a @ b.T` 得外积；`matlab-subset` 中 `a' * b` 得点积，`a * b'` 得外积。裸 `a @ b`（`odepy`）或 `a * b`（`matlab-subset`）因 `(N,1)` 与 `(N,1)` 内维不匹配而报 `E_SHAPE`。
4. 其余不兼容形状报 `E_SHAPE`；禁止 MATLAB implicit expansion 与 NumPy 多维广播。

**类型与值规则**：

1. **禁止跨精度隐式提升**：运算两边元素类型必须相同；字面量按目标元素类型适配并做编译期范围检查；改变精度须显式转换 `T(x)`（MATLAB 侧 `int32(x)` / `float64(x)`）。
2. **编译期常量索引越界、维度非正整数、形状不兼容**报 `E_SHAPE` / `E_TYPE_RANGE`，携带 `offset`；**运行期下标越界**按 R11 触发运行期报错/停机标志，不静默钳位。
3. **值不可变**：向量/矩阵遵循 SSA，禁止原地元素赋值（`v[0] = ...` / `v(1) = ...`），违者报 `E_COMPUTE_STATE`。

### 2.3 存储序约定

所有 `vec[N]` 按 `0..N-1` 连续存放；`mat[R,C]` 按**行主序**存放在 `R*C` 个连续标量槽位，`M(i,j)` 的线性偏移为 `i * C + j`（两套方言的下标先换算为 0-based 再套用此式）。

> 与 MATLAB 原生列主序的差异是本规范的显式约定。原因：C99 静态数组与 `SolverState` 扁平槽位均为行主序，避免运行期转置与等价性比对歧义。外部列主序 ROM 数据需通过显式转置入口导入。

### 2.4 切片结果形状（R12）

| 切片形式 | 结果形状 | 说明 |
|---|---|---|
| `M(i, :)` / `M[i, :]` | `mat[1, C]` | 行切片保持单行矩阵，**不转为 `vec[C]`**，以维持 R7 的单行/单列可分辨性 |
| `M(:, j)` / `M[:, j]` | `vec[R]` | 列切片返回列向量（等价于 `mat[R,1]`） |
| `v(i:j)` / `v[i:j]` | `vec[j-i+1]`（MATLAB 闭区间） / `vec[j-i]`（ODEPy 左闭右开） | 向量切片始终返回向量 |

行、列切片返回类型不对称是 R7 的显式后果；需要行向量与列向量互转时必须显式转置。

---

## 3. 共用中间表示与静态展开

两套前端在解析与类型检查后，统一产出 `ShapeTable` 与张量中间表示，再由唯一 `StaticExpander` 降级：

```
TExpr := TScalar(IRExpr)
       | TLiteral(shape, dtype, flatValues)
       | TRef(name, shape, dtype)
       | TIndex(base, indices, shape)
       | TSlice(base, ranges, shape)
       | TTranspose(base)
       | TElemOp(op, lhs, rhs, shape, dtype)
       | TMatMul(lhs, rhs, shape, dtype)
       | TReduce(op, arg, shape)
       | TMux(cond, thenExpr, elseExpr, shape)

TStmt := TAssign(name, TExpr, shape, dtype)
       | TIf(cond, thenStmts, elseStmts)
       | TFor(index, from, to, step, bodyStmts)
       | TReturn(exprs)
```

展开规则：

| 中间节点 | 静态展开 |
|---|---|
| `TLiteral` / `TRef` | 分配 `size(shape)` 个标量 local，命名 `name__0, name__1, ...` |
| `TElemOp` | 生成 `size(shape)` 条标量运算；标量广播端复用同一标量 local |
| `TMatMul` | 展开为 `sum_k A[i,k] * B[k,j]` 的标量乘加序列，禁止重排与 FMA 收缩 |
| `TIndex` / `TSlice` | 常量下标直接选中对应标量 local；运行期下标走 R8 定界循环 / 扁平槽位下标访问，越界按 R11 报错停机；切片按 R12 结果形状重新打包 |
| `TTranspose` | 编译期索引重排，零运行期开销 |
| `TReduce` | 静态展开为标量表达式树；`all`/`any` 返回 `bool` |
| `TMux` | 按 `docs/08` 的静态选支 / `mux` 投机求值语义展开 |

### 3.1 小规模静态展开与定界循环分工（R8 / R9）

**不在编译期展开大维度与动态索引，交给 C 编译器优化**。系统已有对应基础设施：`runtime/codegen/c99.ts:672-682` 支持定界循环与编译期硬上界 `MODEL_MAX_LOOP` 的通用循环，`runtime/codegen/report.ts:80, 263-274` 的 I4/I7 不变式明确允许「定界循环/通用循环」且仅禁止未定界循环、`malloc` 与递归，`runtime/solver/interp.ts:127-134` 的 `LoopMeta` 已支持运行期上界与循环体指令。

| 情形 | 降级路径 | 理由 |
|---|---|---|
| 编译期常量下标、每维 ≤ 16 | 静态展开为标量 local 与标量 `IRStatement` | 零循环开销，与既有标量 IR / C99 模板完全一致 |
| 运行期下标（动态索引） | 扁平槽位 `v[base + idx]` 运行期访问；**越界时触发运行期报错/停机标志（R11）**，不静默钳位、不返回 0；解释执行与 C99 采用同一越界判定 | 不引入嵌套数组对象与动态内存，I1–I7 与逐位等价门禁不变；错误不被掩盖，C 编译器可自主选择跳转表、循环展开或向量化 |
| 维度 > 16 或大表（如 4D MTPA 约 4561 数） | const ROM 静态数组 + 定界循环（`MODEL_MAX_LOOP` 硬上界） | 避免编译期生成数万条标量语句，循环优化交给 C 编译器 |

**规模护栏**：静态展开每维 ≤ 16，单 `Compute` 静态展开 ≤ 4096 条标量语句，单模型总标量槽位 ≤ 65536；超限报 `E_SHAPE_RANGE` 并附字符区间，不崩溃、不生成超大代码。

---

## 4. `odepy` 方言：Python / NumPy 子集

### 4.1 与 `docs/09` 的继承与差异

继承 `docs/09` 全部标量语法与设计原则（Python 3 语法内核、4 空格缩进、`#` 注释、`#pragma overflow`、36 个注册算子、`if/elif/else`、`for i in range(N)`、显式类型与无隐式提升）。本规范对 v1 做三处 additive 扩展：

1. 端口与局部允许数组类型；允许单行 `import numpy as np`（仅语法糖，不执行真实导入，其余 import 报 `E_BODY_SYNTAX`）。
2. EBNF 增补数组字面量、下标、切片、属性 `.T`、`@` 矩阵乘、NumPy 工厂函数。
3. `parseOdePyHeader` 输出 `inputShapes` / `outputShapes`，供 `computePorts.ts` 派生端口。

### 4.2 EBNF 增补

```ebnf
program        = { pragma | numpy_import | comment | NEWLINE } , funcdef , { comment | NEWLINE } , EOF ;
numpy_import   = "import" , WS , "numpy" , WS , "as" , WS , "np" , NEWLINE ;
dtype          = baseType | vecType | matType | npArrayType ;
npArrayType    = "np.ndarray" , "[" , INT_LIT , [ "," , WS , INT_LIT ] , "]" ;

atom           = INT_LIT | FLOAT_LIT | "True" | "False"
               | listLiteral | callExpr
               | NAME , { "[" , sliceOrIndex , "]" } , [ "." , "T" ]
               | "(" , expr , ")" ;
listLiteral    = "[" , [ expr , { "," , WS , expr } ] , "]" ;
callExpr       = NAME , "(" , [ arglist ] , ")" ;
sliceOrIndex   = expr , [ ":" , [ expr ] ] ;
mulExpr        = unaryExpr , { ( "*" | "/" | "//" | "%" | "@" ) , unaryExpr } ;
```

- `listLiteral` 可为嵌套列表，`[[1,0],[0,1]]` 推导为 `mat[2,2]`，`[1,2,3]` 推导为 `vec[3]`；空列表禁止。
- `NAME "(" arglist ")"` 白名单：显式类型转换 `T(x)`、36 个注册算子、`np.array` / `np.zeros` / `np.ones` / `np.eye` / `np.sum` / `np.dot` / `sum` / `dot`。其余报 `E_BODY_OPERATOR`。
- P2 的下标与切片仅接受编译期常量整数；运行期下标按 §3.1（R8）走定界循环 / 扁平槽位下标访问，不静态展开 `mux` 链；`v[-1]` 负索引不开放。

### 4.3 支持的 NumPy 子集白名单

| 类别 | 支持形式 | 语义 |
|---|---|---|
| 构造 | `np.array([...])` / `[[...]]` | 定长数组字面量，形状由嵌套层次推导 |
| 工厂 | `np.zeros((R,C))`、`np.zeros(N,)`、`np.ones(...)`、`np.eye(N)` | 编译期常量展开；形状参数必须为编译期常量 |
| 运算 | `+ - * / // % **` 逐元素与标量广播；`@` 矩阵乘 | 按 §2.2 双向规范化广播；`mat @ vec`、`mat @ mat` 合法；`vec @ vec` 因 `(N,1)@(N,1)` 报 `E_SHAPE`，点积须写 `np.dot(a,b)` 或 `a.T @ b` |
| 索引 | `v[0]`、`M[i,j]`、`M[i][j]` | 编译期常量索引，直接选中标量 local |
| 切片 | `v[0:2]`、`M[:,0]`、`M[1,:]` | 左闭右开，常量切片，重新打包 |
| 转置 | `M.T` | 编译期索引重排 |
| 归约 | `np.sum(v)`、`np.dot(a,b)`、`sum(v)`、`dot(a,b)` | 静态展开为标量表达式 |

**不引入**：可变长度列表、原地元素赋值、负步长切片、动态 shape、`np.linalg`、跨精度隐式提升、任意 `np.*` 属性与函数。

### 4.4 示例

```python
# language = 'odepy'
import numpy as np

def clarke(i: vec[3, float64]) -> (alpha: float64, beta: float64):
    A = np.array([[2.0/3.0, -1.0/3.0, -1.0/3.0],
                  [0.0, 0.5773502691896258, -0.5773502691896258]])
    y = A @ i
    return y[0], y[1]

def rotate90(x: float64, y: float64) -> (rx: float64, ry: float64):
    R = np.array([[0.0, -1.0], [1.0, 0.0]])
    z = R @ np.array([x, y])
    return z[0], z[1]

def vector_pi(e: vec[3, float64], x: vec[3, float64], kp: const float64) -> (u: vec[3, float64]):
    u = kp * e + x
    return u
```

---

## 5. `matlab-subset` 方言

### 5.1 词法与顶层结构

- 注释：`%` 至行尾；编译指令 `%#pragma overflow wrap|sat`、`%#pragma const <name>, ...` 置于 `function` 之前。
- 缩进仅影响可读性、不参与语法；规范示例统一 2 空格。
- 标识符、整数/浮点字面量与 `docs/09` 一致；布尔字面量 `true` / `false`；不引入字符串与元胞数组。

### 5.2 EBNF

```ebnf
program        = { directive | comment | NEWLINE } , funcdef , { comment | NEWLINE } , EOF ;
directive      = "%#pragma" , WS , ( "overflow" , WS , ( "wrap" | "sat" )
                                   | "const" , WS , NAME , { "," , WS , NAME } ) , NEWLINE ;
funcdef        = "function" , WS , [ "[" , outparam , { "," , WS , outparam } , "]" , "=" ]
                 , NAME , "(" , [ paramlist ] , ")" , NEWLINE ,
                 stmtlist , "end" , NEWLINE ;
paramlist      = param , { "," , WS , param } ;
param          = NAME , [ ":" , vecType | matType ] ;
outparam       = NAME , [ ":" , vecType | matType ] ;

stmtlist       = { stmt , NEWLINE } ;
stmt           = assign | ifstmt | forstmt | returnstmt ;
assign         = NAME , "=" , expr , ";" ;
ifstmt         = "if" , expr , NEWLINE , stmtlist ,
                 { "elseif" , expr , NEWLINE , stmtlist } ,
                 [ "else" , NEWLINE , stmtlist ] , "end" , NEWLINE ;
forstmt        = "for" , NAME , "=" , constexpr , ":" , constexpr , NEWLINE ,
                 stmtlist , "end" , NEWLINE ;
returnstmt     = "return" , NEWLINE ;

expr           = orTest ;
orTest         = andTest , { "||" , andTest } ;
andTest        = notTest , { "&&" , notTest } ;
notTest        = "~" , notTest | comparison ;
comparison     = elemOp , { compOp , elemOp } ;
compOp         = "<" | "<=" | ">" | ">=" | "==" | "~=" ;
elemOp         = addExpr , { ( ".*" | "./" | ".^" ) , addExpr } ;
addExpr        = mulExpr , { ( "+" | "-" ) , mulExpr } ;
mulExpr        = unaryExpr , { ( "*" | "/" | "^" ) , unaryExpr } ;
unaryExpr      = ( "+" | "-" | "~" ) , unaryExpr | postfix ;
postfix        = atom , { "(" , arglist , ")" | "[" , sliceOrIndex , "]" | "'" } ;
atom           = INT_LIT | FLOAT_LIT | "true" | "false" | NAME
               | matrixLiteral | "(" , expr , ")" ;
matrixLiteral  = "[" , row , { ";" , row } , "]" ;
row            = expr , { ( "," | WS ) , expr } ;
sliceOrIndex   = indexPart , { "," , indexPart } ;
indexPart      = ":" | constexpr , [ ":" , constexpr ] ;
constexpr      = INT_LIT | NAME ;
```

### 5.3 语义要点

1. **矩阵字面量**：`[1 0; 0 1]` 与 `[1, 0; 0, 1]` 等价；空格/逗号分隔同行元素，分号分行；按行主序存放，与 §2.3 一致。同行元素个数必须一致，否则报 `E_SHAPE`。
2. **运算符**：`*` 矩阵乘、`^` 方阵整数幂（P3）；`.*` `./` `.^` 逐元素；**标量×矩阵（含标量×向量）`kp * v` 与 `kp .* v` 均允许（R15，符合 MATLAB 原生语义）**，仅矩阵/向量之间的 `*` 为矩阵乘；`+ -` 按 §2.2 双向规范化广播；`vec * vec` 因 `(N,1)*(N,1)` 报 `E_SHAPE`，点积须写 `a' * b` 或 `dot(a,b)`，秩 1 外积写 `a * b'`；`/` 为矩阵右除在 P2 **不开放**，改用逐元素 `./` 或显式逆（P3 评估）。
3. **索引**：1-based，换算为 0-based 后按 §2.3 取偏移。`v(1)`、`M(2,3)`、`M(:,1)`、`M(1,:)`、`v(1:3)` 中 `1:3` 为**闭区间**（含两端），与 `odepy` 的 `0:3` 左闭右开不同。运行期下标按 §3.1（R8）走定界循环 / 扁平槽位下标访问；禁止 `end` 索引、负下标与越界下标。
4. **转置**：`M'` 编译期索引重排（实数场景下等价于共轭转置；复数类型不在支持范围）。
5. **控制流与常量（R16）**：P2 首版即与 `odepy` 能力对齐，完整包含 `if/elseif/else/end` 与 `for i = 1:N`（编译期静态展开，循环上界为编译期常量，`0 <= N <= MAX_UNROLLED_LOOP`）；`%#pragma const k` 为可选显式声明；按 R24，函数体引用 `parameters` 的自由符号会自动推定为编译期常量并内联，无需该 pragma。每个执行路径以 `return` 结束，输出个数与函数头 `[o1, o2, ...]` 一致。
6. **白名单函数**：`zeros(R,C)`、`zeros(N,1)`、`ones(...)`、`eye(N)`、`sum(v)`、`dot(a,b)`、`all(v)`、`any(v)`、36 个注册算子的同名逐元素形式、`T(x)` 显式类型转换。其余报 `E_BODY_OPERATOR`。

### 5.4 示例

```matlab
% language = 'matlab-subset'
%#pragma const kp
function [alpha, beta] = clarke(i)
    A = [2/3, -1/3, -1/3; 0, 0.5773502691896258, -0.5773502691896258];
    y = A * i;
    alpha = y(1);
    beta = y(2);
end
```
```matlab
% language = 'matlab-subset'
function [u] = vector_pi(e, x, kp)
    u = kp .* e + x;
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

## 6. 禁止项与诊断映射

| 禁止项 | 两套方言一致的处理 |
|---|---|
| 可变长度列表 / 动态 shape / 运行期 `malloc` | `E_BODY_SYNTAX` / `E_SHAPE_RANGE` |
| 原地元素赋值 `v[0] = ...` / `v(1) = ...` | `E_COMPUTE_STATE` |
| 跨精度隐式提升、任意广播 | `E_TYPE_CONFLICT` / `E_SHAPE` |
| 越界索引、非法维度、端口与连线形状冲突 | `E_TYPE_RANGE` / `E_SHAPE` |
| 跨方言语法混写 | `E_BODY_SYNTAX` / `E_BODY_OPERATOR` + 定向 `hint`（§1） |
| `SignalWrite` / `SignalRead` / `SignalStoreMeta` 使用 `vec` / `mat` | `E_SHAPE`（R10：信号存储严格标量） |
| 单行矩阵与单列矩阵自动转换或广播 | `E_SHAPE`（R7：须显式转置或调用 `dot`） |
| 运行期下标越界静默钳位或返回 0 | 禁止（R11：报错/停机标志） |
| 向量信号驱动 `Enable` 子系统 | `E_ENABLE_TYPE`（R13：维持 `docs/13` 现状，须先经 `Compute` 归约为标量 `bool`） |
| 展开规模超限 | `E_SHAPE_RANGE` + `offset` |

所有诊断携带相对 `Compute.params.body` 的 `offset: { start, end }`，供前端高亮；既有诊断码集合不变。

---

## 7. 数据层契约

- `Integrator.x0`、`UnitDelay.x0`、`Constant.value`、`ParameterDecl.value` 的 canonical 表达为行主序 JSON 数组：`[1,2,3]` → `vec[3]`；`[[1,0],[0,1]]` → `mat[2,2]`。
- **`SignalWrite` / `SignalRead` / `SignalStoreMeta` 严格保持标量（R10）**：禁止数组值、禁止 `SignalStoreMeta.shape`，避免长度不定与形状漂移；向量/矩阵信号须先经 `Compute` 降为标量再存储。
- 参数面板当前（R17）**仅允许输入固定字面值**，不做表达式分析；后续增强方向（R21）为算术常量折叠、工厂函数、`const` 参数/符号引用，以及三者任意组合的运算结果，均不纳入 P0–P3 范围。
- 向量/矩阵探针统一按行主序展平为 `name[0]`…`name[N-1]` 多列曲线（R18），不随方言变化；`x0` 推导形状与输入连线冲突报 `E_SHAPE` 并标出冲突两端（R20），不自动补零或截断。
- 参数面板的文本输入形式（JSON 数组或 MATLAB `[1 0; 0 1]` 记法）尚未裁定；无论形式如何，落盘 canonical 一律为 JSON 数组，`.odem` 序列化仅出现 `shape` 字符串与 JSON 数组，不出现方言标记。
- `dtype` 仍为元素标量类型，对全部元素生效。

---

## 8. 验证与验收映射

| 用例 | 内容 | 对应 `docs/14` |
|---|---|---|
| 双前端交叉验证 | 同一算法（`clarke`、`rotate90`、向量 PI）以 `odepy` 与 `matlab-subset` 各写一份，端口形状、状态布局、仿真帧、C99 输出逐位一致 | V15 |
| 外部参考 | `odepy` 对齐真实 Python + NumPy；`matlab-subset` 对齐 Octave/MATLAB（行主序映射） | V08、V09 |
| 跨方言诊断 | `matlab-subset` 中写 `@`/`np.`/`def`，`odepy` 中写 `.*`/`v(1)`/`function` | V16 |
| 语言级解释器 | `evaluateOdePy` 与编译链路在两套方言下结果一致 | P2 判据 |
| 动态索引逐位一致 | 运行期下标在解释执行与 C99 定界循环路径下选中同一元素，越界报错/停机语义一致 | R8、R11 |
| 双向广播与点积/外积分辨 | `scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]` 通过；单行↔单列自动转换报 `E_SHAPE`；点积与秩 1 外积结果可区分 | R7 |
| 历史回归 | `python-subset` 与既有标量 `odepy` 模型逐字节不变 | V14 |

---

## 9. 文件索引

| 路径 | 用途 |
|---|---|
| `docs/14-向量与矩阵原生支持现状与规划.md` | 现状核查、架构裁决、阶段与验收用例 |
| `docs/09-ODEPy语言规范.md` | ODEPy v1 标量基线（P2 按本规范升版） |
| `docs/08-Compute条件分支已知问题与修复说明.md` | `TMux` 静态选支 / 投机求值语义 |
| `docs/12-项目保存格式LLM友好化规划.md` | `.odem` 字段白名单与规范化等价判据 |
| `packages/odepy/src/{dispatch,lexer,parser,ast,header,types,lower,interp}.ts` | 方言分流与 `odepy` 前端 |
| `packages/odepy/src/matlab/*`（新增） | `matlab-subset` 前端 |
| `packages/compiler/src/body/*` | 共用 `ShapeTable` / TExpr / 静态展开器或由其消费 |
