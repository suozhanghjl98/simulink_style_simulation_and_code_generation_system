/**
 * 双方言共用 ShapeTable（符号 → ShapeSpec 不可变映射，无全局可变状态）。
 *
 * 依据：docs/15 §2.1–2.3、§3 与 docs/14 §2.2、§3.3（R7/R24/R25/R26/R27）。
 * - 形状经 formatShape(parseShape(...)) 归一化：scalar ≡ vec[1] ≡ mat[1,1]、vec[N] ≡ mat[N,1]；
 *   单行 mat[1,N] 与单列 mat[N,1] 保持独立等价类，禁止自动转换。
 * - 符号冲突报 E_SHAPE（带 offset）；dtype 冲突报 E_TYPE_CONFLICT；
 *   绝对资源上限由 contracts.checkShapeLimits 统一检查，超限报 E_SHAPE_RANGE。
 * - 每次 register 返回新的 ShapeTable 实例，绝不修改既有实例。
 */
import {
  MAX_DYNAMIC_SIGNAL_ELEMENTS,
  MAX_ROM_ELEMENTS,
  checkShapeLimits,
  equivalentShape,
  formatShape,
  parseShape,
  shapeSize,
  ShapeError,
  type DataType,
  type ShapeSpec,
} from '@ode/contracts';
import { TensorError, withOffset, type Offset } from './diagnostics';

export type ShapeRole = 'parameter' | 'constant' | 'input' | 'output' | 'local';

export interface ShapeEntry {
  readonly name: string;
  /** 归一化后的 ShapeSpec */
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
  readonly role: ShapeRole;
  readonly offset?: Offset;
}

export interface RegisterShapeOptions {
  readonly name: string;
  readonly shape: ShapeSpec;
  readonly dtype?: DataType;
  readonly role: ShapeRole;
  readonly offset?: Offset;
}

const DEFAULT_ELEMENT_DTYPE: DataType = 'float64';

function isRomRole(role: ShapeRole): boolean {
  return role === 'parameter' || role === 'constant';
}

/** 图层连线归一化等价类判定（R26）：仅等价类相等为真，不做需复制的广播 */
export function requireEquivalentShape(
  from: ShapeSpec,
  to: ShapeSpec,
  offset: Offset,
): ShapeSpec {
  try {
    if (!equivalentShape(from, to)) {
      throw new ShapeError('E_SHAPE', `连线形状 ${from} 与 ${to} 不属于同一归一化等价类`);
    }
    return formatShape(parseShape(to));
  } catch (err) {
    throw withOffset(
      err,
      offset,
      '图连线仅接受归一化等价类直连（scalar ≡ vec[1] ≡ mat[1,1]、vec[N] ≡ mat[N,1]）；需复制的广播须经 Compute 显式表达',
    );
  }
}

export class ShapeTable {
  private readonly map: ReadonlyMap<string, ShapeEntry>;

  constructor(entries: Iterable<ShapeEntry> | Map<string, ShapeEntry> = []) {
    if (entries instanceof Map) {
      this.map = new Map<string, ShapeEntry>(entries);
    } else {
      this.map = new Map<string, ShapeEntry>(
        Array.from(entries, (entry) => [entry.name, entry] as const),
      );
    }
  }

  static empty(): ShapeTable {
    return new ShapeTable();
  }

  /** 登记符号；同名同形同 dtype 幂等，形状或 dtype 冲突报错 */
  register(options: RegisterShapeOptions): ShapeTable {
    const { name, shape, role, offset = { start: 0, end: 0 } } = options;
    const dtype = options.dtype ?? DEFAULT_ELEMENT_DTYPE;
    let canonical: ShapeSpec;
    try {
      if (typeof name !== 'string' || name.length === 0) {
        throw new ShapeError('E_SHAPE', '符号名不能为空');
      }
      canonical = formatShape(parseShape(shape));
      const size = shapeSize(canonical);
      if (isRomRole(role)) {
        if (size > MAX_ROM_ELEMENTS) {
          throw new ShapeError('E_SHAPE_RANGE', `只读常量 ROM / 参数数组元素数 ${size} 超过 MAX_ROM_ELEMENTS = ${MAX_ROM_ELEMENTS}`);
        }
      } else if (size > MAX_DYNAMIC_SIGNAL_ELEMENTS) {
        throw new ShapeError('E_SHAPE_RANGE', `动态信号元素数 ${size} 超过 MAX_DYNAMIC_SIGNAL_ELEMENTS = ${MAX_DYNAMIC_SIGNAL_ELEMENTS}`);
      }
    } catch (err) {
      throw withOffset(err, offset);
    }

    const existing = this.map.get(name);
    if (existing) {
      if (existing.shape !== canonical) {
        throw withOffset(
          new ShapeError('E_SHAPE', `符号 '${name}' 形状冲突：已登记 ${existing.shape}，重复登记 ${canonical}`),
          offset,
          '禁止单行↔单列自动转换；请显式转置或确保两端归一化形状一致',
        );
      }
      if (existing.dtype !== dtype) {
        throw new TensorError(
          'E_TYPE_CONFLICT',
          `符号 '${name}' 元素类型冲突：已登记 ${existing.dtype}，重复登记 ${dtype}`,
          offset,
          '禁止跨精度隐式提升，请用 T(x) 显式转换',
        );
      }
      if (existing.role === role) {
        return this;
      }
    }

    const entry: ShapeEntry = {
      name,
      shape: canonical,
      dtype,
      role,
      ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
    };
    const next = new Map<string, ShapeEntry>(this.map);
    next.set(name, entry);
    return new ShapeTable(next);
  }

