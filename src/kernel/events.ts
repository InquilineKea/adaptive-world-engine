/** Synchronous, deterministic event bus with a bounded log for inspection tools. */
export interface LoggedEvent {
  tick: number;
  type: string;
  payload: unknown;
}
export type Handler = (payload: any, type: string) => void;

export class EventBus {
  private handlers = new Map<string, Handler[]>();
  readonly counts = new Map<string, number>();
  readonly log: LoggedEvent[] = [];
  logLimit = 256;
  tick = 0;

  on(type: string, fn: Handler): () => void {
    let list = this.handlers.get(type);
    if (!list) this.handlers.set(type, (list = []));
    list.push(fn);
    return () => {
      const i = list!.indexOf(fn);
      if (i >= 0) list!.splice(i, 1);
    };
  }

  emit(type: string, payload?: unknown): void {
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
    if (this.logLimit > 0) {
      this.log.push({ tick: this.tick, type, payload });
      if (this.log.length > this.logLimit) this.log.splice(0, this.log.length - this.logLimit);
    }
    const list = this.handlers.get(type);
    if (list) for (let i = 0; i < list.length; i++) list[i](payload, type);
    const any = this.handlers.get('*');
    if (any) for (let i = 0; i < any.length; i++) any[i](payload, type);
  }

  count(type: string): number {
    return this.counts.get(type) ?? 0;
  }
}
