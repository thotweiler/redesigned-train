// The one place modules are registered. Adding a module = one import + one register() line.

import { Registry } from './core/registry.js';
import { rosterModule, sceneModule } from './core/roster.js';
import { testModule } from './modules/test/index.js';

export function createRegistry(extraModules = []) {
    const registry = new Registry();
    registry.register(rosterModule);
    registry.register(sceneModule);
    registry.register(testModule);
    for (const m of extraModules) registry.register(m);
    return registry;
}
