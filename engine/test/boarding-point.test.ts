// Ponto de embarque na via (bug 17): o resolvedor usa places.boarding_* quando existe (coalesce) e a
// coordenada do prédio quando é nulo; a migração impõe "tudo ou nada".
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IntentResolver } from '../src/agent/IntentResolver.js';
import { withTransaction } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { seedSlicePlaces } from '../src/seed/slice-places.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('boarding');
  await runMigrations(db.pool);
  await seedCarlos(db.pool);
  await seedSlicePlaces(db.pool);
});
afterAll(async () => {
  await db?.drop();
});

const ctx = { npc_citizen_id: '00000000-0000-4000-8000-000000000000', requester_citizen_id: '00000000-0000-4000-8000-000000000001', requester_qbox_citizenid: null };
const resolveCityHall = () =>
  withTransaction(db.pool, (c) =>
    new IntentResolver({ positionMaxAgeS: 30 }).resolve(c, [{ kind: 'DRIVE_TO', destination: { kind: 'named', text: 'prefeitura' } } as never], ctx),
  );

describe('places.boarding_*', () => {
  it('sem ponto de embarque: usa a coordenada do lugar; com ponto: usa o ponto (coalesce)', async () => {
    const before = (await resolveCityHall())[0] as { location: { coords: { x: number; y: number; z: number } } };
    expect(before.location.coords).toEqual({ x: -265, y: -963.6, z: 31.2 });
    await db.pool.query(`UPDATE places SET boarding_x = -250.5, boarding_y = -950.25, boarding_z = 31 WHERE code = 'city_hall'`);
    const after = (await resolveCityHall())[0] as { location: { coords: { x: number; y: number; z: number } } };
    expect(after.location.coords).toEqual({ x: -250.5, y: -950.25, z: 31 });
  });

  it('tudo ou nada: ponto parcial é recusado pelo banco', async () => {
    await expect(db.pool.query(`UPDATE places SET boarding_x = 1 WHERE code = 'hospital:pillbox'`)).rejects.toThrow();
  });
});
