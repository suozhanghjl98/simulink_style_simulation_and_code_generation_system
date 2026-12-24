/**
 * 代码生成页：一级菜单独立页面（#/codegen）。
 *
 * 纪律：
 * - 设置项唯一来源为当前 ModelDocument 的 semantic.config.codegen，经原子命令写回；
 * - 生成结果、报告与诊断一律来自后端生成作业，本页不推导语义、不本地生成代码；
 * - 生成前由装配层执行「同步模型 → 编译门禁 → 提交生成作业」。
 */
import { createElement, useState, useSyncExternalStore, type ChangeEvent, type ReactElement } from 'react';
import type { CodegenConfig, ModelDocument } from '@ode/contracts';
import {
  CollapsedPanelRail,
  CollapsiblePanelHead,
  PANEL_RAIL_WIDTH,
  PanelResizeHandle,
} from '../ui/panelResize';
import type { AppStoreHandle } from '../store';
import type { ModelUiState, ModelUiStore } from '../ui/diagnostics';
import type { CodegenState, CodegenStore } from '../ui/codegen';

export interface CodegenPageServices {
  readonly store: AppStoreHandle;
  readonly modelUi: ModelUiStore;
  readonly codegen: CodegenStore;
  updateCodegenConfig(patch: Partial<CodegenConfig>): void;
  generateCode(): Promise<boolean>;
  downloadCodegenFile(name?: string): boolean;
}

export interface CodegenPageProps {
  services: CodegenPageServices;
}

const INT_OPTIONS: readonly string[] = ['int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32'];
const FLOAT_OPTIONS: readonly string[] = ['float32', 'float64'];

const STATUS_TEXT: Record<CodegenState['status'], string> = {
  idle: '待生成',
  generating: '生成中…',
  success: '已生成',
  failed: '生成失败',
};

function compileText(ui: ModelUiState): string {
  if (ui.compile === 'compiling') return '编译中';
  if (ui.compile === 'compiled') return '已编译';
  if (ui.compile === 'failed') return '编译失败';
  return '待编译';
}

interface TargetOption {
  readonly id: string;
  readonly label: string;
  readonly definitionId?: string;
}

/** 根作用域 Subsystem 实例清单：仅从语义文档派生，不写端口/块类型字面量推断 */
function targetOptions(document: ModelDocument): TargetOption[] {
  const subsystems = document.semantic.subsystems ?? {};
  const nodes = document.view?.nodes ?? [];
  return document.semantic.blocks
    .filter((block) => block.type === 'Subsystem')
    .map((block) => {
      const params = block.params as Record<string, unknown> | undefined;
      const definitionId = typeof params?.definition === 'string' ? params.definition : undefined;
      const definitionName = definitionId ? subsystems[definitionId]?.name : undefined;
      const viewLabel = nodes.find((node) => node.id === block.id)?.label;
      const label = viewLabel || definitionName || block.id;
      return { id: block.id, label, ...(definitionId ? { definitionId } : {}) };
    });
}

