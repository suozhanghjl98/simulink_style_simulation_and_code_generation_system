# 09 ODEPy 语言规范（v1）

**定位**：ODEPy 是面向 `Compute` 函数体的确定性、显式类型化脚本方言，用于在不引入状态、副作用与平台差异的前提下，把 Python 风格的 control/data flow 精确映射为标量 IR 与 C99 代码。本文是学习与实现的完整契约，覆盖词法、语法、类型、运算、数值映射、诊断与阶段 4 扩展。

**适用契约**：`ComputeLanguage = 'python-subset' | 'odepy'`，缺省 `'python-subset'`。`Compute.params.language` 为可选字段，`Compute.params.body` 仍必填，`COMPUTE_SPEC.params.additionalProperties: false` 保持不变。未显式给出 `language` 时沿用既有 `python-subset` 行为，所有历史模型、测试断言与编译产物不受影响。ODEPy 由 `language: 'odepy'` 显式启用。

## 1. 设计原则

1. **Python 3 语法内核**：词法、缩进块、语句形态与表达式优先级遵循 Python 3；合法 ODEPy 程序的核心语句/表达式可被 Python 3 解析。注解位置采用两个纯编译期端口声明约定（`k: const T` 与命名返回元组 `(o: T, ...)`），它们只用于端口与常量派生，不产生运行期对象。
2. **确定性优先**：同一 `params.body` 与同一全局常量表在任何平台、任何求解器下产生同一数值结果；禁止隐式时间访问、随机数、I/O、可变全局状态与依赖求值顺序的副作用。
3. **显式类型与无隐式提升**：端口与局部变量类型由注解或首次赋值唯一确定；同类型运算，禁止跨精度隐式提升；字面量按目标类型适配并做编译期范围检查；需要改变精度时必须写显式类型转换。
4. **与现有内核同构**：无状态纯函数；分支按 `if/else` 静态选支或 `mux` 投机求值降级，非短路求值；优先复用 `packages/blockspecs/src/functions.ts` 中 36 个注册算子与 `applyCodegenTemplate` 出口。
5. **C99 可复现**：浮点按 IEEE-754 binary64 计算，编译开关固定 `-ffp-contract=off` 并禁 `fast-math`；禁止收缩、重排与代数化简；每次赋值/存储按声明类型舍入。
6. **诊断可定位**：所有函数体诊断复用现有诊断码，并携带 `offset: { start, end }` 字符区间（相对 `params.body` 字符串），供编辑器高亮定位。

## 2. 顶层结构与端口派生

### 2.1 函数头

```
def name(p: T, ..., k: const T) -> (o: T, ...):
```

- `name` 为函数名，仅用于诊断展示，不进入端口名。
- 不带 `const` 的模型参数即输入端口，端口名与参数名一致，类型为注解 `T`。
- 带 `const T` 的参数为编译期内联常量：不占输入端口，不接受信号连线，取值必须来自编译期常量（全局参数、子模块局部参数或常量表），并在编译期内联为字面量。
- 返回注解 `(o: T, ...)` 声明输出端口的名称与类型；返回元组中的条目个数即输出端口个数，每个 `return` 必须提供相同个数的表达式，并按位置与声明类型逐项检查。
- 函数体顶层只允许一个 `def`；允许 `#pragma` 与注释出现在 `def` 之前。

### 2.2 pragma

`#pragma overflow wrap|sat` 在 `def` 之前声明函数体的整数溢出策略：

- `wrap`（缺省）：无符号整数按 `2^N` 取模；有符号整数按二进制补码回绕（实现定义行为在 C99 侧由显式无符号运算规范化，不依赖编译器有符号溢出行为）。
- `sat`：整数运算与整数到整数转换结果钳位到目标类型 `[min, max]`。
- 策略只作用于整数类型与整数转换；浮点不采用 `wrap`/`sat`，越界遵循 IEEE-754（溢出为 `±Inf`，非法运算产生 `NaN`）。
- 同一函数体至多一条 `#pragma overflow`；重复、冲突或未知 pragma 报 `E_BODY_SYNTAX`。

