/**
 * T20 自测用 mock：EditorAdapter 定位与后端权威编译诊断。
 * 不 import 同批其它卡实现，也不 import 编译器包。
 */
import type {
  AppStore,
  BlockRegistry,
  CanvasNode,
  Command,
  Diagnostic,
  DiagnosticOrigin,
  EditorAdapter,
  ModelDocument,
} from '@ode/contracts';
import { makeDiagnostic } from '@ode/contracts';
import type { CompileDiagnosticsRequest, DiagnosticSource } from './types';

export interface MockEditorAdapter extends EditorAdapter {
  readonly focusCalls: DiagnosticOrigin[];
  readonly locateCalls: string[];
  readonly nodes: readonly CanvasNode[];
}

/** mock 受控画布：focus/locate 只记录调用，不做画布渲染 */
export function createMockEditorAdapter(nodes: readonly CanvasNode[] = []): MockEditorAdapter {
  const focusCalls: DiagnosticOrigin[] = [];
  const locateCalls: string[] = [];
  const handlers = new Set<(cmd: Command) => void>();
  return {
    nodes,
    focusCalls,
    locateCalls,
    mount(_container: unknown, _store: AppStore, _registry: BlockRegistry): void {},
    render(_document: ModelDocument): void {},
    destroy(): void {
      handlers.clear();
    },
    subscribe(handler: (cmd: Command) => void): () => void {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    focus(origin: DiagnosticOrigin): void {
      focusCalls.push({ ...origin });
    },
    locate(id: string): CanvasNode | undefined {
      locateCalls.push(id);
      return nodes.find((node) => node.id === id);
    },
  };
}

export interface MockDiagnosticSource extends DiagnosticSource {
  readonly requests: CompileDiagnosticsRequest[];
}

/** mock 后端：诊断列表由响应函数产生，前端拿到的就是权威结果 */
export function createMockDiagnosticSource(
  respond: (
    request: CompileDiagnosticsRequest,
  ) => readonly Diagnostic[] = () => [],
): MockDiagnosticSource {
  const requests: CompileDiagnosticsRequest[] = [];
  return {
    requests,
    compile(request) {
      requests.push({ ...request });
      return respond(request);
    },
  };
}

/** mock 诊断夹具：覆盖参数字段、块/端口 origin 与函数体 offset 字符区间 */
export const COMPUTE_BODY = 'def f(u):\n    return add(u, 2)\n';

export function mockDiagnostics(): Diagnostic[] {
  return [
    makeDiagnostic('E_RATE', '采样周期不是 T_min 的整数倍', '/semantic/blocks/0/params/ts', {
      origin: { blockId: 'zoh1', port: 'u' },
    }),
    makeDiagnostic('E_LOOP_NO_STATE', '组合环缺少状态元件', '/semantic/lines/2/to/port', {
      origin: { blockId: 'c1', port: 'y' },
    }),
    makeDiagnostic('E_COMPUTE_STATE', '函数体不得声明持久变量', '/semantic/blocks/2/params/body', {
      origin: { blockId: 'c1', port: 'u' },
      offset: { start: 17, end: 23 },
    }),
    makeDiagnostic('W_DYNAMIC_FLOW', '循环展开长度不可静态确定', '/semantic/blocks/2/params/body', {
      origin: { blockId: 'c1' },
      offset: { start: 0, end: 15 },
    }),
  ];
}