function SettingsPanel(props: {
  services: CodegenPageServices;
  document: ModelDocument;
  config: CodegenConfig;
  needsCompile: boolean;
  compile: string;
  onCollapse: () => void;
}): ReactElement {
  const { services, document, config, needsCompile, compile, onCollapse } = props;
  const targets = new Set(config.targets);
  const options = targetOptions(document);
  const selected = options.find((option) => targets.has(option.id));
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['当前目标', selected ? `${selected.label} (${selected.id})` : '未选择'],
    ['子模块定义', selected?.definitionId ?? '-'],
    ['默认整数类型', config.defaultInt ?? 'int32'],
    ['默认浮点类型', config.defaultFloat ?? 'float64'],
    ['编译状态', needsCompile ? '待编译' : compile],
    ['语义状态', needsCompile ? '已修改，生成前将重新编译' : '与最新编译一致'],
  ];
  return createElement(
    'section',
    { className: 'panel codegen-settings', 'data-testid': 'codegen-settings' },
    createElement(CollapsiblePanelHead, {
      title: '生成设置',
      arrow: '«',
      collapseLabel: '折叠生成设置',
      testId: 'collapse-codegen-left-panel-button',
      onCollapse,
    }),
    createElement('div', { className: 'codegen-field' },
      createElement('span', { className: 'codegen-label' }, '生成目标（子模块）'),
      createElement(
        'div',
        { className: 'codegen-target-list', 'data-testid': 'codegen-target-list', role: 'radiogroup' },
        createElement(
          'label',
          { className: 'codegen-target-item' },
          createElement('input', {
            type: 'radio',
            name: 'codegen-target',
            'data-testid': 'codegen-target-none',
            checked: config.targets.length === 0,
            onChange: () => services.updateCodegenConfig({ targets: [] }),
          }),
          createElement('span', null, '不生成代码'),
        ),
        ...options.map((option) =>
          createElement(
            'label',
            { key: option.id, className: 'codegen-target-item' },
            createElement('input', {
              type: 'radio',
              name: 'codegen-target',
              'data-testid': `codegen-target-${option.id}`,
              checked: targets.has(option.id),
              onChange: () => services.updateCodegenConfig({ targets: [option.id] }),
            }),
            createElement(
              'span',
              { className: 'codegen-target-name', title: option.id },
              option.label,
              createElement('small', { className: 'codegen-target-id' }, option.id),
            ),
          ),
        ),
      ),
      options.length === 0
        ? createElement('p', { className: 'codegen-hint' }, '当前模型尚无子模块：先在建模页打包为子模块，再选择生成目标。')
        : null,
    ),
    createElement('div', { className: 'codegen-field-grid' },
      createElement(
        'label',
        { className: 'codegen-field' },
        createElement('span', { className: 'codegen-label' }, '默认整数类型'),
        createElement(
          'select',
          {
            'data-testid': 'codegen-default-int',
            value: config.defaultInt ?? 'int32',
            onChange: (event: ChangeEvent<HTMLSelectElement>) =>
              services.updateCodegenConfig({
                defaultInt: event.target.value as CodegenConfig['defaultInt'],
              }),
          },
          ...INT_OPTIONS.map((value) =>
            createElement('option', { key: value, value }, value),
          ),
        ),
      ),
      createElement(
        'label',
        { className: 'codegen-field' },
        createElement('span', { className: 'codegen-label' }, '默认浮点类型'),
        createElement(
          'select',
          {
            'data-testid': 'codegen-default-float',
            value: config.defaultFloat ?? 'float64',
            onChange: (event: ChangeEvent<HTMLSelectElement>) =>
              services.updateCodegenConfig({
                defaultFloat: event.target.value as CodegenConfig['defaultFloat'],
              }),
          },
          ...FLOAT_OPTIONS.map((value) =>
            createElement('option', { key: value, value }, value),
          ),
        ),
      ),
    ),
    createElement(
      'dl',
      { className: 'summary-list codegen-config-summary', 'data-testid': 'codegen-config-summary' },
      ...rows.flatMap(([key, value]) => [
        createElement('dt', { key: `k-${key}` }, key),
        createElement('dd', { key: `v-${key}` }, value),
      ]),
    ),
  );
}

function CodePreview(props: {
  state: CodegenState;
  onSelectFile(name: string): void;
}): ReactElement {
  const { state, onSelectFile } = props;
  const active = state.files.find((file) => file.name === state.activeFile) ?? state.files[0];
  return createElement(
    'div',
    { className: 'codegen-preview-wrap' },
    state.files.length > 0
      ? createElement(
          'div',
          { className: 'codegen-file-tabs', 'data-testid': 'codegen-file-tabs', role: 'tablist' },
          ...state.files.map((file) =>
            createElement(
              'button',
              {
                key: file.name,
                type: 'button',
                role: 'tab',
                className: 'codegen-file-tab',
                'data-testid': `codegen-file-tab-${file.name}`,
                'aria-selected': String(active?.name === file.name),
                onClick: () => onSelectFile(file.name),
              },
              file.name,
            ),
          ),
        )
      : null,
    active
      ? createElement(
          'pre',
          { className: 'codegen-code', 'data-testid': 'codegen-code' },
          ...active.content.split('\n').map((line, index) =>
            createElement(
              'div',
              { key: String(index), className: 'codegen-code-line' },
              createElement('span', { className: 'codegen-line-no' }, String(index + 1)),
              createElement('code', null, line || ' '),
            ),
          ),
        )
      : createElement(
          'div',
          { className: 'codegen-empty', 'data-testid': 'codegen-empty' },
          state.status === 'generating'
            ? '正在生成 C99 代码…'
            : state.status === 'failed'
              ? '生成失败，请查看右侧诊断。'
              : '尚未生成代码：选择生成目标后点击「生成 C99 代码」。',
        ),
  );
}

