/**
 * 函数体语法检查的权威实现（由 demo/编排层注入 API）。
 *
 * 复用编译器与 ODEPy 的 parseBodyForLanguage 管线，不另写一套语法识别；
 * 仅做单块函数体级别的语法/受限算子/持久状态检查，不推导整模型端口与图拓扑。
 */
import { makeDiagnostic, type Diagnostic } from '@ode/contracts';
import { functionRegistry } from '../../../packages/blockspecs/src/index';
import { parseBodyForLanguage } from '../../../packages/odepy/src/dispatch';
import { parseOdePyProgram } from '../../../packages/odepy/src/parser';
import type { SyntaxChecker } from './types';

export function createSyntaxChecker(): SyntaxChecker {
  return ({ body, language }) => {
    // 单块语法检查没有模型级常量表；为 def 中声明的 const 参数填占位值，
    // 避免合法的 ODEPy 签名被误报为「不是编译器常量」（模型级绑定仍由整模型编译校验）。
    const constants: Record<string, number> = {};
    if (language === 'odepy') {
      const { ast } = parseOdePyProgram(body);
      for (const param of ast.function?.params ?? []) {
        if (param.isConst) constants[param.name] = 1;
      }
    }
    const parsed = parseBodyForLanguage(body, language, {
      blockId: 'syntax-check',
      constants,
      inputs: [],
      tunableNames: [],
      registry: functionRegistry,
    });
    const diagnostics: Diagnostic[] = parsed.violations.map((violation) =>
      makeDiagnostic(violation.code, violation.message, '/params/body', {
        origin: { blockId: 'syntax-check', ...(violation.port ? { port: violation.port } : {}) },
        offset: { start: violation.start, end: violation.end },
      }),
    );
    return {
      ok: diagnostics.every((item) => item.severity !== 'error'),
      diagnostics,
    };
  };
}
