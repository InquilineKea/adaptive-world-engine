import { runTask, TaskName } from './tasks';

self.onmessage = (ev: MessageEvent<{ id: number; name: TaskName; arg: any }>) => {
  const { id, name, arg } = ev.data;
  try {
    (self as any).postMessage({ id, ok: true, result: runTask(name, arg) });
  } catch (e) {
    (self as any).postMessage({ id, ok: false, error: String((e as Error)?.message ?? e) });
  }
};
