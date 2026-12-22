# T24 全局验收映射与最近结果

**任务卡**：`docs/04-执行任务分解.md` 第 4 节 T24 / 第 6 节全局验收映射
**依据**：`docs/02-初期设计与演进路线.md` 1.1 节 10 条验收口径、1.4.7 验收用例；`docs/03-简要方案.md` 3/4/6 节
**独占写**：`tests/e2e/**`、`scripts/verify.ts`（未改其他路径）
**最近运行**：2026-12-22（界面与运行时行为改造轮后复跑），`pnpm -w verify` → typecheck/lint/test/test:e2e 全绿；全仓 `61 files / 729 passed / 0 skipped / 0 failed`，其中 `pnpm -w test:e2e` = `13 files / 34 passed / 0 skipped`；`pnpm -w run audit` C01–C10 10/10。
**显式验证入口**：`node scripts/verify.ts`（串联 `pnpm -w run typecheck|lint|test|test:e2e`，逐步 PASS/FAIL 汇总）；根 `package.json` 的 `verify` 脚本为等价串联，未修改。

---

## 1. 1.1 节 10 条口径 → 稳定测试 ID → 结果

| # | 验收口径 | 稳定测试 ID | 固化位置 | 最近结果 |
|---|---|---|---|---|
| 1 | 二阶 ODE（`1/s` 串联 + `Compute` 反馈）与解析解在约定容差内一致 | `T24-A01`（+`T24-C01` h 减半误差下降 / `T24-C02` 反馈环拓扑序） | `tests/e2e/ode-accuracy.test.ts` | PASS |
| 2 | 混合 `1/s` + `ZOH` + `1/z` + `Compute` 闭环按固定步长推进，结果可重复、逐位一致 | `T24-A02`（+`T24-C03`） | `tests/e2e/hybrid-loop.test.ts` | PASS |
| 3 | `Goto/From` 模型与等价直接连线模型产生完全相同的 `ComputePlan` | `T24-A03`（+`T24-C04`） | `tests/e2e/goto-from.test.ts` | PASS |
| 4 | 不经状态元件的组合环在编译期报错并定位到块/端口；无隐式代数环求解 | `T24-A04`（+`T24-C08`、`T24-C09`） | `tests/e2e/loop-diagnostic.test.ts` | PASS |
| 5 | 离散分区可生成 `model_step()` 并在主机编译运行，输出与解释执行逐位一致 | `T24-A05`（+`T24-C11`、`T24-C11-SKIP`、`T24-C11-HOST`） | `tests/e2e/codegen-equivalence.test.ts` | PASS（实编译分支 PASS，走 `compiled-driver` 后端；见第 4 节） |
| 6 | slot 复用后中间值槽位数小于连线数，生成代码无动态内存分配 | `T24-A06`（+`T24-C10`） | `tests/e2e/slot-reuse.test.ts` | PASS |
| 7 | 多周期 gcd、整数倍校验、`default` 推断，非整数倍周期报 `E_RATE` | `T24-A07`（+`T24-C06`） | `tests/e2e/multirate.test.ts` | PASS |
| 8 | 可静态展开流程无告警且执行时间上界确定；不可展开流程发 `W_DYNAMIC_FLOW` 但可编译/执行，两侧一致 | `T24-A08`（+`T24-C05`） | `tests/e2e/flow-control.test.ts` | PASS |
| 9 | 多个 `1/z` 环形串联注入单脉冲后每拍只移一位、N 拍回起点、无同拍穿透、两侧逐位一致 | `T24-A09`（+`T24-C07`） | `tests/e2e/ring-delay.test.ts` | PASS |
| 10 | `Compute` 函数体内只允许编译器常量；需调整的参数必须作为函数输入传入 | `T24-A10` | `tests/e2e/constant-boundary.test.ts` | PASS |

## 2. 1.4.7 全部验收用例 → 测试 ID

| 1.4.7 用例 | 测试 ID | 固化位置 | 结果 |
|---|---|---|---|
| 二阶 ODE（解析解可算） | `T24-C01` | `ode-accuracy.test.ts` | PASS |
| `1/s` + `Compute` 反馈环 | `T24-C02` | `ode-accuracy.test.ts` | PASS |
| `ZOH` + `1/z` 混合闭环 | `T24-C03` | `hybrid-loop.test.ts` | PASS |
| Goto-From 与直接连线对照 | `T24-C04` | `goto-from.test.ts` | PASS |
| 受限函数体流程控制（含递归被拒绝） | `T24-C05` | `flow-control.test.ts` | PASS |
| 多周期与 gcd 传播 | `T24-C06` | `multirate.test.ts` | PASS |
| `1/z` 环形串联 | `T24-C07` | `ring-delay.test.ts` | PASS |
| 组合环（不经过状态元件） | `T24-C08` | `loop-diagnostic.test.ts` | PASS |
| 离散分区引用连续状态 | `T24-C09` | `loop-diagnostic.test.ts` | PASS |
| slot 复用 | `T24-C10` | `slot-reuse.test.ts` | PASS |
| 代码生成等价性 | `T24-C11` / `T24-C11-SKIP` / `T24-C11-HOST` | `codegen-equivalence.test.ts` | PASS / PASS / PASS |
| 显示/逻辑解耦 | `T24-C12` | `display-decoupling.test.ts` | PASS |
| 画布适配层 | `T24-C13` | `display-decoupling.test.ts` | PASS |
| 实时绘图 | `T24-C14` | `realtime-scope.test.ts` | PASS |

## 3. 两条端到端链路

