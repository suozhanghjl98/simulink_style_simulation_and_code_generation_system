/**
 * 三个独立页面的路由：结果展示 / 仿真操作 / 建模。
 *
 * 纯逻辑 + 可订阅 store；不依赖画布库、不接触 ModelDocument。
 * 用 hash 而非 Path，静态托管与单端口 demo 服务无需额外 rewrite 规则。
 */
export type PageRoute = 'model' | 'run' | 'results';

export interface RouteLink {
  id: PageRoute;
  hash: string;
  label: string;
  hint: string;
}

export const ROUTE_LINKS: readonly RouteLink[] = Object.freeze([
  { id: 'model', hash: '#/model', label: '建模', hint: '块库 / 画布 / 检查器' },
  { id: 'run', hash: '#/run', label: '仿真操作', hint: '编译 / 运行 / 参数' },
  { id: 'results', hash: '#/results', label: '结果展示', hint: '示波器 / 波形' },
]);

/** 未知或空 hash 一律落到建模页，保证首次打开就有可建模的画布 */
export function resolveRoute(hash: string): PageRoute {
  const path = hash.replace(/^#\/?/, '').split(/[?&]/)[0] ?? '';
  if (path.startsWith('run')) return 'run';
  if (path.startsWith('results')) return 'results';
  return 'model';
}

export function routeHash(route: PageRoute): string {
  return ROUTE_LINKS.find((link) => link.id === route)?.hash ?? '#/model';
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
