# 夹具格式与 golden 哈希字段说明（T00 冻结）

> 本文件只定义格式与口径。**夹具内容由 T23 独占写入 `packages/contracts/fixtures/*.json`**，
> T00 只建立该空目录（`.gitkeep`），不写任何夹具 JSON；T09 只读夹具并按 `golden` 回填哈希。

## 1. 文件与命名

- 路径：`packages/contracts/fixtures/<case-id>.json`，UTF-8、单个 JSON 对象。
- `<case-id>` 用小写中划线，例如 `second-order-ode.json`、`goto-from-vs-direct.json`。
- 每个文件对应 02 号文档 1.4.7 / T23 的一组用例。T23 需产出 10 组：二阶 ODE、
  `1/s + Compute` 反馈环、`ZOH + 1/z` 混合闭环、Goto-From 与直接连线对照、多周期 gcd、
  环形 `1/z`、组合环、离散引用连续、可/不可静态展开流程、两份不同 `view`。

## 2. 顶层格式

```json
{
  "caseId": "second-order-ode",
  "description": "二阶常微分方程，Euler 结果与解析解一致",
  "document": { "...": "ModelDocument（见 §3）" },
  "expectedDiagnostics": ["E_RATE"],
  "golden": {
    "semanticHash": "<64 位小写十六进制>",
    "computePlanHash": "<64 位小写十六进制>",
    "executablePlanHash": "<64 位小写十六进制>",
    "compilerVersion": "1.0.0-stage1",
    "acceptanceIds": ["A1", "A3"]
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `caseId` | 是 | 与文件名一致，作为测试 ID 前缀 |
| `description` | 否 | 用例说明 |
| `document` | 是 | 一份 `ModelDocument`，必须通过 `validateModelDocument` |
| `expectedDiagnostics` | 否 | 期望被拒绝的诊断码数组（`DIAGNOSTIC_CODES` 中的值），缺省为 `[]` 表示应编译成功 |
| `golden` | 是 | golden 哈希与版本，见 §4 |

约束：**所有夹具含 `document.semantic`；至少一组缺 `document.view`**（验证 headless 编译与显示/逻辑解耦）。
`view` 段只允许几何、尺寸、折点、图标、折叠状态、注释，不得承载语义。

## 3. `document` 段（ModelDocument）

须通过 `schema/ModelDocument.schema.json`：

```json
{
  "schemaVersion": "0.2",
  "id": "mdl_01",
  "name": "second-order-ode",
  "semantic": {
    "blocks": [
      { "id": "b1", "type": "Integrator", "params": { "x0": 0.0 } },
      { "id": "b2", "type": "Compute", "params": { "expr": "-a * x1 - b * x0 + u" } }
    ],
    "lines": [
      { "id": "l1", "from": { "block": "b1", "port": "x" }, "to": { "block": "b2", "port": "x0" } },
      { "id": "l2", "from": { "block": "b2", "port": "y" }, "to": { "block": "b1", "port": "dx/dt" } }
    ],
    "boundaries": {
      "inputs": [{ "name": "u", "type": "real" }],
      "constants": { "a": 0.5, "b": 2.0, "T": 0.01 },
      "outputs": [{ "name": "y" }]
    },
    "config": {
      "solver": { "type": "fixed-step-euler", "h": 0.001, "stop": 2.0 },
      "probes": [{ "signal": "l1", "name": "x0" }]
    }
  },
  "view": {
    "nodes": [{ "id": "b1", "x": 120, "y": 80, "w": 64, "h": 48, "style": "integrator" }],
    "edges": [{ "id": "l1", "points": [[184, 104], [280, 104]] }],
    "annotations": []
  }
}
```

- 块类型封闭：`Integrator` / `ZOH` / `UnitDelay` / `Compute` / `Goto` / `From`（I2）。
- `boundaries.constants` 是**编译器常量表**：编译期内联、不占槽位；可调量必须作为
  `Compute` 输入端口，并登记到 `ExecutablePlan.inputSources` / `ModelIn`。
- `config.probes` 只在 `ExecutablePlan.probes` 登记采样位置，不参与计算图。

## 4. golden 哈希字段与算法口径

| 字段 | 输入 | 算法 |
|---|---|---|
| `golden.semanticHash` | `document.semantic` | `semanticHash(semantic)` |
| `golden.computePlanHash` | 编译产物 `ComputePlan`（离散分区） | `hashCanonicalJson(computePlan)` |
| `golden.executablePlanHash` | 编译产物 `ExecutablePlan` | `hashCanonicalJson(executablePlan)` |
| `golden.compilerVersion` | 常量 | `COMPILER_VERSION`（T09 缓存键后缀） |

冻结口径（见 `constants.ts`）：

- `SEMANTIC_HASH_ALGORITHM = "sha256"`，输出 64 位小写十六进制；`SEMANTIC_HASH_ENCODING = "utf-8"`。
- `SEMANTIC_HASH_CANONICALIZATION = "block-id-then-port-name"`：块按 ID 排序，连线按
  `from.block → from.port → to.block → to.port` 排序，边界/探针按名称排序，去掉无关字段；
  **绝不读取 `view`**。因此键顺序不同、两份不同 `view`、几何扰动、删除整段 `view` 的哈希相同。
- `SEMANTIC_HASH_SERIALIZATION = "stable-json-key-order"`：`stableStringify` 递归排序对象键，
  数组保序，`undefined`/`NaN`/`Infinity → null`，`-0 → 0`。
- `hashCanonicalJson(x) = sha256Hex(canonicalJson(x))`；golden `ComputePlan` 哈希不含
  运行时注入的 `eval` 函数（该函数不可序列化，JSON Schema 不作字段校验）。
- T09 缓存键 `semanticCacheKey(semantic) = semanticHash + ":" + COMPILER_VERSION`。

**回填流程**：T23 先写占位 golden（允许空串或 `"<pending>"`），T09 编译成功后按上表计算并
回填，双向一致（编译结果与夹具 golden 相等）；缓存命中不改变产物。

## 5. 校验与诊断

- 夹具加载后先 `validateModelDocument(document)`；`expectedDiagnostics` 非空时，
  期望编译被阻断且诊断码集合一致；诊断的 `path`（JSON Pointer）与 `origin`（块/端口）须可定位。
- 冻结诊断码：`E_LOOP_NO_STATE`、`E_DISCRETE_SRC`、`E_GOTO_TAG`、`E_COMPUTE_STATE`、
  `E_RATE` 为阻断错误；`W_DYNAMIC_FLOW` 为不阻断警告，进入 `flow.warnings` 与 `CodegenReport.warnings`。
- 等价性用例（Goto-From 对照、两份不同 `view`）断言两侧 `computePlanHash` 相同。

## 6. 可用工具与导入约定

根 `tsconfig.json` 已冻结 `paths`：`@ode/contracts` → `packages/contracts/src/index.ts`，
`@ode/contracts/*` → `packages/contracts/src/*`。推荐统一用：

```ts
import type { ComputePlan, Diagnostic, SolverRuntime } from '@ode/contracts';
import { semanticHash, validateComputePlan } from '@ode/contracts';
```

也可按相对路径直接从 `packages/contracts/src/{ir,pipeline,runtime,constants,schema,semanticHash}.ts`
导入子模块；`@ode/contracts` 是全部导出的 barrel。契约目录在 G0 之后只读。

- Schema 校验：`validateModelDocument` / `validateComputePlan` / `validateExecutablePlan` /
  `validateFrame`、`createValidator(name)`、`formatViolations(report)`、`requiredFields(name)`、
  `getSchema(name)`、`assertValid(name, value)`。
- 语义哈希：`semanticHash` / `normalizeSemantic` / `canonicalJson` / `hashCanonicalJson` /
  `sha256Hex` / `semanticCacheKey` / `compilerCacheKey`。
- 阶段签名：`CompilerPipeline` 与各 `*Stage` 类型别名（只冻结类型，实现由 T02–T09 写入）。
- 统一脚本：`pnpm -w typecheck` / `lint` / `test` / `test:e2e` / `verify`；
  基线一致性检查用 `pnpm -w run audit`（`pnpm -w audit` 与 pnpm 内建同名命令冲突）。