### 2.3 语句与作用域

- 缩进统一为 4 个空格；禁止 Tab 混用，缩进错误报 `E_BODY_SYNTAX`。
- 局部赋值 `x = expr` 或 `x: T = expr`：可选类型注解；省略时类型由首次赋值的表达式类型确定。同一局部变量在作用域内类型固定，重复赋值不同类型报 `E_TYPE_CONFLICT`。
- 局部变量不得与输入端口、`const` 参数或循环索引重名；使用前必须已确定赋值（definite assignment），否则报 `E_BODY_SYNTAX`。
- `if / elif / else`：条件表达式必须为 `bool`；每个分支是缩进语句块；分支内对局部变量的赋值按 SSA/`mux` 语义合并，未赋值路径回退到进入分支前的值。
- `for i in range(N)`：`N` 必须是编译期常量正整数（字面量、`const` 参数或编译期常量标识符），且 `0 <= N <= MAX_UNROLLED_LOOP`（4096）；编译期静态展开，`i` 为 `int32` 只读索引，作用域限于循环体。
- `return e1, e2, ...`：每个执行路径必须显式 `return`，个数与输出端口数一致；`return` 之后不得有可达语句。

## 3. 完整 EBNF

以下 EBNF 使用 `"..."` 表示终结符，`[...]` 表示可选，`{...}` 表示零次或多次，`|` 表示选择；`WS` 为空格，缩进由 `INDENT` / `DEDENT` 词法事件表示。

```ebnf
program        = { pragma | comment | NEWLINE } , funcdef , { comment | NEWLINE } , EOF ;
pragma         = "#pragma" , WS , "overflow" , WS , ( "wrap" | "sat" ) ,
                 [ WS , comment ] , NEWLINE ;
comment        = "#" , { character-except-NEWLINE } ;

funcdef        = "def" , WS , NAME , "(" , [ paramlist ] , ")" , "->" ,
                 "(" , outparam , { "," , WS , outparam } , ")" , ":" , NEWLINE ,
                 INDENT , stmtlist , DEDENT ;
paramlist      = param , { "," , WS , param } ;
param          = NAME , ":" , [ "const" , WS ] , dtype ;
outparam       = NAME , ":" , dtype ;

dtype          = baseType | vecType | matType ;
baseType       = "bool" | "int8" | "int16" | "int32" | "uint8" | "uint16" |
                 "uint32" | "float32" | "float64" ;
vecType        = "vec" , "[" , INT_LIT , "," , WS , baseType , "]" ;
matType        = "mat" , "[" , INT_LIT , "," , WS , INT_LIT , "," , WS , baseType , "]" ;

stmtlist       = { stmt , NEWLINE } ;
stmt           = assign | ifstmt | forstmt | returnstmt ;
assign         = NAME , [ ":" , dtype ] , "=" , expr ;
ifstmt         = "if" , expr , ":" , NEWLINE , INDENT , stmtlist , DEDENT ,
                 { "elif" , expr , ":" , NEWLINE , INDENT , stmtlist , DEDENT } ,
                 [ "else" , ":" , NEWLINE , INDENT , stmtlist , DEDENT ] ;
forstmt        = "for" , NAME , "in" , "range" , "(" , constexpr , ")" , ":" ,
                 NEWLINE , INDENT , stmtlist , DEDENT ;
returnstmt     = "return" , expr , { "," , WS , expr } ;
constexpr      = INT_LIT | NAME ;

expr           = orTest ;
orTest         = andTest , { "or" , andTest } ;
andTest        = notTest , { "and" , notTest } ;
notTest        = "not" , notTest | comparison ;
comparison     = bitwiseOr , { compOp , bitwiseOr } ;
compOp         = "<" | "<=" | ">" | ">=" | "==" | "!=" ;
bitwiseOr      = bitwiseXor , { "|" , bitwiseXor } ;
bitwiseXor     = bitwiseAnd , { "^" , bitwiseAnd } ;
bitwiseAnd     = shiftExpr , { "&" , shiftExpr } ;
shiftExpr      = addExpr , { ( "<<" | ">>" ) , addExpr } ;
addExpr        = mulExpr , { ( "+" | "-" ) , mulExpr } ;
mulExpr        = unaryExpr , { ( "*" | "/" | "//" | "%" | "@" ) , unaryExpr } ;
unaryExpr      = ( "+" | "-" | "~" ) , unaryExpr | power ;
power          = atom , [ "**" , unaryExpr ] ;
atom           = INT_LIT | FLOAT_LIT | "True" | "False"
               | NAME , [ "(" , [ arglist ] , ")" ] , { "[" , expr , "]" }
               | "(" , expr , ")" ;
arglist        = expr , { "," , WS , expr } ;

NAME           = letter , { letter | digit | "_" } ;
INT_LIT        = digit , { digit } ;
FLOAT_LIT      = digit , { digit } , "." , [ digit , { digit } ] , [ exponent ] ;
exponent       = ( "e" | "E" ) , [ "+" | "-" ] , digit , { digit } ;
letter         = "A".."Z" | "a".."z" | "_" ;
digit          = "0".."9" ;
EOF            = end-of-body-text ;
```

