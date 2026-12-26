# Simulink 风格仿真与代码生成系统

面向电机控制等动态系统建模场景的 Simulink 风格建模、仿真与离散代码生成系统。支持图形化建模、语义编译、连续/离散混合仿真与离散 C99 代码生成及等价性校验，覆盖子模块与使能子系统、向量/矩阵运算、类型化脚本、全局/局部参数、信号变量、`.odem` 工程文件与 Web 工作台。

## 核心能力

- **语义与视图分离**：模型分为唯一可编译的语义与可选的视图两部分；拖动、布局和外观调整不触发重新编译，视图可以整体缺省或丢弃。
- **可视化建模**：网格正交连线与自动避让、拖动时实时校验布局可行性、连线自动微调、按需扩大模块间距、端口对齐、块库与参数表单、撤销重做、诊断定位、Goto/From 连接别名、信号线拆分、从输入端口拖线到已有信号线形成分支、输入端口多驱动即时拦截、画布缩放、子模块创建/进入/解包与接口标签复制。
- **工程文件 `.odem`**：默认工程格式（`format: "odem-1"`），保留 JSON 语法与模型契约，每个块内自带输入/输出连接信息，便于按块阅读与局部修改；解析后得到标准模型文档，旧 `.json` 文件继续兼容，并提供工程文件 JSON Schema 以支持结构化约束输出与校验。
- **使能子系统**：子模块可声明使能端口、禁用后重新使能时的状态策略（保持/复位）、禁用步输出策略（保持/复位）与初始输出，默认行为对齐 Simulink 的「状态保持 + 输出保持」；使能子系统内禁止写入全局 Goto 与信号变量，不支持向量使能，相关错误在编译期给出诊断。
- **编译与校验**：支持模型语义检查、子模块展开、使能子系统的条件执行、多速率任务分频与存储复用、向量/矩阵形状检查与推导、可定位诊断与编译缓存；运行与代码生成前统一执行编译检查。
- **混合求解**：支持 `fixed-step-euler`、`odeN`（非自适应 RK1–4）、`ode45`、`ode23`、`ode113`、`ode15s`、`ode23s`、`ode23t`、`ode23tb`，具备自适应步长、试探步回退、零过零检测、多速率、数组状态仿真、帧缓冲与观测器分组；提供独立求解进程接口（JSON-RPC over stdio）。
- **脚本方言**：`Compute` 块支持 `python-subset`（标量历史方言）、`odepy`（Python/NumPy 数组子集）与 `matlab-subset`（MATLAB 数组子集）三种方言，禁止跨方言混写；支持显式类型化端口、编译期常量、溢出策略（回绕/饱和）、逐元素运算、双向广播、矩阵乘、转置、切片与常量索引、归约与工厂函数；规模超限时给出定向诊断。
- **向量与矩阵**：`Integrator`、`ZOH`、`UnitDelay`、`Constant` 原生支持向量/矩阵参数与端口；`Observer` 有多列波形与元素级显隐；支持端口形状检查、`x0` 形状推导与标量/向量/矩阵的兼容连线（`scalar ≡ vec[1] ≡ mat[1,1]`、`vec[N] ≡ mat[N,1]`）。运行期下标、定界循环与 4D 查表糖暂未支持，遇到时给出明确诊断。
- **参数与信号变量**：全局类型化参数表（常数统一作为 `kind: "constant"` 写入 `parameters`，旧 `boundaries.constants` 仍兼容并在编译时给出弃用告警）、`tunable` 标记、子模块局部参数（作用域遮蔽、`external` 参数允许在实例上设置；局部参数页按当前作用域展示可见参数，并支持定义 ID 级联重命名）、离散域 `Signal Write` / `Signal Read` 全局变量（标量、先读后写、拍末统一提交）。
- **C99 代码生成**：面向离散分区与子模块组件生成 `model_init` / `model_step` / `model_task_<period>` 入口，支持向量/矩阵常量与数组状态、使能子系统的条件执行；生成代码无动态内存分配、无递归、无未定界循环；提供真实 C 编译器下的逐位等价性校验。
- **模型库与工作台**：模型库管理可复用子模块定义与示例模板，支持检索、来源/分类筛选、详情栏折叠与资产打包；工作台提供建模、仿真操作、仿真结果、代码生成、模型库页面，以及模型版本与差异管理、示波器全量数据保留与分组显示、仿真设置随工程保存。

## 快速开始

### 环境要求

- Node.js 22（实测 v22.23.4）与 pnpm（可通过 `corepack enable` 启用）
- 可选：本机 C 编译器（`clang` / `gcc` / `cc` / `cl`），用于 C99 代码生成等价性验证

### 安装与启动

```bash
corepack enable
pnpm install
```

