// How an open tab takes a new app version (see pwa.ts): offered, never forced; one reload after takeover.
export interface UpdateDeps {
  container: ServiceWorkerContainer;
  notify: (apply: () => void) => void;
  reload: () => void;
}

/** Wires one registration: offer an update whenever a new worker is installed and waiting. */
export function watchForUpdates(reg: ServiceWorkerRegistration, deps: UpdateDeps): void {
  let reloading = false;
  deps.container.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    deps.reload();
  });
  const offer = (worker: ServiceWorker) => deps.notify(() => worker.postMessage({ type: 'SKIP_WAITING' }));
  // only an update: the very first install has no controller and nothing to replace
  if (reg.waiting && deps.container.controller) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const next = reg.installing;
    next?.addEventListener('statechange', () => {
      if (next.state === 'installed' && deps.container.controller) offer(next);
    });
  });
}
