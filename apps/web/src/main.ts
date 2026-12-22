/** T27 浏览器入口：载入默认示例文档后装配单页工作台。 */
import 'uplot/dist/uPlot.min.css';
import { createApp, type AppServices } from './app';
import { createAppStore } from './store';

const container = document.getElementById('root');
if (!container) throw new Error('index.html 缺少 #root 挂载点');
// 显式收窄后的挂载点：异步启动闭包内不丢失类型信息
const mountPoint: HTMLElement = container;

/** 暴露给控制台便于观察装配结果；异步启动完成后赋值。 */
export let app: AppServices | undefined;

async function boot(): Promise<void> {
  let store;
  try {
    const response = await fetch('/api/demo-model');
    if (response.ok) store = createAppStore(await response.json());
  } catch {
    // 仅静态托管、没有服务端时退回空文档，页面仍可查看与编辑
  }
  app = createApp(mountPoint, store ? { store } : {});
  app.controller.connect();
}

void boot();