  registerInput(name: string, shape: ShapeSpec, dtype?: DataType, offset?: Offset): ShapeTable {
    return this.register({ name, shape, dtype, role: 'input', offset });
  }

  registerOutput(name: string, shape: ShapeSpec, dtype?: DataType, offset?: Offset): ShapeTable {
    return this.register({ name, shape, dtype, role: 'output', offset });
  }

  registerParameter(name: string, shape: ShapeSpec, dtype?: DataType, offset?: Offset): ShapeTable {
    return this.register({ name, shape, dtype, role: 'parameter', offset });
  }

  registerConstant(name: string, shape: ShapeSpec, dtype?: DataType, offset?: Offset): ShapeTable {
    return this.register({ name, shape, dtype, role: 'constant', offset });
  }

  registerLocal(name: string, shape: ShapeSpec, dtype?: DataType, offset?: Offset): ShapeTable {
    return this.register({ name, shape, dtype, role: 'local', offset });
  }

  has(name: string): boolean {
    return this.map.has(name);
  }

  get(name: string): ShapeEntry | undefined {
    return this.map.get(name);
  }

  shapeOf(name: string): ShapeSpec | undefined {
    return this.map.get(name)?.shape;
  }

  dtypeOf(name: string): DataType | undefined {
    return this.map.get(name)?.dtype;
  }

  roleOf(name: string): ShapeRole | undefined {
    return this.map.get(name)?.role;
  }

  /** 查询已登记符号；未绑定报 E_BODY_SYNTAX 并列出可用符号（R24） */
  require(name: string, offset: Offset): ShapeEntry {
    const entry = this.map.get(name);
    if (!entry) {
      const available = Array.from(this.map.keys()).sort().join(', ');
      throw new TensorError(
        'E_BODY_SYNTAX',
        `未绑定符号 '${name}'${available ? `；可用符号：${available}` : '（符号表为空）'}`,
        offset,
        '未声明名字须存在于全局 parameters 中并由自由符号规则自动推定',
      );
    }
    return entry;
  }

  entries(): readonly ShapeEntry[] {
    return Array.from(this.map.values());
  }

  shapes(): Record<string, ShapeSpec> {
    const out: Record<string, ShapeSpec> = {};
    for (const entry of this.map.values()) out[entry.name] = entry.shape;
    return out;
  }

  /** 动态标量槽位总数（参数/常量 ROM 不占运行期槽位） */
  totalSlots(): number {
    let sum = 0;
    for (const entry of this.map.values()) {
      if (!isRomRole(entry.role)) sum += shapeSize(entry.shape);
    }
    return sum;
  }

  /** 单只读常量 ROM / 参数数组的最大元素数 */
  romElements(): number {
    let max = 0;
    for (const entry of this.map.values()) {
      if (isRomRole(entry.role)) max = Math.max(max, shapeSize(entry.shape));
    }
    return max;
  }

  /** 单动态信号的最大元素数 */
  dynamicSignalElements(): number {
    let max = 0;
    for (const entry of this.map.values()) {
      if (!isRomRole(entry.role)) max = Math.max(max, shapeSize(entry.shape));
    }
    return max;
  }

  /** 按 contracts.checkShapeLimits 检查绝对资源上限，超限报 E_SHAPE_RANGE */
  checkLimits(offset: Offset, extra: { loopBound?: number; totalSlots?: number } = {}): void {
    try {
      checkShapeLimits({
        dynamicSignalElements: this.dynamicSignalElements(),
        romElements: this.romElements(),
        totalSlots: this.totalSlots() + (extra.totalSlots ?? 0),
        ...(extra.loopBound !== undefined ? { loopBound: extra.loopBound } : {}),
      });
    } catch (err) {
      throw withOffset(err, offset, '请分块或拆分大表，避免超出绝对资源上限');
    }
  }
}