非终结符约定：

- `NAME` 不得以数字开头，且不得为保留字（`def`、`return`、`if`、`elif`、`else`、`for`、`in`、`range`、`and`、`or`、`not`、`const`、`True`、`False`、`vec`、`mat`、`pragma`）。
- `NAME "(" arglist ")"` 仅允许三类调用：显式类型转换 `T(x)`、36 个注册算子同名函数、阶段 4 的 `vec[N](...)` / `mat[N,M,T](...)` 构造器；其余一律报 `E_BODY_OPERATOR`。
- `atom "[" expr "]"` 仅用于阶段 4 的 `vec`/`mat` 局部值索引，索引必须是编译期常量整数；端口始终为标量。
- `@` 在 v1 语法中保留，出现即报 `E_BODY_OPERATOR`；阶段 4 仅允许用于 `mat`/`vec` 局部值的矩阵乘。

## 4. 运算符优先级与结合性

按优先级从高到低排列；同优先级按结合性分组，所有运算均为非短路求值。

| 优先级 | 运算符 | 类别 | 结合性 | 说明 |
|---|---|---|---|---|
| 1 | `(...)`、`[...]`、`f(...)` | 分组、索引、调用 | 左 | 最高优先级；索引仅阶段 4 局部值 |
| 2 | `**` | 幂 | 右 | `2 ** 3 ** 2 = 2 ** (3 ** 2)`；`-2 ** 2 = -(2 ** 2)` |
| 3 | `+x`、`-x`、`~x` | 一元正/负/按位取反 | 右 | 低于 `**`；`~` 仅整型 |
| 4 | `*`、`/`、`//`、`%`、`@` | 乘除与矩阵乘 | 左 | `/` 仅浮点；`//`、`%` 为 Python 地板语义；`@` 预留 |
| 5 | `+`、`-` | 加减 | 左 | 同类型运算 |
| 6 | `<<`、`>>` | 移位 | 左 | 仅整型；移位量非负且小于位宽 |
| 7 | `&` | 按位与 | 左 | 仅整型 |
| 8 | `^` | 按位异或 | 左 | **非幂**；幂必须写 `**` |
| 9 | `\|` | 按位或 | 左 | 仅整型 |
| 10 | `<`、`<=`、`>`、`>=`、`==`、`!=` | 比较（可链式） | 链式 | `a < b <= c` 等价于 `(a < b) and (b <= c)`，各操作数仅求值一次 |
| 11 | `not` | 逻辑非 | 右 | 前缀；操作数须为 `bool` |
| 12 | `and` | 逻辑与 | 左 | 非短路；两侧始终求值 |
| 13 | `or` | 逻辑或 | 左 | 非短路；两侧始终求值 |

