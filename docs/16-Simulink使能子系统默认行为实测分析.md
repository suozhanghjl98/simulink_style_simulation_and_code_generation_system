# Simulink 使能子系统默认行为结论

## 1. 默认行为

**默认语义为「状态保持 + 输出保持」：禁用后既不归零，也不回到初始值。**

| 配置项 | 所在模块 | 默认值 | 结论 |
| --- | --- | --- | --- |
| `States when enabling`（`StatesWhenEnabling`） | `Enable` 端口 | `held` | 禁用期间内部状态不更新；重新使能时从旧状态继续 |
| `Output when disabled`（`OutputWhenDisabled`） | `Outport` | `held` | 禁用步输出保持最后一次使能步的值 |
| `Initial output` | `Outport` | `[]` | 首次使能前的输出；无法从合法上游继承时取 `double(0)` |

- 禁用步：子系统内部计算与状态写回整体跳过；对外输出维持上一使能步的值，无清零、无复归初值。
- 首次使能前：输出为初值（默认 0）。

## 2. `Enable` 设为 `reset` 时

- `States when enabling = reset` 只改变**重新使能首步的内部状态**，不改变**禁用步的输出策略**。
- 禁用步：不复位内部状态、不改动输出，仅清除活动标志。
- 重新使能首步：先按计算顺序把子系统内状态复位到初值，再执行本步计算；若未经历至少一步禁用（连续使能），不触发复位。
- 禁用期间输出仍为 `held`，保持最后一次使能步的值；如需禁用期间回到初值，须另设 Outport `Output when disabled = reset`。

## 3. 策略组合结论

| `States when enabling` | `Output when disabled` | 禁用期间输出 | 重新使能首步 |
| --- | --- | --- | --- |
| `held`（默认） | `held`（默认） | 保持最后一次使能步输出 | 从旧状态继续 |
| `held` | `reset` | 恒为 `Initial output` | 从旧状态继续 |
| `reset` | `held` | 保持最后一次使能步输出 | 状态先复位到初值再计算 |
| `reset` | `reset` | 恒为 `Initial output` | 状态先复位到初值再计算 |

- `States when enabling` 属于 `Enable`，对整个子系统生效，嵌套时子级覆盖父级；`Output when disabled` 与 `Initial output` 属于 `Outport`，可逐端口独立配置。
- 条件子系统输出连接 `Merge` 块时必须设 `Output when disabled = held`。

## 4. 本系统语义口径

- 默认：`statesWhenEnabling = hold`、`disabledOutput = hold`、`initialOutput = 0`。
- 输出保持值与内部状态保持值相互独立，不得共用同一存储。
- `reset` 状态策略由守卫活动位实现：禁用步仅清活动位，重新使能首步在计算前复位状态；连续使能不复位。
- `disabledOutput = reset` 时，禁用步输出恒为 `initialOutput`。