Windows 可直接双击 `start_server.cmd`（自动检查依赖、构建前端并在浏览器打开）；等价命令为：

```bash
pnpm -w run demo:build   # 仅当修改过前端源码时需要
pnpm -w run demo         # 单端口提供页面、API 与 WebSocket 运行时
```

浏览器访问 **http://127.0.0.1:4173/**。页头一级导航包括：

| 页面 | 路由 | 说明 |
|---|---|---|
| 建模 | `#/model` | 块库 / 画布 / 检查器；工具栏含自动微调与扩大间距；子页含全局参数 `#/params`、局部参数 `#/local-params`、信号表 `#/signals` |
| 模型库 | `#/library` | 可复用子模块定义、示例模板、收藏与打包，支持检索与筛选 |
| 仿真操作 | `#/run` | 编译与诊断、求解器设置、停止时间、运行/暂停/单帧/停止 |
| 仿真结果 | `#/results` | 示波器波形、波形树分组与向量/矩阵元素级显隐、面板设置（切页不丢数据） |
| 代码生成 | `#/codegen` | 目标与类型设置、编译门禁、C99 生成预览与下载 |

默认示例为小幅度单摆模型 `θ'' = −(g/L)·sin θ`（`L=1, g=9.81, θ(0)=0.2 rad, ω(0)=0`）。在「仿真操作」页点击「运行」，再切到「仿真结果」页即可查看角度曲线。工程文件默认保存为 `.odem`，旧 `.json` 仍可直接加载。

## 目录结构

| 路径 | 说明 |
|---|---|
| `packages/contracts` | 模型、计划与工程文件 Schema，类型、诊断码与版本常量 |
| `packages/blockspecs` | 块与算子定义、端口与形状规则、结构约束 |
| `packages/compiler` | 模型编译、校验与诊断 |
| `packages/odepy` | 脚本方言解析、类型检查与代码映射 |
| `runtime/solver` | 仿真执行、求解器与独立求解进程 |
| `runtime/codegen` | C99 代码生成与等价性校验 |
| `services/api` | HTTP API 与 WebSocket 服务 |
| `apps/web` | Web 前端工作台 |
| `examples` | 示例工程（`.odem` 与兼容 `.json`）与脚本（单摆、PI 控制、PWM、多速率、ODEPy、使能子系统、向量/矩阵等） |
| `demos` | 独立演示页：向量与矩阵形状检查演示 |
| `scripts` | 演示服务、示例驱动、验证与契约审计脚本 |
| `tests` | 端到端测试与验证门禁 |
| `docs` | 需求、设计、使用指南与各专题规范 |
| `data/model-library` | 模型库资产（子模块定义与模板） |

## 模型文档与库调用

工程默认以 `.odem` 保存（`format: "odem-1"`）：保留 JSON 语法与 `ModelDocument` 契约字段，块内自带输入/输出连接信息，`view` 段独立置于末尾；解析后得到标准模型文档，旧 `.json` 可继续加载。格式规范见 `docs/12-项目保存格式LLM友好化规划.md`。

`semantic` 是唯一编译输入。最小二阶 ODE 示例（JSON 形式，完整示例见 `packages/contracts/fixtures/second-order-ode.json` 与 `examples/`）：

```json
{
  "schemaVersion": "0.2",
  "id": "mdl_01",
  "name": "second-order-ode",
  "semantic": {
    "blocks": [
      { "id": "i1", "type": "Integrator", "params": { "x0": 0 } },
      { "id": "i2", "type": "Integrator", "params": { "x0": 1 } },
      { "id": "c1", "type": "Compute", "params": {
          "body": "def f(x1, x0):\n    return add(mul(a, x1), mul(b, x0))"
      } }
    ],
    "lines": [
      { "id": "l0", "from": { "block": "i1", "port": "x" },  "to": { "block": "c1", "port": "x1" } },
      { "id": "l2", "from": { "block": "c1", "port": "y" },  "to": { "block": "i1", "port": "dx/dt" } },
      { "id": "l3", "from": { "block": "i1", "port": "x" },  "to": { "block": "i2", "port": "dx/dt" } }
    ],
    "boundaries": { "inputs": [], "constants": {}, "outputs": [{ "name": "y" }] },
    "parameters": {
      "a": { "value": -0.5, "type": "float64", "kind": "constant" },
      "b": { "value": -2, "type": "float64", "kind": "constant" }
    },
    "config": {
      "solver": { "type": "ode45", "stop": 2, "absTol": 1e-6, "relTol": 1e-3, "minStep": 1e-6, "maxStep": 0.01 }
    }
  }
}
```

新模型常数统一写入 `semantic.parameters`（`kind: "constant"`）；旧 `boundaries.constants` 仍兼容，并在编译时给出弃用告警。