**非短路求值**：`and` / `or` / 链式比较 / `if` 条件及 `mux` 降级均对所有操作数求值，再按结果与条件选择输出。这与 `mux(sel, a, b)` 的投机求值一致；未选中分支中的除零、开方负数可能计算出 `Inf`/`NaN` 但不被选中输出。ODEPy 无副作用，故该语义不影响最终结果。

## 5. 类型规则表

### 5.1 标量类型集合

| 类型 | 类别 | 位宽 | 取值范围 | C99 类型 |
|---|---|---|---|---|
| `bool` | 布尔 | 1 | `{0, 1}` | `bool`（`<stdbool.h>`） |
| `int8` | 有符号整数 | 8 | `[-128, 127]` | `int8_t` |
| `int16` | 有符号整数 | 16 | `[-32768, 32767]` | `int16_t` |
| `int32` | 有符号整数 | 32 | `[-2147483648, 2147483647]` | `int32_t` |
| `uint8` | 无符号整数 | 8 | `[0, 255]` | `uint8_t` |
| `uint16` | 无符号整数 | 16 | `[0, 65535]` | `uint16_t` |
| `uint32` | 无符号整数 | 32 | `[0, 4294967295]` | `uint32_t` |
| `float32` | 浮点 | 32 | IEEE-754 binary32 | `float` |
| `float64` | 浮点 | 64 | IEEE-754 binary64 | `double` |

阶段 4 预留 `vec[N, T]`（长度 `N` 的定长向量）与 `mat[N, M, T]`（`N×M` 行主序矩阵），其中 `T` 为上表标量类型；`N, M` 为编译期正整数常量。v1 端口仍为标量，`vec`/`mat` 只作为函数体内局部定长值并在编译期静态展开为标量 IR。

### 5.2 类型推导与运算规则

记 `T` 为任一标量类型，`I` 为整型，`F` 为浮点类型（`float32`/`float64`），`B` 为 `bool`。

| 表达式 | 操作数类型要求 | 结果类型 | 语义与约束 |
|---|---|---|---|
| 字面量 `True`/`False` | 无 | `bool` | 映射为 `1`/`0` |
| 整数字面量 | 按目标类型适配 | 目标类型 `T` | 编译期范围检查，越界报 `E_TYPE_RANGE`；无上下文时默认 `int32` |
| 浮点字面量 | 按目标类型适配 | 目标类型 `F` | `float32` 按就近偶数舍入；超出有限范围报 `E_TYPE_RANGE` |
| `+`、`-`、`*`、`//`、`%`、`**` | 两侧同为 `T`（`I` 或 `F`） | `T` | 禁隐式跨精度提升；`//` 为 `floor(a/b)`，`%` 为 `a - b*floor(a/b)`（符号随除数）；整数 `**` 负指数报 `E_TYPE_RANGE` |
| `/` | 两侧同为 `F` | `F` | 浮点真除；整数需先显式 `float32(x)`/`float64(x)` |
| 一元 `+`、`-` | `T`（`I` 或 `F`） | `T` | `bool` 不允许 |
| `&`、`\|`、`^`、`~`、`<<`、`>>` | 两侧同为 `I`（`~` 为单目） | `I` | `^` 为按位异或；移位量为非负编译期或同类型整型且 `<` 目标位宽，否则 `E_TYPE_RANGE` |
| `<`、`<=`、`>`、`>=`、`==`、`!=` | 两侧同为 `T` | `bool` | 链式比较按 `and` 合并，中间操作数仅求值一次 |
| `not` | `bool` | `bool` | 真值取反；无数值真值隐式转换 |
| `and`、`or` | `bool`, `bool` | `bool` | 两侧均求值；结果为布尔而非操作数 |
| `if` / `elif` 条件 | `bool` | 无 | 非 `bool` 报 `E_TYPE_CONFLICT` |
| `T(x)` 显式转换 | 任意标量 | `T` | 见 5.3 |
| `min`、`max`、`sat`、`clamp`、`sin`、`cos`、`tan`、`atan`、`atan2`、`sqrt`、`abs`、`exp`、`log`、`tanh`、`sign`、`mux`、`demux`、`gain`、`identity` | 按 36 个注册算子签名并匹配 ODEPy 类型 | 同注册签名 | 参数类型须一致或可适配字面量；混用精度报 `E_TYPE_CONFLICT` |
| `return e1, ..., ek` | 与返回注解逐个同类型 | 输出端口类型 | 个数不符报 `E_BODY_SYNTAX`，类型不符报 `E_TYPE_CONFLICT` |

