# Reserva de números de migração (engine/migrations)

Vários PRs andam em paralelo. Antes de criar uma migração, reserve o número aqui (por PR ou pedindo à guardiã do plano) para não colidir.

| Nº | Conteúdo | PR | Depende de | Estado |
|---|---|---|---|---|
| 0001 | Esquema base (cidadãos, ledger, tarefas, eventos, comandos, relógio) | #1 | — | main |
| 0002 | Eventos, outbox de comandos, relógio e ticks | #10 | 0001 | main |
| 0003 | Cidadão: lugares, veículos, posição com causa, seed do Carlos | #7 | 0001 | main |
| 0004 | Ledger: contas de sistema, money_requests, conciliação | #9 | 0001 | main |
| 0005 | Causa por transação, status com causa, carro preso | #16 | 0003 | main |
| 0006 | Carimbo de hora virtual (`lw_world_clock_advance`) | #10 | 0001, 0004 | main |
| 0007 | Auditoria do painel admin (`admin_actions`) | #20 | 0001 | em revisão |
| 0008 | Contratos de emprego e folha (`job_offers`, `contract_pay_periods`) | #22 | 0003, 0004, 0006 | em revisão |
| 0009 | Índices de world_events para o último `player.position` do jogador e o último `npc.entity.state` do NPC (viagem abstrata do PICKUP, gancho da rotina) | #30 | 0002 | em revisão |
| 0010 | Delta de tarefas e decisões do agente (ADR 0004 §7) | #26 | 0001, 0002, 0003, 0006 (`lw_world_clock_advance`) | main |
| 0011 | Delta de memórias (ADR 0004 §9) | #24 | 0001 | main |
| 0012 | Orçamento de IA (`ai_usage`, `ai_budget_counters`; voz ADR 0005, `plan:global` ADR 0007) | #27 | 0001 | aprovado (aguarda merge) |
| 0013 | Contrato v0.2: `phone.suggest_contact` no CHECK `bridge_commands_known_type` | #25 | 0002 | main |
| 0014 | Índice parcial de comando físico pendente por cidadão (`bridge_commands`) | #35 | 0002 | aprovado (aguarda merge) |
| 0015 | Painel admin: `citizen.reveal`, `citizen.search` e `money_request.reveal` nos CHECKs de `admin_actions` | #38 | 0007 | main |
| 0016 | (reservada: follow-up do #37) | — | — | reservada |
| 0017 | População híbrida: regiões, coortes, livro demográfico, reconciliação, alertas (ADR 0006) | #41 | 0003, 0004, 0005, 0006 | main |
| 0018 | Índices das métricas: BRIN em `world_events(received_at)`, `bridge_commands(completed_at)`, `ai_usage(created_at)` | #40 | 0002, 0012 | main |
| 0019 | Promoção por importância e rebaixamento: `promotion_requests`, guarda de camada por tipo de evento, ações `population.*` em `admin_actions` (ADR 0006 §7, §8, §10) | #44 | 0007, 0015, 0017 | main |
| 0020 | Contrato encerrado por morte: `death` no CHECK de `occupations.ended_reason` | #45 | 0008 | main |
| 0021 | Migração (F3-04): a guarda `lw_citizens_population_guard` confere o tipo do evento (`dead` só com `death`, `emigrated` só com `emigration`, troca de região só com `internal_migration`/`immigration`; `adjustment` sempre) | F3-04 | 0017, 0019 | main |
| 0022 | Camadas de atividade A/B/C: `citizen_activity`, `citizen_activity_log`, `activity_jobs`, `agent_decisions.channel` (ADR 0007) | #46 | 0010, 0017 | main |
| 0023 | Economia dos NPCs (ADR 0008): emissão `tick:` só para `econ:wage:`/`econ:endow:` em `lw_ledger_check_restricted`, dote por pessoa, semanas fechadas em sequência, dívidas e pagamentos (só acréscimo), atraso de salário abstrato, consumo das coortes, conferências, `shelter` em `places.kind` (CHECK com a lista inteira, incluindo `police_station` e `prison` da 0026; ADR 0009 §10), fonte `economy:` em `memories_source_vocab` | #50 (ADR no #48) | 0004, 0008, 0011, 0017, 0020 | main |
| 0024 | Consequências da morte, parte 1: `household_members.left_reason/left_caused_by` (+ backfill dos mortos), `job_vacancies`, `business_successions` | #52 | 0001, 0003, 0005, 0008, 0017, 0020 | main |
| 0025 | Worker de turno do agente: `agent_decisions.decision`/`reply_target`/`replied_at`, índices da fila de `phone.message.inbound` e dos marcadores `agent.*` (ADR 0004 §4.1/§4.5, PER-04) | feat/C3-turn-worker | 0002, 0010 | main |
| 0026 | Justiça, etapa 1 do ADR 0009 (base legal): `justice_rules`, `incidents`, `perceptions`, `legal_cases`, `case_evidence`, `warrants`, `flagrante_records`; `police_station` e `prison` em `places.kind` (CHECK com a lista inteira, igual na 0023). Só objetos novos: dá o mesmo resultado aplicada depois da 0027–0032 (teste em `migrate.test.ts`). Operação, captura e custódia (`police_operations` e membros, `target_sightings`, `capture_attempts`, `custody_slots`, `custody`, `custody_arrests`, `prison_visits`) e os tipos de tarefa policiais em `tasks_movement_types` ficam para a migração da etapa 2 (número a reservar) | feat/F5-06-justica-etapa1 | 0001, 0003, 0017, 0023 | em revisão |
| 0027 | Índices parciais da densidade física (F3-08): `tasks_physical_open_idx`, `tasks_physical_recent_idx` (contagem de ocupantes) e `tasks_materialize_deferred_idx` (fila dos adiados) | #55 | 0010 | main |
| 0028 | Temperamento, relações e carma (ADR 0010, parte 1): `relationship_entries` e `karma_entries` (só acréscimo), `relationship_state` (cache reconstruível), `social_acts` (com a pendência da pergunta de confirmação), `commitments`/`commitment_events` (só o esquema; uso na parte 2), `memories.moral_weight` + índice parcial, `rel_rules_versions`. `relationship.reveal` em `admin_actions` fica para uma migração própria (parte 2) | feat/F4-05-relacoes | 0001, 0003, 0010, 0011, 0015, 0017, 0025 | main |
| 0029 | Índice `world_events_player_position_vt_idx` (`virtual_time`, só `player.position`) que a 0022 nunca criou: o nome que ela usou já era do índice da 0009, e o `IF NOT EXISTS` pulou. O índice da 0009 não muda | fix/0029-indice-posicao-virtual | 0009, 0022 | main |
| 0030 | Hora virtual da saída do domicílio: `household_members.left_virtual_at` (óbito e migração interna; backfill das saídas por morte pela hora do evento `death`) | fix/F3-mortes-reprocessar | 0017, 0024 | main |
| 0031 | Relações, parte 2 (ADR 0010 §6, §7.2; revisão do #68): só índices. `task_transitions_finished_vt_idx` (fila do consumidor em tempo virtual), `commitments_open_kind_idx` e `commitments_open_parties_idx` (verificadores e poda), BRIN em `created_at` de `social_acts`, `relationship_entries` e `commitment_events` (`/metrics` por janela). Único parcial `commitment_events_ledger_once_idx` (um lançamento resolve no máximo um `pay`, revisão do #71). | feat/F4-05-relacoes-p2 | 0010, 0028 | main |
| 0032 | Hora virtual da entrada no domicílio: `household_members.joined_virtual_at` (gerador, nascimento e seed; backfill pelo evento do livro demográfico com movimento +1 do cidadão gravado até a entrada) | feat/F4-01-entrada-virtual | 0001, 0017, 0030 | main |
| 0033 | Governo jogável, parte 1 (ADR 0011): `jurisdictions`, `parties` e `offices` (listas fechadas), `party_affiliations`, `party_lists`, `council_seats`, `mandates` (+ `mandate_events`, só acréscimo), `elections`/`election_results`, `gov_rules_versions`, `fiscal_params`, `gov_treasury_weeks`, `gov_cohort_tax_bases`, `gov_treasury_checks` (E6), `opinion_snapshots`; `gov:cohort_tax:` em `lw_world_tick_issue_key_allowed` e na mensagem de `lw_ledger_check_restricted` (mesmo corpo da 0023). Não insere NPC nem região (Paleto Bay e os eleitos vêm do seed) | feat/F5-01-governo-p1 | 0001, 0004, 0017, 0023 | em revisão |
| 0034 | Justiça, etapa 2 do ADR 0009 (operação, captura abstrata e custódia): `police_operations` e `police_operation_members` (uma viva por alvo), `target_sightings` (só acréscimo), `capture_attempts` (uma viva por operação; semente, instante e entradas imutáveis), `custody_slots` (só em `police_station`/`prison`, com staging do mesmo lugar), `custody` (uma ativa por cidadão e por cela), `custody_arrests` (PK `arrest:<operation_id>`; índice por cidadão em condução), `prison_visits` (só o esquema), `justice_jobs` (fila própria dos jobs da justiça); `flagrante_records` ganha `updated_at`, `used_at_virtual`/`used_by` e a transição só `open` → `used`; `places.max_sight_m`; tipos policiais em `tasks_movement_types` (lista inteira). A 0033 (governo, #80), a 0035 (AGR-02) e a 0037 (ofertas) não tocam nenhum desses objetos: dá o mesmo resultado aplicada antes ou depois delas (testes "0034 fora de ordem" e "0035 em qualquer ordem" em `migrate.test.ts`) | feat/F5-16-justica-etapa2 | 0001, 0003, 0010, 0017, 0026 | em revisão |
| 0035 | Agressão autônoma, AGR-02 (ADR 0013 §10): `agr_rules_versions`, `aggression_triggers`, `aggression_scenes`, `aggression_evaluations` (só acréscimo), `player_down_episodes` (só o esquema; a AGR-04 grava) e o CHECK de `activity_jobs.kind` reescrito com a lista inteira (`layer_a`, `layer_b_plan`, `layer_c_step`, `relevance`, `agr_eval`, `agr_close`; a AGR-04 parte desta lista e acrescenta `agr_restitution`). Só objetos novos, fora o CHECK recriado: dá o mesmo resultado antes ou depois da 0033 (#80) e da 0034 (reservada à etapa 2 da justiça), testado em `migrate.test.ts`. Sem FK para `incidents` (0026): o vínculo entra na AGR-04. A 0033 é do #80 e a 0034 está reservada, por isso este PR usa a 0035 | feat/AGR-02-regras-briga | 0001, 0003, 0010, 0017, 0022 | em revisão |
| 0037 | Ofertas pendentes do agente (ADR 0004 §4.6): `agent_offers` (overtime_fee, delay, raise, pickup_place; PendingOffer inteira com o `replay`, uma pendente por par NPC ↔ jogador) e índices da oferta mais recente do par em `agent_offers` e `job_offers`. job_wage continua em `job_offers` (0008). Só objetos novos (IF NOT EXISTS) | fix/contratar-pelo-celular | 0001, 0008 | em revisão |
| 0038 | Catálogo de leis, Leva 1 (ADR 0014 §8): `policy_params` (só acréscimo; parâmetro de política vigente por semana e por escopo), `lw_gov_effect_ok` recriada com o efeito `set_policy_param`, CHECK de `bills` sobre `enacted_fiscal_id` afrouxado (só com `enacted`, sem ser obrigatório). Só objetos novos e uma função recriada; não insere NPC | docs/adr-0014-catalogo-leis (reserva; implementação no F5-30) | 0033, 0036 | reservada |

Próximo livre: 0040 (0036 reservada para o governo, parte 2, PR #88; 0038 reservada para a Leva 1 do ADR 0014; 0039 reservada para o PR #86).

## Regras

1. Antes de criar uma migração, reserve o número aqui (PR ou pedido à guardiã).
2. Migração já no `main` nunca é editada; mudança vira migração nova. Fora do `main`, o autor pode editar a própria.
3. Bancos existentes recebem migrações pendentes fora de ordem (o runner aplica o que falta). Cada migração precisa dar o mesmo resultado em qualquer ordem relativa às já existentes; se não der, é renumerada para o próximo livre antes do merge.
4. Respeite a coluna "Depende de": um PR não entra no `main` antes das migrações de que depende.
5. Migração de branch não roda no banco `livingworld` do compose (use bancos de teste descartáveis). Nunca rode `docker compose down -v`.
6. A guardiã do plano atualiza a coluna "Estado" a cada merge.
7. A partir da 0017, toda migração que insira NPC (ou mude camada, região ou status contado de um NPC) abre evento demográfico na mesma transação (`demographic_events` + `lw.demographic_event`, com os movimentos do livro); sem isso, o COMMIT falha por R3 ou pelas guardas da 0017.