以 TypeScript 库方式调用核心链路：

```ts
import { compile } from './packages/compiler/src/index';
import { createInterpreter } from './runtime/solver/interp';
import { createEulerSolver } from './runtime/solver/euler';
import { createFrameBuffer } from './runtime/solver/frame';
import { generateC99 } from './runtime/codegen/c99';

const result = compile(model.semantic, { cache: false });
if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));

const solver = createEulerSolver(result.executable!, {
  continuousEval: createInterpreter(result.executable!.continuousPlan).eval,
  discreteEval: createInterpreter(result.computePlan!).eval,
});
const frames = createFrameBuffer({ signals: [{ id: 'p1' }], pixelWidth: 64 });
solver.run(100);
const frame = frames.emit('running');

const c99 = generateC99(result.computePlan!, result.executable);
```

独立求解进程可通过 `node runtime/solver/stdio.ts` 启动，按行收发 JSON-RPC 2.0（`create` / `init` / `advance` / `set_param` / `read_probe` / `pause` / `resume` / `stop` / `close`）。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm -w typecheck` | 全仓 TypeScript strict 类型检查 |
| `pnpm -w lint` | ESLint 代码检查 |
| `pnpm -w test` | 全仓单元测试 |
| `pnpm -w test:e2e` | 端到端测试 |
| `pnpm -w verify` | 串联 typecheck / lint / test / test:e2e |
| `pnpm -w run audit` | 契约一致性审计 C01–C10（注意不能写成 `pnpm -w audit`） |
| `node scripts/verify.ts` | 带逐步 PASS/FAIL 汇总的验证入口 |
| `node scripts/audit.ts --selftest-negative` | 契约审计负例自检 |
| `pnpm -w run demo:build` | 构建前端静态资源 |
| `pnpm -w run demo` | 启动工作台（http://127.0.0.1:4173/） |
| `pnpm -w run demo:vector-matrix` | 启动向量与矩阵形状检查演示页（http://127.0.0.1:4175/） |
| `pnpm -w run demo:codegen` / `demo:odepy` | 运行代码生成 / ODEPy 示例驱动 |

## 文档索引

| 文档 | 内容 |
|---|---|
| `docs/01-需求调研与实现框架设计.md` | 需求调研与总体框架设计 |
| `docs/02-初期设计与演进路线.md` | 设计基线与演进路线 |
| `docs/03-简要方案.md` | 最小 ODE 内核定稿方案 |
| `docs/04-执行任务分解.md` | 任务卡与验收分解 |
| `docs/05-项目实施报告.md` | Stage 1 实施过程、验收结果与已知限制 |
| `docs/06-功能与使用指南.md` | 功能清单、模型字段口径、使用方式与命令速查 |
| `docs/07-电路仿真实现方式调研.md` | 电路仿真实现调研 |
| `docs/08-Compute条件分支已知问题与修复说明.md` | Compute 条件分支问题与修复说明 |
| `docs/09-ODEPy语言规范.md` | ODEPy v1 标量语言规范与 C99 映射口径 |
| `docs/10-项目现状与规划输入.md` | 项目现状快照与规划输入 |
| `docs/11-电路建模联合仿真-目标与边界.md` | 电路建模联合仿真的目标与边界 |
| `docs/12-项目保存格式LLM友好化规划.md` | `.odem` 工程文件格式规范；另存 v6 自定义 DSL 搁置稿 |
| `docs/13-使能子系统框架设计.md` | 使能子系统语义与行为规范 |
| `docs/14-向量与矩阵原生支持现状与规划.md` | 向量/矩阵支持范围与实施规划 |
| `docs/15-Compute数组方言规范.md` | `odepy` / `matlab-subset` 数组方言语法与类型规范 |
| `docs/16-Simulink使能子系统默认行为实测分析.md` | Simulink 使能子系统默认行为与策略组合结论 |

## 质量门禁与说明

- 契约层 `packages/contracts/**` 为核心不变量来源，审计规则 C01–C10 覆盖 Schema、契约哈希、诊断码、版本常量与编译/生成接口一致性。
- `tests/e2e` 与 `tests/verification` 覆盖「画布/文档 → 编译 → 求解 → 帧 → 波形」和「离散分区 → C99 → 逐位等价性」两条主链路，以及使能子系统、向量/矩阵与数组运算演示用例。
- 当前没有独立命令行工具，库调用与 `scripts/demo-*.mjs` 为主要非界面入口；C99 代码生成仅覆盖离散分区，连续积分器与探针不进入生成代码。
- 向量/矩阵的运行期下标、定界循环与 4D 查表糖暂未支持，命中时返回定向诊断而非静默降级。
- 本项目暂未附带 LICENSE 文件，如需对外开源请先补充许可证。
