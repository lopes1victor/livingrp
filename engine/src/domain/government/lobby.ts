import type { PoolClient } from '../../db.js';
import type { BillFact, SocialObject } from '../agent/index.js';
import { normalizeText } from '../agent/parser/rules/normalize.js';
import type { RelConfig } from '../relations/config.js';
import { createCommitment } from '../relations/commitments.js';
import type { LobbyInput, LobbyOutcome, PoliticalFacts, PoliticsPort } from '../relations/politics.js';
import { deferPendingAppointment } from './appointments.js';
import { billByNumber, billByNumberShared, billFactStatus, governorIs } from './bills.js';
import type { GovOptions } from './options.js';
import { voteTerms, type DeputyForVote } from './vote.js';

/**
 * Lobby por conversa (ADR 0011 §4.3, §4.4): fatos do mundo para o R-REL-02 do ADR 0010 (`bill`,
 * `office`) e o aceite do pedido de voto pela MESMA função S da sessão, com o acordo proposto já
 * incluído em A. A IA só classificou a fala; a conta decide.
 *
 * Aceito, nascem dois compromissos (ADR 0010 §6):
 *  - `vote` do deputado (devedor) ao jogador (credor), prazo = fim da votação;
 *  - se houve cargo oferecido, `appoint` do jogador (devedor) ao deputado (credor), prazo =
 *    fechamento da votação + LW_COMMITMENT_DEFAULT_DEADLINE_H (conta do fechamento, não do aceite).
 * Recusado, só o ato fica registrado.
 */

const DEPUTY_SQL = `SELECT m.id AS mandate_id, m.holder_citizen_id AS citizen_id, m.office_code, m.party_code, o.region_code
                      FROM mandates m JOIN offices o ON o.code = m.office_code
                     WHERE o.kind = 'deputy' AND m.status = 'active' AND m.holder_citizen_id = $1`;

/** Cargo pelo texto da fala (§4.4): só as secretarias do estado, pela área citada. */
export function officeFromText(text: string): string | null {
  const t = normalizeText(text);
  if (!/\bsecretari/.test(t) && !/^state\.secretary\./.test(text)) return null;
  if (/^state\.secretary\.[a-z_]+$/.test(text)) return text;
  if (/saude/.test(t)) return 'state.secretary.health';
  if (/educa/.test(t)) return 'state.secretary.education';
  if (/seguranca/.test(t)) return 'state.secretary.security';
  if (/infra|obras/.test(t)) return 'state.secretary.infrastructure';
  return null;
}

/**
 * speaker_can_appoint (§4.4): o falante é o governador em exercício e a secretaria não tem
 * nomeação pendente (vaga, ou ocupada por alguém que ele pode exonerar).
 */
async function canAppoint(client: PoolClient, speakerId: string, officeCode: string): Promise<boolean> {
  if (!(await governorIs(client, speakerId))) return false;
  const pend = await client.query(`SELECT 1 FROM mandates WHERE office_code = $1 AND status = 'pending'`, [officeCode]);
  return (pend.rowCount ?? 0) === 0;
}

export class GovernmentPolitics implements PoliticsPort {
  constructor(
    private readonly relCfg: RelConfig,
    private readonly o: GovOptions,
  ) {}

  async facts(client: PoolClient, speakerId: string, objects: ReadonlyArray<SocialObject | undefined>): Promise<PoliticalFacts> {
    const bills = new Map<string, BillFact>();
    const offices = new Map<string, { speaker_can_appoint: boolean }>();
    for (const ob of objects) {
      if (ob?.kind === 'vote' || ob?.kind === 'amend') {
        const b = await billByNumber(client, Number(ob.bill_ref));
        if (b) bills.set(ob.bill_ref, { status: billFactStatus(b.status) });
      }
      if (ob?.kind === 'appoint') {
        const code = officeFromText(ob.office);
        if (!code) continue;
        const exists = await client.query(`SELECT 1 FROM offices WHERE code = $1`, [code]);
        if ((exists.rowCount ?? 0) === 0) continue;
        offices.set(ob.office, { speaker_can_appoint: await canAppoint(client, speakerId, code) });
      }
    }
    const dep = await client.query(
      `SELECT 1 FROM mandates m JOIN offices o ON o.code = m.office_code WHERE o.kind = 'deputy' AND m.status = 'active' AND m.holder_citizen_id = $1 LIMIT 1`,
      [speakerId],
    );
    return { bill: (ref) => bills.get(ref) ?? null, office: (text) => offices.get(text) ?? null, speaker_is_deputy: (dep.rowCount ?? 0) > 0 };
  }