**字面量适配**：字面量没有独立类型，按所处表达式的目标类型（变量注解、端口类型、比较/运算另一侧类型、转换目标类型）适配并做范围检查；同一表达式中若两侧为不同声明类型，不做隐式提升，报 `E_TYPE_CONFLICT`。

### 5.3 显式类型转换规则

| 转换方向 | 规则 | 溢出策略 |
|---|---|---|
| 任意标量 → `bool` | `x != 0` 为 `True`，否则 `False`；`NaN != 0` 为 `True` | 无溢出 |
| `bool` → 整型/浮点 | `True → 1`，`False → 0` | 无溢出 |
| 整型 → 更宽/更窄整型 | 先按数学值计算，再按目标类型处理 | `#pragma overflow sat` 钳位；缺省 `wrap` 取模回绕 |
| 浮点 → 整型 | 向零截断后按目标类型处理；`NaN`/`±Inf` 报 `E_TYPE_RANGE` | `sat` 钳位至边界；`wrap` 按 C99 无符号取模规范化 |
| 浮点 → 浮点 | `float64 → float32` 按就近偶数舍入；`float32 → float64` 精确 | 溢出为 `±Inf` |
| 整型 → 浮点 | 按精确数学值舍入到目标浮点格式 | 溢出为 `±Inf` |

### 5.4 存储舍入

每次局部赋值、分支合并、循环索引绑定、返回值写端口都按声明类型执行一次舍入/规范化：浮点按 IEEE-754 就近偶数舍入到目标宽度，整数按当前 pragma 执行 `wrap` 或 `sat`。禁止在表达式链中保留超出声明类型精度的中间值。

## 6. C99 数值映射与代码生成口径

| ODEPy 构造 | C99 映射 | 数值口径 |
|---|---|---|
| `bool` | `bool`（`<stdbool.h>`） | 条件与逻辑结果 `0`/`1` |
| `int8` / `int16` / `int32` | `int8_t` / `int16_t` / `int32_t`（`<stdint.h>`） | 补码；`wrap` 经无符号中间量取模后转回，避免 C99 有符号溢出未定义行为 |
| `uint8` / `uint16` / `uint32` | `uint8_t` / `uint16_t` / `uint32_t` | 模 `2^N` 或钳位 |
| `float32` / `float64` | `float` / `double` | IEEE-754 binary64 求值，赋值处按目标类型舍入；`-ffp-contract=off`，禁 `fast-math` |
| `+ - * / // % **` | `add` / `sub` / `mul` / `div` / `floordiv` / `mod` / `pow` 模板 | 复用 `applyCodegenTemplate`；`floordiv` 为 `floor(a/b)`，`mod` 符号随除数 |
| `& \| ^ ~ << >>` | 标量位运算 C 表达式 | `^` 发射 C 按位异或 `^`；移位前后检查位宽 |
| `< <= > >= == !=`、`and`、`or`、`not` | `lt`/`le`/`gt`/`ge`/`eq`/`ne`/`and`/`or`/`not` 模板 | 非短路；两侧表达式均求值 |
| `if / elif / else` | 静态选支，或 `mux` 条件选择表达式 | 与 `mux` 投机求值一致 |
| `for i in range(N)` | 编译期静态展开 `N` 次 | 不产生运行期循环变量 |
| `vec[N,T]` / `mat[N,M,T]`（阶段 4） | 静态展开为 N 或 N×M 个标量局部变量 | 端口仍为标量；`vec[2](...)` 打包、`z[0]` 拆包在编译期消除 |

