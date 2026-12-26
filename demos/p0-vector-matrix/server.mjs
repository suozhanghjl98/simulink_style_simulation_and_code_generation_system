#!/usr/bin/env node
/**
 * P0 向量与矩阵原生支持 —— 面向用户的可交互 demo 项目服务。
 *
 * 运行：pnpm -w run demo:vector-matrix
 * 访问：http://127.0.0.1:4175/
 *
 * 服务端直接调用真实实现（packages/contracts/src/shape.ts、semanticHash.ts、
 * schema.ts、constants.ts 与 packages/blockspecs/src/blocks.ts），前端不重复实现规则。
 */
import { registerHooks } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_DIR = path.join(ROOT, 'demos', 'p0-vector-matrix', 'public');
const CASES_DIR = path.join(ROOT, 'demos', 'p0-vector-matrix', 'cases');
const HOST = process.env.DEMO_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DEMO_PORT ?? 4175);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@ode/contracts') {
      return {
        url: pathToFileURL(path.join(ROOT, 'packages', 'contracts', 'src', 'index.ts')).href,
        shortCircuit: true,
      };
    }
    if (specifier.startsWith('.') && context.parentURL !== undefined) {
      const parent = fileURLToPath(context.parentURL);
      let candidate = path.resolve(path.dirname(parent), specifier);
      if (path.extname(candidate) === '' && fs.existsSync(`${candidate}.ts`)) {
        candidate = `${candidate}.ts`;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const raw = fs.readFileSync(fileURLToPath(url), 'utf8');
      const source = raw.replace(
        /(from\s+['"][^'"]+\.json['"])(?!\s+with)/g,
        "$1 with { type: 'json' }",
      );
      return { format: 'module-typescript', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const C = await import('../../packages/contracts/src/index.ts');
const { COMPUTE_SPEC, validateBlockParams } = await import('../../packages/blockspecs/src/blocks.ts');
const Ajv = (await import('ajv')).default;
const odemDocumentSchema = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'packages', 'contracts', 'schema', 'OdemDocument.schema.json'), 'utf8'),
);
const validateOdem = new Ajv({ allErrors: true, strict: false, validateSchema: false }).compile(odemDocumentSchema);

/** demo 级形状静态检查：仅组合 P0 形状原语与诊断载体，未接入编译器（P2 范围） */
function staticShapeCheck(doc) {
  const diagnostics = [];
  const offsets = doc.offsets ?? {};
  const add = (code, message, key) => {
    diagnostics.push(C.shapeDiagnostic(code, message, offsets[key]));
  };
  const shapesOf = new Map();
  for (const decl of doc.inputs ?? []) shapesOf.set(`input:${decl.name}`, decl.shape ?? 'scalar');
  for (const decl of doc.outputs ?? []) shapesOf.set(`output:${decl.name}`, decl.shape ?? 'scalar');
  for (const decl of doc.ports ?? []) shapesOf.set(`${decl.block}:${decl.port}`, decl.shape ?? 'scalar');

  for (const line of doc.lines ?? []) {
    const fromKey = `${line.from.block}:${line.from.port}`;
    const toKey = `${line.to.block}:${line.to.port}`;
    const from = shapesOf.get(fromKey) ?? 'scalar';
    const to = shapesOf.get(toKey) ?? 'scalar';
    if (!C.equivalentShape(from, to)) {
      add('E_SHAPE', `连线 ${line.id}: 源 ${from} 与目标 ${to} 不属于归一化等价类`, line.id);
    }
    if (line.shape !== undefined && !C.equivalentShape(line.shape, from)) {
      add('E_SHAPE', `连线 ${line.id}: 声明形状 ${line.shape} 与源端口 ${from} 冲突`, line.id);
    }
    try {
      C.normalizeLegacyShape(line.type, line.dimension);
    } catch (err) {
      if (err instanceof C.ShapeError) add(err.code, err.message, 'legacy');
    }
  }
  for (const [name, param] of Object.entries(doc.parameters ?? {})) {
    const inferred = C.inferArrayShape(param.value);
    if (param.shape !== undefined && !C.equivalentShape(inferred, param.shape)) {
      add('E_SHAPE', `参数 ${name}: 数组初值推导为 ${inferred}，与声明 ${param.shape} 不符`, `param:${name}`);
    }
  }
  const totalSlots = (doc.lines ?? []).reduce((sum, line) => sum + C.shapeSize(line.shape ?? 'scalar'), 0);
  const romElements = Object.values(doc.parameters ?? {}).reduce(
    (sum, p) => sum + C.shapeSize(C.inferArrayShape(p.value)),
    0,
  );
  const dynamicSignalElements = (doc.lines ?? []).reduce(
    (max, line) => Math.max(max, C.shapeSize(line.shape ?? 'scalar')),
    0,
  );
  try {
    C.checkShapeLimits({ dynamicSignalElements, romElements, totalSlots });
  } catch (err) {
    if (err instanceof C.ShapeError) add(err.code, err.message, 'limits');
  }
  return {
    diagnostics,
    summary: {
      lines: (doc.lines ?? []).length,
      parameters: Object.keys(doc.parameters ?? {}).length,
      totalSlots,
      romElements,
      dynamicSignalElements,
    },
  };
}