function ReportPanel(props: { state: CodegenState }): ReactElement {
  const { state } = props;
  const report = state.report;
  if (!report) {
    return createElement('p', { className: 'codegen-hint' }, '生成成功后显示报告摘要。');
  }
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['目标块', report.targetId ?? '-'],
    ['子模块定义', report.definitionId ?? '-'],
    ['分区', report.partition ?? '-'],
    ['入口函数', (report.entryPoints ?? []).join('、') || '-'],
    ['生成文件', (report.generatedFiles ?? []).join('、') || '-'],
    ['多速率', report.multiRate === true ? '是' : '否'],
    ['基础周期 / LCM', `${String(report.basePeriod ?? '-')} / ${String(report.lcm ?? '-')}`],
    ['警告数', String((report.warnings ?? []).length)],
  ];
  return createElement(
    'dl',
    { className: 'summary-list', 'data-testid': 'codegen-report' },
    ...entries.flatMap(([key, value]) => [
      createElement('dt', { key: `k-${key}` }, key),
      createElement('dd', { key: `v-${key}` }, value),
    ]),
  );
}

function DiagnosticsPanel(props: { state: CodegenState }): ReactElement {
  const { state } = props;
  const items = [
    ...state.diagnostics.map((diagnostic, index) => ({
      key: `diag-${String(index)}`,
      severity: diagnostic.severity,
      code: diagnostic.code,
      message: diagnostic.message,
      path: diagnostic.path,
    })),
    ...state.invariantIssues.map((message, index) => ({
      key: `invariant-${String(index)}`,
      severity: 'error' as const,
      code: 'E_CODEGEN_INVARIANT',
      message,
      path: '/semantic/config/codegen',
    })),
  ];
  return createElement(
    'div',
    { className: 'codegen-diagnostics', 'data-testid': 'codegen-diagnostics' },
    state.error
      ? createElement('p', { className: 'codegen-error', 'data-testid': 'codegen-error', role: 'alert' }, state.error)
      : null,
    items.length > 0
      ? createElement(
          'div',
          { className: 'codegen-diagnostic-list', role: 'list' },
          ...items.map((item) =>
            createElement(
              'div',
              {
                key: item.key,
                className: 'codegen-diagnostic-item',
                'data-severity': item.severity,
                role: 'listitem',
              },
              createElement('span', { className: 'model-diagnostic-severity' },
                item.severity === 'warning' ? '警告' : item.severity === 'error' ? '错误' : '提示'),
              createElement('span', { className: 'model-diagnostic-code' }, item.code),
              createElement('span', { className: 'model-diagnostic-message' }, item.message),
              createElement('span', { className: 'model-diagnostic-loc' }, item.path),
            ),
          ),
        )
      : createElement('p', { className: 'codegen-hint' }, '暂无诊断。'),
  );
}

/** 代码生成页侧栏宽度与约束（px）：与建模页一致支持折叠与拖拽调宽 */
const CODEGEN_LEFT_DEFAULT_WIDTH = 270;
const CODEGEN_LEFT_MIN_WIDTH = 160;
const CODEGEN_LEFT_MAX_WIDTH = 480;
const CODEGEN_RIGHT_DEFAULT_WIDTH = 300;
const CODEGEN_RIGHT_MIN_WIDTH = 220;
const CODEGEN_RIGHT_MAX_WIDTH = 520;