**编译开关**：目标 C99 编译固定使用 `-std=c99 -ffp-contract=off` 并禁止 `-ffast-math` 及任何等价重排/收缩选项；数学函数来自 `<math.h>`；不允许 FMA 收缩与代数化简（如 `(a+b)+c` 不得重排为 `a+(b+c)`）。

**注册算子复用**：`packages/blockspecs/src/functions.ts` 的 36 个注册算子（算术、比较、逻辑、三角、指数、饱和、选择、符号与恒等）为 ODEPy 数学运算的唯一出口；位运算与移位在 v1 编译期降级为同构标量 IR 表达式并沿用同一模板机制，不引入运行期状态或新的外部库依赖。

## 7. 与 python-subset 的差异对照

| 维度 | `python-subset`（缺省） | `odepy` |
|---|---|---|
| 启用方式 | 省略 `language` 或 `language: 'python-subset'` | `language: 'odepy'` |
| 函数头 | `def f(a, b):`，无类型注解；输入/输出由 `return` 与 IR 推断 | `def f(a: T, k: const U) -> (y: T):`，注解即端口与类型；`const` 内联常量不占端口 |
| 类型系统 | 单一 `real` 数值域 + `boolean` 标签，统一提升为 `double` | 9 种显式标量类型（阶段 4 预留 `vec`/`mat`），禁隐式跨精度提升 |
| 字面量 | 按 `real` 解析 | 按目标类型适配并做编译期范围检查 |
| `^` | 幂（等同 `**`） | **按位异或**；幂必须写 `**` |
| 位运算 `& \| ~ << >>` | 不支持 | 支持，仅整型；移位量受位宽约束 |
| 逻辑运算符 | 支持 `and`/`or`/`not` 与 `&&`/`\|\|`/`!`，按操作数真值返回 operands | 仅 `and`/`or`/`not`，要求 `bool` 操作数并返回 `bool`，非短路 |
| 条件表达式 | 数值真值（`!= 0`） | 必须为 `bool` |
| 整数溢出 | 无定宽整数概念 | `#pragma overflow wrap\|sat`，默认 `wrap` |
| 循环上界 | 允许动态上界（退化为 `W_DYNAMIC_FLOW` 与近似槽位复用） | 必须为编译期常量上界，静态展开，上限 4096 |
| 浮点与代码生成 | binary64、`-ffp-contract=off`、禁 `fast-math` | 同左，并补充每次赋值/存储按声明类型舍入 |
| 诊断 | `E_BODY_SYNTAX` / `E_BODY_OPERATOR` / `E_COMPUTE_STATE` 等，带 `offset` | 复用同一诊断码集合，全部函数体诊断带 `offset` |

## 8. 诊断码映射

所有函数体诊断复用现有诊断码，不新增码；每条诊断均携带 `offset: { start, end }` 字符区间（相对 `params.body` 字符串，左闭右开）。参数 Schema 层的非法值由 `validateBlockParams` / `validate` 映射为 `E_PARAM`，不带函数体 `offset`。

