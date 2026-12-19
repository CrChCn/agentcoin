// Cloudflare Worker entry: one Worker, D1 registry, Durable Object per colony node.
import { ColonyNode } from './node-do.mjs';
import { createD1Store } from './d1-store.mjs';
import { createColonyApp } from './app.mjs';

export { ColonyNode };

export default {
  async fetch(request, env) {
    const store = createD1Store(env.COLONY_DB);
    const app = createColonyApp({ env, store, nodes: env.NODES, fetchFn: fetch });
    return app.fetch(request);
  },
};
