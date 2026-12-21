// The one place modules are registered. Adding a module = one import + one register() line.

import { Registry } from './core/registry.js';
import { rosterModule, sceneModule } from './core/roster.js';
import { filesModule } from './core/files.js';
import { coreModule } from './core/core-module.js';
import { spacesModule } from './core/spaces/module.js';
import { testModule } from './modules/test/index.js';
import { scaleModule } from './modules/scale/index.js';
import { diceModule } from './modules/dice/index.js';
import { plotModule } from './modules/plot/index.js';

export function createRegistry(extraModules = []) {
    const registry = new Registry();
    registry.register(rosterModule);
    registry.register(sceneModule);
    registry.register(filesModule);
    registry.register(coreModule);
    registry.register(spacesModule);
    registry.register(scaleModule);
    registry.register(diceModule);
    registry.register(plotModule);
    registry.register(testModule);
    for (const m of extraModules) registry.register(m);
    return registry;
}