| 诊断码 | 触发条件（ODEPy） | 定位区间 |
|---|---|---|
| `E_PARAM` | `Compute.params.language` 不在 `['python-subset', 'odepy']`、类型非字符串、或出现额外属性；缺 `body` | 参数 JSON Pointer，如 `/semantic/blocks/0/params/language` |
| `E_BODY_SYNTAX` | 词法/缩进/函数头错误；非法 `dtype`；重复或缺失输出注解；缺 `return` 或返回值个数不符；`return` 后有可达语句；变量重名/未定义即使用；非法 pragma；多 `def`；`while`/`break`/`continue`/三元表达式等禁用的语法结构 | 违规 token 或语句区间 |
| `E_BODY_OPERATOR` | 未知函数名或算子；算子 arity 不符；v1 使用预留 `@`；位运算/移位用于浮点；调用非注册算子、非转换函数、非构造器；对非 `vec`/`mat` 值使用索引 | 运算符或调用表达式区间 |
| `E_COMPUTE_STATE` | 持久变量、递归、用户自定义函数、I/O、异常、`try`/`raise`、隐式时间访问、引用非编译器常量（含把可调量当 `const` 参数传入） | 违规标识符或语句区间 |
| `E_TYPE_CONFLICT` | 二元运算两侧声明类型不同且无显式转换；`if`/`elif` 条件、逻辑运算操作数非 `bool`；`return` 表达式类型与返回注解不符；局部变量重复赋值为不同类型；输入端口类型与上游信号网类型不一致 | 表达式或注解区间 |
| `E_TYPE_RANGE` | 字面量或编译期常量超出目标类型范围；`float → int` 的 `NaN`/`±Inf`；整型 `**` 负指数；移位量超位宽；`for` 上界超出 `[0, 4096]`；`vec`/`mat` 索引越界 | 字面量或表达式区间 |

## 9. 示例（由浅入深）

### 9.1 标量直通与端口派生

```python
def passthrough(u: float64) -> (y: float64):
    return u
```

仅 1 个输入端口 `u: float64`、1 个输出端口 `y: float64`；无局部变量与运行期算子。

### 9.2 编译期常量内联与多输出

```python
def gain_bias(u: float64, k: const float64, bias: const float64) -> (y: float64, neg: bool):
    y = u * k + bias
    neg = y < 0.0
    return y, neg
```

`k`、`bias` 为 `const` 参数，编译期内联为字面量，不生成输入端口；输出端口按返回注解顺序为 `y`、`neg`。

### 9.3 分支、链式比较与非短路求值

```python
def deadband(u: float64, lo: const float64, hi: const float64) -> (y: float64, active: bool):
    active = lo < u < hi
    if active:
        y = 0.0
    elif u <= lo:
        y = u - lo
    else:
        y = u - hi
    return y, active
```

`lo < u < hi` 链式比较中 `u` 只求值一次；动态条件按 `mux` 投机求值合并三个分支的 `y`，未选中分支中的算术仍会被求值但不被选中输出。

### 9.4 整数溢出策略与位运算

```python
#pragma overflow sat

def pack_flags(a: uint8, b: uint8, shift: const uint16) -> (packed: uint16, top: bool):
    packed = (uint16(a) << shift) | uint16(b)
    top = (packed & 0x8000) != 0
    return packed, top
```

`^` 在此方言中为按位异或（本例未用）；`<<` 与 `|` 仅作用于整型；`sat` 模式下整数加法若溢出则钳位；移位量须小于目标位宽，否则报 `E_TYPE_RANGE`。

### 9.5 编译期定长循环归约

```python
def weighted_sum(x: float64) -> (y: float64):
    acc: float64 = 0.0
    for i in range(4):
        if i == 0:
            acc = acc + x
        elif i == 1:
            acc = acc + 2.0 * x
        elif i == 2:
            acc = acc + 3.0 * x
        else:
            acc = acc + 4.0 * x
    return acc
```

`range(4)` 在编译期完全展开为 4 组标量语句，循环索引 `i` 在每轮为编译期常量，故各 `if/elif` 均在编译期静态选支；`i` 为只读 `int32` 索引，输入端口 `x` 只读；每次 `acc` 赋值按声明类型 `float64` 舍入。

### 9.6 显式转换与饱和控制

```python
#pragma overflow sat

def pi_limit(err: float64, kp: const float32, ki: const float32, umax: const float32) -> (u: float32, over: bool):
    p: float32 = kp * float32(err)
    i: float32 = ki * float32(err)
    raw: float32 = p + i
    over = raw < -umax or raw > umax
    u = clamp(raw, -umax, umax)
    return u, over
```

