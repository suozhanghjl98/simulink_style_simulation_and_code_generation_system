# Simulink 风格仿真与代码生成系统

面向电机控制等动态系统建模场景的 Simulink 风格建模、仿真与离散代码生成系统。当前 Stage 1 为领域无关的最小 ODE 求解内核，打通了「图形化建模 → 语义编译 → 连续/离散混合求解 → C99 代码生成与等价性校验」的完整链路。

## 核心能力

- **语义与视图分离**：`ModelDocument` 由 `semantic`（唯一可编译真相）与可选 `view`（几何、折点、外观）组成；语义哈希只依赖 `semantic`，拖动与几何扰动不触发重新编译。
- **受控画布建模**：基于 React Flow 13 与 Command 模式，20px 网格正交路由、端口格点锚定、节点缩放与合法性校验、块库与 rjsf 参数表单、撤销重做、诊断定位、Goto/From 连接别名、信号线拆分与自动微调、子模块层级编辑与工程文件存取。
- **十步编译流水线**：语义校验与规范化、Goto/From 展平、受限函数体展开、周期推断、`(S, F, E)` 图构造、优化、计划生成、诊断与缓存；强制组合子图无环、反馈环必经状态元件、离散分区源合法（C1–C3），多速率按 gcd 静态分频并通过 slot 线性扫描复用存储。
- **混合求解运行时**：支持 `fixed-step-euler`、`odeN`（非自适应 RK1–4）、`ode45`、`ode23`、`ode113`、`ode15s`、`ode23s`、`ode23t`、`ode23tb`，含自适应步长、试探步回退开关、零过零检测、帧缓冲与观测器分组；独立求解子进程通过九方法 JSON-RPC over stdio 通信。
- **函数体脚本方言**：`python-subset` 与显式类型化的 `ODEPy`（`const` 编译期常量、类型化端口与返回元组、`#pragma overflow wrap|sat`、编译期定长循环展开、C99 IEEE-754 数值映射与可定位诊断）。
- **参数与信号变量**：全局类型化参数表、`tunable` 标记、子模块局部参数（含外部设置勾选与作用域遮蔽）、离散域 `Signal Write` / `Signal Read` 全局变量（先读后写、拍末统一提交）。
- **C99 代码生成**：面向离散分区与子模块组件生成静态数组实现的 `model_init` / `model_step` / `model_task_<period>`，无 `malloc`、无递归、无未定界循环；提供真实 C 编译器下的逐位等价性校验 harness。
- **服务与前端工作台**：Fastify API + WebSocket 单端口 demo、模型版本与 diff 管理、模型库资产（子模块与示例模板）、代码生成设置/执行/下载页、示波器全量数据保留与分组显示。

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
| 建模 | `#/model` | 块库 / 画布 / 检查器；子页含全局参数 `#/params`、局部参数 `#/local-params`、信号表 `#/signals` |
| 模型库 | `#/library` | 落盘资产库：可复用子模块定义、示例模板、收藏与打包 |
| 仿真操作 | `#/run` | 编译与诊断、求解器设置、停止时间、运行/暂停/单帧/停止 |
| 仿真结果 | `#/results` | 示波器波形、分组显隐、面板设置（切页不丢数据） |
| 代码生成 | `#/codegen` | 目标与类型设置、编译门禁、C99 生成预览与下载 |

默认示例为小幅度单摆模型 `θ'' = −(g/L)·sin θ`（`L=1, g=9.81, θ(0)=0.2 rad, ω(0)=0`）。在「仿真操作」页点击「运行」，再切到「仿真结果」页即可查看角度曲线。

## 目录结构

| 路径 | 说明 |
|---|---|
| `packages/contracts` | 冻结契约：四份 JSON Schema、TS 类型、编译 IR、诊断码、版本常量与测试夹具 |
| `packages/blockspecs` | 块与算子注册表、端口派生、结构约束 |
| `packages/compiler` | 十步编译流水线、语义校验、子模块展开、ODEPy 函数体处理 |
| `packages/odepy` | ODEPy 词法/语法/静态类型检查与 C99 数值映射 |
| `runtime/solver` | 解释执行、连续/离散求解、帧缓冲、零过零检测、stdio JSON-RPC 运行时 |
| `runtime/codegen` | 整模型与子模块组件 C99 代码生成、等价性 harness |
| `services/api` | Fastify HTTP API 与 WebSocket 帧/命令通道 |
| `apps/web` | React 前端：编辑器适配器、Zustand store、建模/仿真/结果/代码生成/模型库页面 |
| `examples` | 示例工程与脚本（单摆、PI 控制、PWM、多速率、ODEPy、过零检测等） |
| `scripts` | 一键 demo 服务、示例驱动、验证与契约审计脚本 |
| `tests` | 端到端测试与真实实现交叉验证门禁 |
| `docs` | 需求调研、方案设计、实施报告、使用指南、ODEPy 语言规范与图示 |
| `data/model-library` | 模型库落盘资产（子模块定义与模板） |

## 模型文档与库调用

`semantic` 是唯一编译输入。最小二阶 ODE 示例（完整示例见 `packages/contracts/fixtures/second-order-ode.json` 与 `examples/`）：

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
| `pnpm -w lint` | ESLint（含画布库导入边界规则） |
| `pnpm -w test` | 全仓单元测试 |
| `pnpm -w test:e2e` | 端到端测试 |
| `pnpm -w verify` | 串联 typecheck / lint / test / test:e2e |
| `pnpm -w run audit` | 契约一致性审计 C01–C10（注意不能写成 `pnpm -w audit`） |
| `node scripts/verify.ts` | 带逐步 PASS/FAIL 汇总的验证入口 |
| `node scripts/audit.ts --selftest-negative` | 契约审计负例自检 |
| `pnpm -w run demo:build` | 构建前端静态资源 |
| `pnpm -w run demo` | 启动单端口工作台（http://127.0.0.1:4173/） |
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
| `docs/09-ODEPy语言规范.md` | ODEPy v1 语言规范与 C99 映射口径 |

## 质量门禁与说明

- 契约层 `packages/contracts/**` 为核心不变量来源，审计规则 C01–C10 覆盖 Schema、哈希、诊断码、版本常量与流水线签名一致性。
- `tests/e2e` 与 `tests/verification` 使用真实实现打通「画布/文档 → 编译 → 求解 → 帧 → 波形」和「离散分区 → C99 → 逐位等价性」两条主链路，避免模块级单测无法发现跨模块接线缺陷。
- 当前没有独立 CLI，库调用与 `scripts/demo-*.mjs` 为主要非界面入口；C99 代码生成仅覆盖离散分区，连续积分器与探针不进入生成代码。
- 本项目暂未附带 LICENSE 文件，如需对外开源请先补充许可证。
