/**
 * 页面路由：结果展示 / 仿真操作 / 建模（含全局参数、局部参数、信号表子页）/ 模型库 / 代码生成。
 *
 * 纯逻辑 + 可订阅 store；不依赖画布库、不接触 ModelDocument。
 * 用 hash 而非 Path，静态托管与单端口 demo 服务无需额外 rewrite 规则。
 *
 * 页头主导航只列 ROUTE_LINKS；建模分组的子页列在 MODEL_GROUP_TABS，
 * 两者都是独立可直达的页面路由，互不混用。
 */
export type PageRoute = 'model' | 'library' | 'params' | 'local-params' | 'signals' | 'run' | 'results' | 'codegen';

export interface RouteLink {
  id: PageRoute;
  hash: string;
  label: string;
  hint: string;
}

/** 页头一级导航 */
export const ROUTE_LINKS: readonly RouteLink[] = Object.freeze([
  { id: 'model', hash: '#/model', label: '建模', hint: '块库 / 画布 / 检查器' },
  { id: 'library', hash: '#/library', label: '模型库', hint: '可复用子模块 / 示例模板' },
  { id: 'run', hash: '#/run', label: '仿真操作', hint: '编译 / 运行 / 参数' },
  { id: 'results', hash: '#/results', label: '结果展示', hint: '示波器 / 波形' },
  { id: 'codegen', hash: '#/codegen', label: '代码生成', hint: '目标 / 类型 / C99 生成' },
]);

/** 建模分组内的子页标签：页头不新增一级入口，但各有独立路由 */
export const MODEL_GROUP_TABS: readonly RouteLink[] = Object.freeze([
  { id: 'model', hash: '#/model', label: '画布', hint: '块库 / 画布 / 检查器' },
  { id: 'params', hash: '#/params', label: '全局参数', hint: '全局参数表 / 类型 / 可调' },
  { id: 'local-params', hash: '#/local-params', label: '局部参数', hint: '子模块局部参数声明 / 类型 / 缺省值' },
  { id: 'signals', hash: '#/signals', label: '信号表', hint: 'Signal Write 信号 / 类型 / 初值' },
]);

/** 未知或空 hash 一律落到建模页，保证首次打开就有可建模的画布 */
export function resolveRoute(hash: string): PageRoute {
  const path = hash.replace(/^#\/?/, '').split(/[?&]/)[0] ?? '';
  if (path.startsWith('params')) return 'params';
  if (path.startsWith('local-params')) return 'local-params';
  if (path.startsWith('signals')) return 'signals';
  if (path.startsWith('library')) return 'library';
  if (path.startsWith('run')) return 'run';
  if (path.startsWith('results')) return 'results';
  if (path.startsWith('codegen')) return 'codegen';
  return 'model';
}

export function routeHash(route: PageRoute): string {
  for (const link of ROUTE_LINKS) {
    if (link.id === route) return link.hash;
  }
  return MODEL_GROUP_TABS.find((tab) => tab.id === route)?.hash ?? '#/model';
}

/** 当前路由所属的页头一级入口（建模子页高亮「建模」） */
export function primaryRouteOf(route: PageRoute): PageRoute {
  return isModelGroupRoute(route) ? 'model' : route;
}

/** 路由是否属于建模分组（需要显示分组子页标签） */
export function isModelGroupRoute(route: PageRoute): boolean {
  return route === 'model' || route === 'params' || route === 'local-params' || route === 'signals';
}

export interface RouteStore {
  subscribe(listener: () => void): () => void;
  get(): PageRoute;
  set(route: PageRoute): void;
  dispose(): void;
}

/** 由 document 派生的路由 store：hashchange 驱动，useSyncExternalStore 直接消费 */
export function createRouteStore(doc: Document): RouteStore {
  const listeners = new Set<() => void>();
  const view = doc.defaultView;
  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };
  if (view) view.addEventListener('hashchange', emit);
  let current: PageRoute = resolveRoute(view?.location?.hash ?? '');
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get() {
      const next = resolveRoute(view?.location?.hash ?? '');
      if (next !== current) current = next;
      return current;
    },
    set(route) {
      const hash = routeHash(route);
      current = route;
      if (view && view.location.hash !== hash) view.location.hash = hash;
      // 无 window 或有 window 但 hash 未变时也要让订阅者拿到新视图
      emit();
    },
    dispose() {
      if (view) view.removeEventListener('hashchange', emit);
      listeners.clear();
    },
  };
}