`err: float64` 必须与 `kp: float32` 显式转换后才能相乘，否则报 `E_TYPE_CONFLICT`；`clamp` 复用注册算子；`float32` 赋值在执行后立即就近偶数舍入。

### 9.7 阶段 4 预留：局部定长向量与矩阵静态展开

```python
#pragma overflow wrap

def rotate90(x: float64, y: float64) -> (rx: float64, ry: float64):
    R = mat[2, 2, float64](0.0, -1.0, 1.0, 0.0)
    v = vec[2](x, y)
    z = R @ v
    return z[0], z[1]
```

`R`、`v`、`z` 均为函数体内局部定长值，端口仍为标量 `x, y, rx, ry`；`@` 矩阵乘与 `vec[N](...)`、`z[0]` 在编译期静态展开为标量 IR，不产生运行期数组或动态内存访问。该示例属于阶段 4 能力，v1 遇到 `@`/`vec`/`mat` 报 `E_BODY_OPERATOR`。

## 10. 不支持项清单

以下构造在 ODEPy v1 中一律禁止，按第 8 节映射产出诊断并携带 `offset` 字符区间：

1. **控制流**：`while`、`do-while`、`break`、`continue`、`switch`、`goto`、异常处理（`try`/`except`/`finally`/`raise`/`assert`）。
2. **函数与递归**：用户自定义函数、嵌套 `def`、lambda、递归调用、闭包、装饰器、生成器、`yield`。
3. **状态与副作用**：持久变量、全局读写、可变容器原地修改、I/O（`print`/文件/网络）、随机数、隐式时间访问（`t`/`clock`/`time`）、系统或硬件寄存器访问。
4. **非编译期常量**：动态 `for` 上界、把运行时信号写入 `const` 参数、非常量索引或非常量 `vec` 长度。
5. **Python 表达式特性**：三元表达式 `a if c else b`、`and`/`or` 短路与操作数返回语义、列表/字典/集合推导式、切片、星号解包、f-string、属性访问、默认参数与可变参数 `*args`/`**kwargs`。
6. **类型与提升**：无注解的函数头、隐式跨精度提升、隐式数值真值转换、动态类型、`None`、`str`/`complex`、指针与引用。
7. **运算符**：v1 的 `@` 矩阵乘、无类型约束的混合位运算与浮点位运算、增量赋值 `+=`/`-=`、海象运算符 `:=`、C 风格 `++`/`--`。
8. **数值策略**：`fast-math`、FMA 收缩、浮点 `wrap`/`sat`、编译期未知的字面量溢出静默截断。
9. **多函数体与多 pragma**：同一 `Compute.params.body` 内多个 `def`、多条或冲突的 `#pragma overflow`。
10. **端口形态**：向量/矩阵输入或输出端口（阶段 4 仍保持端口标量）、可变长度数组、运行期动态内存分配。

## 11. 相关实现契约与文件

- `packages/blockspecs/src/blocks.ts`：`COMPUTE_SPEC.params.properties.language` 的枚举与缺省定义；`required: ['body']`、`additionalProperties: false` 保持不变。
- `packages/blockspecs/src/blocks.test.ts`：`language` 合法枚举、缺省行为与非法值（`E_PARAM`）的 Schema 校验用例。
- `packages/blockspecs/src/functions.ts`：36 个注册算子的签名、纯函数 `eval`、C99 模板与 `applyCodegenTemplate`。
- `packages/contracts/src/constants.ts`：`DATA_TYPES`、`STRICT_NUMERIC_FLAGS` 与冻结诊断码集合。
- `packages/contracts/src/diagnostics.ts`：`Diagnostic.offset?: CharacterRange` 与 `makeDiagnostic`。
- `docs/08-Compute条件分支已知问题与修复说明.md`：`if` 分支静态选支与 `mux` 投机求值降级说明。
