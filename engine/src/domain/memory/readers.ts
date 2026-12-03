// Leitor do estado do próprio NPC para o ContextAssembler (ADR 0004 §4.2), fixado no cidadão.
// Aplica a regra de residência privada ao rótulo do lugar lógico.
import type { DialogueTurn, PersonaCard } from '../agent/context.js';
import { visiblePlaceLabel, type PlaceView } from '../agent/perception/rules.js';
import type { DialogueReader, SelfStateReader, SelfView } from '../agent/perception/types.js';
import { getCitizen, getCurrentHousehold, getVehiclesOf, type Citizen } from '../citizens/repository.js';
import { PgMemoryRetriever, type Db } from './repository.js';

/** Agenda do NPC no instante virtual (C4 fornece; aqui só o contrato). */
export type ScheduleView = (citizen: Citizen, nowVirtual: string) => {
  activity: string;
  on_shift: boolean;
  shift_ends_at?: string;
};

export class PgSelfStateReader implements SelfStateReader {
  constructor(
    private readonly db: Db,
    readonly citizenId: string,
    private readonly schedule: ScheduleView,
  ) {}

  async read(nowVirtual: string): Promise<SelfView> {
    const c = await getCitizen(this.db, this.citizenId);
    if (!c) throw new Error(`cidadão ${this.citizenId} não existe`);
    const [home, vehicles, known] = await Promise.all([
      getCurrentHousehold(this.db, c.id),
      getVehiclesOf(this.db, c.id),
      new PgMemoryRetriever(this.db, c.id).knownPlaceCodes(),
    ]);
    const pos = c.logical_position;
    let place: PlaceView | null = null;
    if (pos?.kind === 'at_place') {
      const { rows } = await this.db.query<PlaceView>('SELECT id, code, name, kind FROM places WHERE id = $1', [pos.place_id]);
      place = rows[0] ?? null;
    }
    const s = this.schedule(c, nowVirtual);
    return {
      display_name: c.first_name,
      persona: personaOf(c),
      activity: s.activity,
      logical_place_label:
        pos?.kind === 'coords' ? 'na rua' : visiblePlaceLabel(place, { ownHomePlaceId: home?.place_id ?? null, knownPlaceCodes: known }),
      on_shift: s.on_shift,
      ...(s.shift_ends_at ? { shift_ends_at: s.shift_ends_at } : {}),
      vehicle_ok: vehicles.some((v) => v.state === 'ok' || v.state === 'damaged'),
    };
  }
}

function personaOf(c: Citizen): PersonaCard {
  const t = c.traits;
  const summary = [t.speech_style, ...(t.values ?? []).map((v) => `valoriza ${v}`)].filter(Boolean).join('; ');
  return { summary: summary || `${c.first_name}, morador da cidade`, ...(t.tags?.length ? { traits: t.tags } : {}) };
}

/** Diálogo ainda sem fonte persistente (mensagens chegam com o #10): devolve vazio. */
export class NoDialogueReader implements DialogueReader {
  constructor(readonly citizenId: string) {}
  async recent(): Promise<DialogueTurn[]> {
    return [];
  }
}