/** 代码生成页：设置 / 执行与代码预览 / 报告与诊断 */
export function CodegenPage(props: CodegenPageProps): ReactElement {
  const { services } = props;
  const current = useSyncExternalStore(services.store.subscribe, services.store.getDocument);
  const needsCompile = useSyncExternalStore(services.store.subscribe, services.store.needsCompile);
  const modelUi = useSyncExternalStore(services.modelUi.subscribe, services.modelUi.getState);
  const state = useSyncExternalStore(services.codegen.subscribe, services.codegen.getState);
  const config: CodegenConfig = current.semantic.config.codegen ?? { targets: [] };
  const generating = state.status === 'generating';
  const noTarget = config.targets.length === 0;
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftWidth, setLeftWidth] = useState(CODEGEN_LEFT_DEFAULT_WIDTH);
  const [rightWidth, setRightWidth] = useState(CODEGEN_RIGHT_DEFAULT_WIDTH);
  return createElement(
    'main',
    {
      className: 'page page-codegen',
      'data-testid': 'page-codegen',
      style: {
        gridTemplateColumns: `${String(leftCollapsed ? PANEL_RAIL_WIDTH : leftWidth)}px minmax(420px, 1fr) ${String(rightCollapsed ? PANEL_RAIL_WIDTH : rightWidth)}px`,
      },
    },
    leftCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '生成设置',
          expandLabel: '展开生成设置',
          testId: 'expand-codegen-left-panel-button',
          onExpand: () => setLeftCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column' },
          createElement(SettingsPanel, {
            services,
            document: current,
            config,
            needsCompile,
            compile: compileText(modelUi),
            onCollapse: () => setLeftCollapsed(true),
          }),
          createElement(PanelResizeHandle, {
            width: leftWidth,
            min: CODEGEN_LEFT_MIN_WIDTH,
            max: CODEGEN_LEFT_MAX_WIDTH,
            direction: 1,
            side: 'left',
            label: '调整生成设置宽度',
            testId: 'codegen-panel-resize-left',
            onResize: setLeftWidth,
          }),
        ),
    createElement(
      'section',
      { className: 'panel codegen-main', 'data-testid': 'codegen-main' },
      createElement('h2', { className: 'panel-title' }, 'C99 代码生成'),
      createElement(
        'div',
        { className: 'codegen-toolbar' },
        createElement(
          'button',
          {
            type: 'button',
            className: 'codegen-generate-button',
            'data-testid': 'codegen-generate-button',
            disabled: generating,
            onClick: () => {
              void services.generateCode().catch(() => undefined);
            },
          },
          generating ? '生成中…' : '生成 C99 代码',
        ),
        createElement(
          'span',
          {
            className: 'codegen-status',
            'data-testid': 'codegen-status',
            'data-status': state.status,
          },
          STATUS_TEXT[state.status],
        ),
        createElement(
          'span',
          { className: 'compile-status', 'data-testid': 'codegen-compile-status' },
          `编译：${needsCompile ? '待编译' : compileText(modelUi)}`,
        ),
        createElement('span', { className: 'spacer' }),
        state.files.length > 0
          ? createElement(
              'button',
              {
                type: 'button',
                className: 'codegen-download-button',
                'data-testid': 'codegen-download-current',
                disabled: !state.activeFile,
                onClick: () => services.downloadCodegenFile(state.activeFile),
              },
              '下载当前文件',
            )
          : null,
        state.files.length > 1
          ? createElement(
              'button',
              {
                type: 'button',
                className: 'codegen-download-button',
                'data-testid': 'codegen-download-all',
                onClick: () => services.downloadCodegenFile(),
              },
              '下载全部',
            )
          : null,
      ),
      createElement(CodePreview, {
        state,
        onSelectFile: (name) => services.codegen.setActiveFile(name),
      }),
      createElement(
        'p',
        { className: 'canvas-hint' },
        '生成前自动同步模型并执行编译门禁；仅输出纯离散子模块 C99，不含连续积分器与探针。',
      ),
    ),
    rightCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '报告与诊断',
          expandLabel: '展开报告与诊断',
          testId: 'expand-codegen-right-panel-button',
          onExpand: () => setRightCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column' },
          createElement(
            'aside',
            { className: 'codegen-side' },
            createElement(
              'section',
              { className: 'panel' },
              createElement(CollapsiblePanelHead, {
                title: '生成报告',
                arrow: '»',
                collapseLabel: '折叠报告与诊断',
                testId: 'collapse-codegen-right-panel-button',
                onCollapse: () => setRightCollapsed(true),
              }),
              noTarget && state.status === 'idle'
                ? createElement('p', { className: 'codegen-hint' }, '未配置生成目标，执行将返回跳过状态。')
                : createElement(ReportPanel, { state }),
            ),
            createElement(
              'section',
              { className: 'panel' },
              createElement('h2', { className: 'panel-title' }, '诊断与说明'),
              createElement(DiagnosticsPanel, { state }),
              createElement(
                'ul',
                { className: 'help-list codegen-help' },
                createElement('li', null, '在左侧选择一个根层子模块作为生成目标，并设置缺省整数/浮点类型；设置写入语义文档，可撤销重做。'),
                createElement('li', null, '点击「生成 C99 代码」将同步模型、执行编译门禁，编译失败时阻断生成并列出诊断。'),
                createElement('li', null, '生成成功后可切换 .h / .c 文件预览并下载，报告与诊断来自后端权威作业。'),
              ),
            ),
          ),
          createElement(PanelResizeHandle, {
            width: rightWidth,
            min: CODEGEN_RIGHT_MIN_WIDTH,
            max: CODEGEN_RIGHT_MAX_WIDTH,
            direction: -1,
            side: 'right',
            label: '调整报告与诊断宽度',
            testId: 'codegen-panel-resize-right',
            onResize: setRightWidth,
          }),
        ),
  );
}
