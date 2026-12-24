/** 单测辅助：构造与 blockspecs/functions.ts 同口径的 FunctionRegistry 与 ParseContext */
import type { FunctionRegistry, FunctionSpec } from '@ode/contracts';
import type { ParseContext } from '../../compiler/src/body/parser';
import { FUNCTION_SPEC_LIST } from '../../blockspecs/src/functions';

export function makeFunctionRegistry(): FunctionRegistry {
  const specs: Readonly<Record<string, FunctionSpec>> = Object.freeze(
    Object.fromEntries(FUNCTION_SPEC_LIST.map((spec) => [spec.id, spec])),
  );
  return {
    specs,
    get: (id) => specs[id],
    has: (id) => specs[id] !== undefined,
    list: () => FUNCTION_SPEC_LIST,
  };
}

export function makeCtx(
  overrides: Partial<ParseContext> = {},
): ParseContext {
  return {
    blockId: 'test_block',
    constants: {},
    inputs: [],
    tunableNames: [],
    registry: makeFunctionRegistry(),
    ...overrides,
  };
}
