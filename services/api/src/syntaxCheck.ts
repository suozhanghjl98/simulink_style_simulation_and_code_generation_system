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
  return ({ body, language, parameterNames }) => {
    // 单块语法检查从请求携带当前模型的参数名（全局参数 + 子模块局部参数），
    // 为这些已声明名称填占位值；ODEPy def 中声明的 const 形参同样占位。
    const constants: Record<string, number> = {};
    for (const name of parameterNames ?? []) constants[name] = 1;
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
    // 与整模型编译一致的 const.<name> 弃用告警（非阻断）
    const re = /\bconst\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(body)) !== null) {
      const lineStart = body.lastIndexOf('\n', match.index) + 1;
      if (body.slice(lineStart, match.index).includes('#')) continue;
      const name = match[1]!;
      diagnostics.push(makeDiagnostic(
        'W_DEPRECATED_CONST_PREFIX',
        `const.${name} 写法已弃用，请直接使用全局参数名 ${name}`,
        '/params/body',
        { origin: { blockId: 'syntax-check' }, offset: { start: match.index, end: match.index + match[0].length } },
      ));
    }
    return {
      ok: diagnostics.every((item) => item.severity !== 'error'),
      diagnostics,
    };
  };
}
