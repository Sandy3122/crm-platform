// UI0-09 (ui-reviewer S8): an open tab is offered a new version and takes it only when the person agrees.
import { describe, expect, it, vi } from 'vitest';
import { watchForUpdates } from './sw-update';

class Emitter {
  private handlers = new Map<string, (() => void)[]>();
  addEventListener(type: string, fn: () => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  emit(type: string) {
    for (const fn of this.handlers.get(type) ?? []) fn();
  }
}

function setup(opts: { controlled: boolean; waiting?: boolean }) {
  const container = Object.assign(new Emitter(), { controller: opts.controlled ? {} : null });
  const worker = Object.assign(new Emitter(), { state: 'installing', postMessage: vi.fn() });
  const reg = Object.assign(new Emitter(), {
    waiting: opts.waiting ? worker : null,
    installing: null as unknown,
  });
  const offers: (() => void)[] = [];
  const reload = vi.fn();
  watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
    container: container as unknown as ServiceWorkerContainer,
    notify: (apply) => offers.push(apply),
    reload,
  });
  return { container, worker, reg, offers, reload };
}

describe('service worker updates', () => {
  it('a new version found while the tab is open is offered, not applied', () => {
    const { reg, worker, offers } = setup({ controlled: true });
    reg.installing = worker;
    reg.emit('updatefound');
    worker.state = 'installed';
    worker.emit('statechange');
    expect(offers).toHaveLength(1);
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it('pressing Reload tells the waiting worker to take over, and the page reloads once', () => {
    const { container, worker, offers, reload } = setup({ controlled: true, waiting: true });
    offers[0]?.();
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    container.emit('controllerchange');
    container.emit('controllerchange');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('the first install (nothing to replace) offers nothing', () => {
    const { offers } = setup({ controlled: false, waiting: true });
    expect(offers).toHaveLength(0);
  });
});