| 链路 | 测试 ID | 固化位置 | 结果 |
|---|---|---|---|
| 前端画布 → Command → ModelDocument → 编译 → SolverRuntime → Frame → 示波器（进程内 core） | `T24-E2E-01` | `full-chain.test.ts` | PASS |
| 同上但经真实 JSON-RPC stdio 子进程，close 后无残留子进程 | `T24-E2E-01-PROC` | `full-chain.test.ts` | PASS |
| Fastify API：语义变更创建编译作业，纯 view 拖动不触发编译，端口关闭 | `T24-E2E-01-API` | `full-chain.test.ts` | PASS |
| 离散分区 → C99 → 等价性比对 | `T24-E2E-02` | `full-chain.test.ts` | PASS |

链路均使用真实实现：`T17 EditorAdapter`、`T18 createAppStore`、`T09 compile`、`T14 createSolverRuntimeCore`/`spawnStdioSolver`、`T12 createFrameBuffer`、`T21 ScopeController`、`T13 generateC99`、`T15 runEquivalenceHarness`、`T16 createApiServer`。
仅 `ScopeController.createAdapter` 注入点使用 headless 记录器观察 `setData`（uPlot 需要 DOM），核心帧/seq/包络/滚动窗口全部为真实实现；`T24-E2E-01-PROC` 与 `T24-E2E-01-API` 均在 `finally` 中 `client.dispose()` / `server.close()`，不留端口与子进程。

## 4. 无 SKIP；原先两条 SKIP 的闭合情况

本轮补齐主机 C 工具链后，全仓 `0 skipped`，原先两条 SKIP 均转为真实执行：

- **工具链**：从 npm registry 取得 `@ryoppippi/zig-win32-x64` 0.14.0-dev.2456，解压出 `zig.exe`，其 `zig cc` 即 clang 19.1.0（target `x86_64-unknown-windows-gnu`）。因 T15 探测顺序为 `clang` → `gcc` → `cc` → `cl`，用 zig 自身编译 `clang.exe` 转发器把 argv 转给 `zig cc`；工具链置于用户目录 `C:\Users\Administrator\.workbuddy\tools`，不进仓库。复现时 PATH 需包含 `C:\Users\Administrator\.workbuddy\tools\bin`（已配用户级 PATH，新终端生效）。
- **实编译证据**：生成的共享库与 CLI 驱动器均以 `-std=c99 -Wall -Werror -ffp-contract=off -fno-fast-math -O0` 真实编译成功（`compile: ok`），未放宽严格数值口径；Windows 下驱动器输出为 `driver.exe`（无扩展名 PE 文件无法被 CreateProcess / spawnSync 执行）。
- **逐位比对**：`runEquivalenceHarness()` 报告 `generated backend: compiled-driver`、`compilerSkipped=false`、`allEquivalent=true`；hybrid-loop 12 步 / 144 值、ring-delay 12 步 / 156 值、multirate 12 步 / 156 值、dynamic-flow 12 步 / 84 值，共 **540 个值逐位一致**，四类用例全部 PASS。
- **`T24-C11-HOST`**：由 `it.skipIf(probe.compiler === undefined)` 转为真实执行，`runEquivalenceCase` 断言 `backend === 'compiled-driver'`、`comparison.equal`、`comparedValues > 0`；`runtime/codegen/c99.test.ts` 的 `it.skip` 条件分支亦自动变为真实 `-std=c99 -Wall -Werror` 编译测试。
- **`T24-C11-SKIP`**：现在走「有编译器」分支，仍断言探测顺序、`-ffp-contract=off`、禁 fast-math 与跳过原因字段一致性；`T24-C11` 继续以「解释执行两侧 + 生成代码语句序列」给出可复现的逐位证据。新增单元用例禁止有编译器时静默回退到 statement-interpreter 后端。

## 5. 关卡命令结果

| 命令 | 结果 |
|---|---|
| `pnpm -w verify` | PASS（typecheck / lint / test / test:e2e 全绿；61 文件 / 729 passed / 0 skipped / 0 failed） |
| `pnpm -w typecheck` | PASS |
| `pnpm -w lint` | PASS |
| `pnpm -w run audit` | PASS（C01–C10 共 10 条全绿；`SKIP [PENDING-T24]` 已因 e2e/verify.ts 落地消失） |
| `pnpm -w test:e2e` | PASS（13 文件 / 34 passed / 0 skipped） |
| `node scripts/verify.ts` | PASS（4 步逐步 PASS 汇总） |

**备注（本轮浏览器验收证据，不新增验收 ID）**：真实 Chrome 158 headless + CDP 闭环覆盖停止时间（`stop-time` 初值 `0.3` → 设 `0.5` 后 `run ack.seq=1 停止于 t=0.5`、`GET /models/default/config` 回 `stop:0.5`、`GET /jobs/run` 作业 `status:"finished"` / `frameSeq:6`）、波形全量保留（`points:50`、`firstT:0.01`、`lastT:0.5`、`droppedPoints:0`、`appliedFrames:7`，切页再切回仍 50 点，再次运行重新累积）、端口外观（6 节点 `border-radius:0px`、四角 `onGrid:true`、12 个黑三角 handle 与 12 个端口名标签）与连线避让（7 边 / 15 段，`nonOrthogonal=0`、`overlaps=0`、`nodeCrossings=0`）。脚本 `/tmp/verify-new-features.mjs`、`/tmp/verify-ui.mjs` 不进仓库；拖块/连线编辑/参数面板/诊断定位仍无逐项验收记录。另：浏览器端背景格点与 20px flow 网格的对齐已由 Chrome 158 + CDP 实测覆盖（点阵随 viewport 变换、间距与相位同步跟随），属既有浏览器验收的补充证据，不新增验收 ID。
