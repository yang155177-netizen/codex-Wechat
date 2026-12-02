/** Small lifecycle/event host implementing the services consumed by dsh-wechat. */
export function createContext(initial = {}) {
  const services = new Map(Object.entries(initial));
  const listeners = new Map();
  const injections = new Set();
  const serviceWatchers = new Set();
  const effects = [];
  let disposed = false;
  let disposing;
  const ctx = {
    get(name) { return services.get(name); },
    set(name, value) {
      if (disposed) throw new Error('Context disposed');
      services.set(name, value);
      for (const injection of [...injections]) injection();
      for (const watcher of [...serviceWatchers]) watcher();
      return value;
    },
    watchServices(callback) {
      if (disposed) throw new Error('Context disposed');
      serviceWatchers.add(callback);
      return () => serviceWatchers.delete(callback);
    },
    on(name, callback, options = {}) {
      if (disposed) throw new Error('Context disposed');
      const entries = listeners.get(name) ?? [];
      const entry = { callback };
      if (options === true || options.prepend) entries.unshift(entry); else entries.push(entry);
      listeners.set(name, entries);
      return () => { const index = entries.indexOf(entry); if (index >= 0) entries.splice(index, 1); };
    },
    async emit(name, ...args) {
      if (disposed) return;
      await Promise.all([...(listeners.get(name) ?? [])].map(({ callback }) => Promise.resolve().then(() => callback(...args))));
    },
    waterfall(name, request, terminal = () => undefined) {
      if (disposed) return Promise.reject(new Error('Context disposed'));
      const chain = [...(listeners.get(name) ?? [])];
      const dispatch = index => {
        if (index >= chain.length) return Promise.resolve().then(terminal);
        let nextResult;
        const next = () => nextResult ??= dispatch(index + 1);
        return Promise.resolve().then(() => chain[index].callback(request, next));
      };
      return dispatch(0);
    },
    effect(start) {
      if (disposed) throw new Error('Context disposed');
      const record = { result: undefined, stopping: undefined };
      effects.push(record);
      try { record.result = Promise.resolve(start()); } catch (error) { record.result = Promise.reject(error); }
      record.result.catch(() => {});
      const stop = () => record.stopping ??= (async () => {
        const cleanup = await record.result;
        if (typeof cleanup === 'function') await cleanup();
      })();
      record.stop = stop;
      return stop;
    },
    inject(names, callback) {
      let started = false;
      let stop;
      const activate = () => {
        if (started || disposed || !names.every(name => services.get(name) != null)) return;
        started = true;
        injections.delete(activate);
        stop = ctx.effect(() => callback(ctx));
      };
      injections.add(activate); activate();
      return async () => { injections.delete(activate); if (stop) await stop(); };
    },
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      injections.clear(); listeners.clear(); serviceWatchers.clear();
      disposing = (async () => {
        const errors = [];
        for (const record of effects.slice().reverse()) {
          try { await record.stop(); } catch (error) { errors.push(error); }
        }
        services.clear();
        if (errors.length) throw new AggregateError(errors, 'Context cleanup failed');
      })();
      return disposing;
    },
  };
  return ctx;
}
