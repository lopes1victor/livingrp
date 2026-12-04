// Os modelos que o motor manda no npc.materialize não podem estar na lista do qbx_entitiesblacklist
// (qbx_smallresources): o recurso apaga a entidade logo depois de criada e o materialize falha no meio
// (teste ao vivo de 04/12: a patrulha com s_m_y_cop_01 falhava quase sempre com bridge_internal_error).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GUARD_PED_MODEL, GUARD_VEHICLE_MODEL } from '../src/domain/government/staff.js';
import { PATROL_PED_MODEL, PATROL_VEHICLE_MODEL } from '../src/domain/police/patrol.js';

const here = dirname(fileURLToPath(import.meta.url));
const BLACKLIST = resolve(here, '../../resources/[qbx]/qbx_smallresources/qbx_entitiesblacklist/config.lua');
const BRIDGE_CONFIG = resolve(here, '../../resources/[livingworld]/lw_bridge/modules/physical/config.lua');

function blacklisted(): Set<string> {
  const src = readFileSync(BLACKLIST, 'utf8');
  return new Set([...src.matchAll(/\[`([^`]+)`\]\s*=\s*true/g)].map((m) => m[1]!.toLowerCase()));
}

describe('modelos físicos fora do qbx_entitiesblacklist', () => {
  it('a lista do qbx foi lida (contém o s_m_y_cop_01, que motivou a troca)', () => {
    expect(blacklisted().has('s_m_y_cop_01')).toBe(true);
  });

  it('patrulha e escolta usam modelos que o qbx não apaga', () => {
    const bl = blacklisted();
    for (const m of [PATROL_PED_MODEL, PATROL_VEHICLE_MODEL, GUARD_PED_MODEL, GUARD_VEHICLE_MODEL]) {
      expect(bl.has(m.toLowerCase()), m).toBe(false);
    }
  });

  it('o policial da patrulha está na lista padrão da ponte (lw_npc_ped_models)', () => {
    expect(readFileSync(BRIDGE_CONFIG, 'utf8')).toContain(`'${PATROL_PED_MODEL}'`);
  });
});
