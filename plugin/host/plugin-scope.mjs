import { createContext } from './context.mjs';

/** A reloadable plugin's resources, independent of the host's lifetime. */
export function createPluginScope(parent) {
  const owner = createContext();
  const listeners = new Set();
  const pending = new Set();
  let disposed = false;
  let disposing;
  const assertActive = () => {
    if (disposed) throw new Error('Plugin scope disposed');
  };
  const scope = {
    get(name) { return parent.get(name); },
    on(name, callback, options) {
      assertActive();
      let active = true;
      const unsubscribe = parent.on(name, (...args) => {
        // A parent emission/waterfall may already have captured this listener.
        if (!active || disposed) return typeof args[1] === 'function' ? args[1]() : undefined;
        return callback(...args);
      }, options);
      const stop = () => {
        if (!active) return;
        active = false;
        listeners.delete(stop);
        unsubscribe();
      };
      listeners.add(stop);
      return stop;
    },
    effect(start) {
      assertActive();
      return owner.effect(start);
    },
    inject(names, callback) {
      assertActive();
      let active = true;
      let started = false;
      let unwatch;
      let stopEffect;
      const detach = () => {
        pending.delete(cancel);
        unwatch?.();
        unwatch = undefined;
      };
      const cancel = () => {
        active = false;
        detach();
        return stopEffect?.();
      };
      const activate = () => {
        if (!active || started || disposed || !names.every(name => parent.get(name) != null)) return;
        started = true;
        detach();
        stopEffect = owner.effect(() => callback(scope));
      };
      pending.add(cancel);
      activate();
      if (!started) {
        // Service observation must not create effect records in the parent.
        if (typeof parent.watchServices !== 'function') {
          cancel();
          throw new Error('Delayed plugin injection requires parent.watchServices');
        }
        unwatch = parent.watchServices(activate);
      }
      return cancel;
    },
    async emit(name, ...args) {
      if (!disposed) await parent.emit(name, ...args);
    },
    waterfall(name, request, terminal) {
      if (disposed) return Promise.reject(new Error('Plugin scope disposed'));
      return parent.waterfall(name, request, terminal);
    },
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      for (const stop of [...listeners]) stop();
      for (const cancel of [...pending]) cancel();
      disposing = owner.dispose();
      return disposing;
    },
  };
  return scope;
}