  async voteWouldBe(client: PoolClient, input: { deputyId: string; bill_ref: string; position: 'yes' | 'no' | 'abstain'; at: Date }): Promise<boolean | null> {
    const deputy = (await client.query<DeputyForVote>(DEPUTY_SQL, [input.deputyId])).rows[0];
    if (!deputy) return null;
    const bill = await billByNumber(client, Number(input.bill_ref));
    if (!bill || bill.status !== 'voting' || input.at.getTime() >= new Date(bill.voting_deadline_virtual).getTime()) return null;
    const terms = await voteTerms(client, this.relCfg, this.o, deputy, bill, input.at, { position: input.position, withOffer: false });
    return terms.vote === input.position;
  }

  async lobby(client: PoolClient, input: LobbyInput): Promise<LobbyOutcome> {
    const deputy = (await client.query<DeputyForVote>(DEPUTY_SQL, [input.deputyId])).rows[0];
    if (!deputy || deputy.citizen_id === input.speakerId) return 'not_applicable';
    // FOR SHARE: serializa com a sessão (que trava o projeto). Depois do lock, o status é conferido de novo.
    const bill = await billByNumberShared(client, Number(input.bill_ref));
    if (!bill || bill.status !== 'voting' || input.at.getTime() >= new Date(bill.voting_deadline_virtual).getTime()) return 'refused';
    // Já há acordo deste credor com este deputado neste projeto: o mesmo pedido não abre outro.
    const already = await client.query(
      `SELECT 1 FROM commitments WHERE status = 'open' AND object->>'kind' = 'vote' AND object->>'bill_ref' = $1
          AND debtor_ref = 'citizen:' || $2 AND creditor_ref = 'citizen:' || $3 AND object->>'position' = $4`,
      [String(bill.number), input.deputyId, input.speakerId, input.position],
    );
    if ((already.rowCount ?? 0) > 0) return 'accepted';
    const officeCode = input.offerOffice ? officeFromText(input.offerOffice) : null;
    const withOffer = officeCode !== null && (await canAppoint(client, input.speakerId, officeCode));
    const terms = await voteTerms(client, this.relCfg, this.o, deputy, bill, input.at, { position: input.position, withOffer });
    if (terms.vote !== input.position) return 'refused';

    const votingEnd = new Date(bill.voting_deadline_virtual);
    let counterpart: string | null = null;
    if (withOffer) {
      counterpart = await createCommitment(client, this.relCfg, {
        creditor: input.deputyId,
        debtor: input.speakerId,
        object: { kind: 'appoint', office: input.offerOffice! },
        stored: { kind: 'appoint', office: input.offerOffice!, office_code: officeCode, appointee_ref: `citizen:${input.deputyId}`, bill_ref: String(bill.number) },
        deadline: new Date(votingEnd.getTime() + this.o.commitmentDeadlineH * 3_600_000),
        idempotencyKey: `${input.key}:lobby:appoint`,
        causedBy: input.causedBy,
        at: input.at,
        debtorLabel: input.speakerLabel,
        eventId: input.eventId,
      });
    }
    await createCommitment(client, this.relCfg, {
      creditor: input.speakerId,
      debtor: input.deputyId,
      object: { kind: 'vote', bill_ref: String(bill.number), position: input.position },
      stored: { kind: 'vote', bill_ref: String(bill.number), position: input.position, counterpart },
      deadline: votingEnd,
      idempotencyKey: `${input.key}:lobby:vote`,
      causedBy: input.causedBy,
      at: input.at,
      debtorLabel: 'Ele',
      eventId: input.eventId,
    });
    // Nomeação pendente do deputado: o acordo novo adia a posse uma vez (§4.4).
    await deferPendingAppointment(client, input.deputyId, bill.id, input.causedBy, input.at);
    return 'accepted';
  }
}
