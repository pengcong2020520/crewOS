import { CrewForge as ProductionCrewForge } from '../../apps/server/src/ops/crew-forge.js';

/** Synthetic adapter inventory for Forge structure tests. No Pi or gateway call occurs. */
export class OfflineCrewForge extends ProductionCrewForge {
  constructor(...args: ConstructorParameters<typeof ProductionCrewForge>) {
    super(args[0], args[1], args[2], args[3], args[4], args[5], args[6],
      new Set(['messages-tool-use', 'pi', ...(args[7] ?? [])]));
  }
}