function api(action, payload = {}) {
  switch (action) {
    case 'constants':
      return {
        SHAPE_SPEC_DESCRIPTION: C.SHAPE_SPEC_DESCRIPTION,
        SHAPE_PATTERN: String(C.SHAPE_PATTERN),
        MAX_STATIC_DIM: C.MAX_STATIC_DIM,
        MAX_STATIC_STATEMENTS: C.MAX_STATIC_STATEMENTS,
        MAX_DYNAMIC_SIGNAL_ELEMENTS: C.MAX_DYNAMIC_SIGNAL_ELEMENTS,
        MAX_ROM_ELEMENTS: C.MAX_ROM_ELEMENTS,
        MAX_TOTAL_SLOTS: C.MAX_TOTAL_SLOTS,
        MODEL_MAX_LOOP: C.MODEL_MAX_LOOP,
        E_INDEX_OOB: C.E_INDEX_OOB,
        E_SHAPE: C.EXTENDED_DIAGNOSTIC_CODES.E_SHAPE,
        E_SHAPE_RANGE: C.EXTENDED_DIAGNOSTIC_CODES.E_SHAPE_RANGE,
        E_SHAPE_SEVERITY: C.DIAGNOSTIC_SEVERITY.E_SHAPE,
        E_SHAPE_RANGE_SEVERITY: C.DIAGNOSTIC_SEVERITY.E_SHAPE_RANGE,
        languageEnum: COMPUTE_SPEC.params.properties.language.enum,
      };

    case 'parseShape': {
      const canonical = C.parseShape(payload.spec);
      return {
        canonical,
        formatted: C.formatShape(canonical),
        size: C.shapeSize(canonical),
        slots: Array.from({ length: C.shapeSize(canonical) }, (_, i) => ({
          slot: i,
          row: Math.floor(i / canonical.cols),
          col: i % canonical.cols,
        })),
      };
    }
    case 'normalizeLegacyShape': {
      const spec = C.normalizeLegacyShape(payload.type, payload.dimension);
      return { spec, size: C.shapeSize(spec) };
    }
    case 'equivalentShape':
      return { equivalent: C.equivalentShape(payload.a, payload.b) };
    case 'canBroadcast': {
      const result = C.canBroadcast(payload.a, payload.b);
      return { result, size: result === null ? 0 : result.rows * result.cols };
    }
    case 'inferArrayShape': {
      const spec = C.inferArrayShape(payload.value);
      return { spec, size: C.shapeSize(spec) };
    }
    case 'checkShapeLimits': {
      C.checkShapeLimits(payload);
      return { ok: true };
    }
    case 'shapeDiagnostic':
      return C.shapeDiagnostic(payload.code, payload.message, payload.offset);

    case 'schemaValidate': {
      const name = payload.name;
      const value = payload.value;
      if (name === 'OdemDocument') {
        const valid = validateOdem(value);
        return {
          valid,
          violations: valid ? [] : validateOdem.errors.map((e) => ({
            path: e.instancePath || '/',
            message: e.message,
          })),
        };
      }
      const validator = {
        ModelDocument: C.validateModelDocument,
        ComputePlan: C.validateComputePlan,
        ExecutablePlan: C.validateExecutablePlan,
      }[name];
      if (!validator) throw new Error(`未知 Schema：${name}`);
      const report = validator(value);
      return { valid: report.valid, violations: report.errors.map((e) => ({ path: e.path, message: e.message })) };
    }
    case 'semanticInfo': {
      const semantic = payload.semantic;
      const normalized = C.normalizeSemantic(semantic);
      return {
        normalizedParameters: normalized.parameters,
        hash: C.semanticHash(semantic),
        normalizedHasShape: JSON.stringify(normalized).includes('"shape"'),
      };
    }
    case 'languageCheck': {
      const language = payload.language;
      return {
        valid: validateBlockParams(COMPUTE_SPEC, { body: 'y = u', language }).valid,
        enum: COMPUTE_SPEC.params.properties.language.enum,
      };
    }
    case 'staticShapeCheck':
      return staticShapeCheck(payload.doc);
    default:
      throw new Error(`未知 action：${action}`);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'POST' && url.pathname === '/api/check') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { action, payload } = JSON.parse(body);
      const result = api(action, payload);
      res.writeHead(200, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      res.writeHead(200, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({
        ok: false,
        error: {
          code: err?.code ?? 'E_ERROR',
          message: err?.message ?? String(err),
        },
      }));
    }
    return;
  }
  let filePath;
  if (url.pathname.startsWith('/cases/')) {
    const name = path.basename(url.pathname);
    filePath = path.join(CASES_DIR, name);
  } else {
    const rel = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
    filePath = path.join(PUBLIC_DIR, rel);
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`P0 向量与矩阵 demo 项目已启动：http://${HOST}:${PORT}/`);
});
