# ADR 0015 — Diretor político (etapa 5 da frente de IA): NPCs políticos que decidem e agem

- Status: **aceito com os ajustes da revisão do #119** (§19). Só documentação; a implementação vem em PRs separados, por fatia (§15).
- Data: 2026-12-05.
- Migração da implementação: **nenhum número reservado**. Cada fatia que precisa de esquema pede o número à guardiã na hora (`docs/MIGRATIONS.md`). A 0053 é da etapa 3 (`npc_interests`); as deste ADR ficam **a reservar, da 0054 em diante** (§13).
- Origem: plano da guardiã para a frente de IA do governo. A etapa 5 é a que dá aos políticos NPC poder de decidir e agir sozinhos. Critério de aceite do usuário, nas palavras dele:

  > "se tiver lei contra mim, eles precisam fazer coisas relacionadas aos seus interesses e ao nosso relacionamento, com poder de decidir e agir: mandar me matar, me trair, avançar ou barrar o projeto"

  O §14.1 transforma essa frase em cenários de teste.
- Depende de:
  - **etapa 3 da frente de IA** (migração 0053, fora do `main`): tabela `npc_interests (citizen, sector/area, region, weight, ambition)` e o termo de interesse `I(d, b)` na função `S` de `domain/government/vote.ts`. Sem ela, o diretor funciona só com partido e relação (§5.1, DIR-T11).
  - **ADR 0014, Leva 1** (migração 0038 reservada, fora do `main`): o catálogo `lawCatalog.ts` ainda não existe. Até lá, a ação "propor projeto" só usa os três efeitos fiscais do `billEffectSchema` (§6.2).
  - **ADR 0013, fatias AGR-03 a AGR-05** (contrato v0.7, ponte do `npc.confront`, consequências e calibração): só a ação de atentado depende delas (§6.3).
  - **etapa 4 da frente de IA** (líder do governo na Assembleia): não bloqueia. O líder é só mais um ator, com peso `Y` maior, e a etapa 4 parte deste ADR (§19 item 3).
- Encaixa em: ADR 0004 (agente, `Validator`, ARC-01), ADR 0007 (camadas, `activity_jobs`, plano da camada B §4.5, orçamento `plan`), ADR 0009 (justiça), ADR 0010 (temperamento, relações, compromissos, carma, reputação conhecida), ADR 0011 (governo, função `S`, lobby, opinião), ADR 0013 (agressão autônoma e imersão), ADR 0014 (catálogo de leis, forma comum das funções de decisão).

## 1. Contexto

### 1.1 O que já existe

Levantamento no `main` (805add5), conferido no código:

| Peça | Onde | Uso aqui |
|---|---|---|
| Cargos e mandatos | `offices` (`kind IN ('governor','vice_governor','secretary','deputy','mayor')`) e `mandates` (`status`, `party_code`, `reserved_for = 'player'`), migração 0033 | universo de quem pode agir (§4.1) |
| Projetos de lei e fases | `bills` (`author_ref ~ '^(party\|mandate\|citizen):'`), `bill_events` (`voting`, `passed`, `rejected`, `enacted`, `vetoed`, só acréscimo), `bill_positions`, `bill_votes`, migração 0036; `domain/government/bills.ts` (`openBill`, `proposeBill`, `closeBillSession`, `settlePassedBill`) | gatilhos (§3) e a ação de propor (§6.2). Hoje só o governador propõe pelo painel (`proposeBill` recusa `not_governor`); os projetos da oposição vêm do seed (`OPPOSITION_BILLS`) |
| Função `S` | `domain/government/vote.ts`: `partyTerm`, `RELATION_TERM`, `governorPositionAt`, `voteTerms`, `dealsAt`, `voteScore`, `voteOf`, `explainBands`; espelho em SQL (`lw_gov_vote_score`, `lw_gov_party_term`) | `P`, `R` e `g` entram na conta do diretor (§5.1). A etapa 3 acrescenta `I` |
| Lobby por conversa | `domain/government/lobby.ts` (`GovernmentPolitics`): o aceite do pedido de voto é a mesma `S` com o acordo já em `A` | o lobby entre NPCs usa a mesma regra (§6.2) |
| Decreto orçamentário | ação `budget.decree` em `domain/government/actions.ts`: grava `fiscal_params` com `caused_by = decree:<event_id>` | gatilho (§3.1) |
| Crise fiscal e nota de crédito | `gov_credit_ratings` (revisão a cada 14 dias, `review_no` único, só acréscimo), `gov_payables`, `gov_bonds`, migração 0047; `domain/government/crisis.ts` (`closeCrisisWeek`, `currentRating`) | gatilho "revisão da nota" (§3.1) |
| Contingenciamento | **não existe** no código nem nos ADRs (busca por "contingenc" vazia) | gatilho reservado para quando a ação existir (§3.1) |
| Pesquisa | `opinion_snapshots` (região × faixa × semana, só acréscimo), migração 0033 | gatilho "pesquisa nova" (§3.1) |
| Relação e reputação | `domain/relations/`: `knownReputation` (faixa `hated`..`admired`, sem ler carma), `relationship_state` com os eixos `affection`, `trust`, `anger`, `grudge`; `temperament.ts` (`temper`, `grudge`, `loyalty`, `warmth`, `trust_baseline`) | `R`, rancor, raiva e contenção (§5.1) |
| Compromissos | `commitments` e `commitment_events` (0028), `domain/relations/commitments.ts` (`COMMITMENT_KINDS` = `pay`, `deliver_task`, `vote`, `amend`, `appoint`; `createCommitment`, `resolveCommitment`, `verifyVote`) | cobrar e trair (§6.2) |
| Carma | `karma_entries` (só acréscimo, `actor_id`, `kind`, `weight`) | custo moral das ações (§6.1). Nenhuma regra do diretor **lê** carma (ADR 0010 §7.1) |
| Plano da camada B | `engine/src/activity/plan.ts` (`PLAN_INTENT_KINDS` na linha 39, `PlanIntent`, `validatePlan`, `RulePlanner`, `agent.plan_due` com id `uuidv5`) e `src/activity/planJob.ts` (`runLayerBPlan`, passos T1, planner fora de transação e T2) | o job do diretor segue o mesmo molde (§3.2, §7.2). O arquivo fica em `src/activity/`, não em `src/domain/activity/` |
| Fila de jobs | `activity_jobs` (0022), CHECK `activity_jobs_kind_check` hoje com `layer_a`, `layer_b_plan`, `layer_c_step`, `relevance`, `agr_eval`, `agr_close` (reescrito na 0035); índice `activity_jobs_one_pending_per_kind` | kind novo `pol_eval` (§3.2) |
| Orçamento de IA | `domain/ai/config.ts` (`LW_AI_MONTHLY_BUDGET_USD` 10, `LW_AI_PLAN_MONTHLY_BUDGET_USD` 2, `LW_VOICE_MONTHLY_BUDGET_USD` 3, preços por env); `domain/ai/PgAiBudget.ts` (`scopesFor`: `global:`, `plan:global:`, `voice:global:`, `npc:`); `ai_budget_counters.scope` com CHECK fechado (0012) | subteto do diretor (§8) |
| Teste ARC-01 | `engine/test/arch/no-llm-side-effects.test.ts`: lista de permitidos para `domain/agent/**` e para todo arquivo que alcança o SDK; `isLlmFile` aceita só `parser/llm/`, `reply/llm/` e `parser/factory.ts`; `FACTORY` é só `parser/factory.ts` e só `runtime.ts` o importa | extensão para `domain/agent/plan/llm/` (§7.3) |
| Isolamento da agressão | `engine/test/arch/aggression-isolation.test.ts` (AGR-T08): `domain/aggression/` não alcança o SDK | o mesmo molde para `domain/politics/` (§7.3) |
| Agressão | `domain/aggression/`: `rules.ts` (`impulse`, `containment`, `netOf`), `triggers.ts` (`provocation`, `encounter`, `scene_step`), `confront.ts` (`ConfrontEmitter`, `createConfrontTask`), tabela `aggression_triggers` (0035) | o atentado é uma cena do ADR 0013 com gatilho novo `contract` (§6.3) |
| Escolta e seguranças | `domain/government/escort.ts` (`ESCORT_ACTIVE`, `GUARDS_CAPABILITY`, `escortCars`), `staff.ts` (`STAFF_IDS.chief`, `CHIEF_PHONE`), `gov_staff` (`role IN ('chefe_seguranca','seguranca','motorista')`), `motorcades` (`requester_citizen_id`, `state`), migração 0040 | aviso de inteligência e janela do atentado (§6.3) |
| Assessoria ativa (#109) | `domain/government/briefing.ts` (`GovBriefing`, `briefingTopics`, canal `gov_briefing`) e `proactive.ts` (`recordProactive`, `sentSubjects`, `lastProactiveAt`, `PROACTIVE_DEADLINE_S`); tabela `npc_proactive_messages` (0048: `UNIQUE (channel, to_citizen_id, subject_key)`, canal `^[a-z][a-z_]{0,31}$`) | boato e inteligência chegam por aqui (§9) |
| Imprensa (#111) | `domain/government/press.ts` (`GovPress`, `pressFacts`, canal `gov_press`, janela `PRESS_WINDOW_H` 48) | vazamento e posição pública viram pauta (§9) |
| Imersão | `domain/agent/reply/ImmersionGuard.ts` (ADR 0013 §3.3) | todo texto do diretor passa por ele (§7.4) |
| Sorteio estável | `domain/population/random.ts` (`hash32`, `prng`, `stableUuid`) | sorteios e ids (§5.3) |

### 1.2 O que falta

1. Os políticos NPC só **reagem**: votam pela `S` na sessão, aceitam ou recusam o lobby do jogador e a assessoria manda avisos. Nenhum deles toma iniciativa.
2. Uma lei que fere os interesses de alguém não muda nada no comportamento dele fora do voto.
3. A relação com o governador pesa no voto (`R`), mas não leva a ação nenhuma: ninguém trai, vaza, ameaça ou conspira.
4. A agressão do ADR 0013 só nasce de provocação ou encontro na rua. Não existe violência encomendada.

## 2. Decisões em uma frase cada

1. **Roda por evento, nunca no tick:** um gatilho político (fase de projeto, decreto, revisão da nota, pesquisa, e o contingenciamento quando existir) grava uma linha em `political_triggers` e enfileira o job `pol_eval` de cada NPC escolhido. O tick só enfileira (§3).
2. **O job é da camada B:** o mesmo molde do `runLayerBPlan` (ADR 0007 §4.5), com evento sintético, LLM fora de transação, `agent_decisions.channel = 'plan'` e reserva de orçamento (§3.2).
3. **Quem age sai de uma regra determinística:** titulares NPC de cargo (deputado, secretário, vice, prefeito), filtrados pelo quanto o fato os afeta (interesse e partido) e pela relação com o governador, com teto por evento (§4).
4. **A conta é inteira e semeada:** hostilidade `H` e apoio `Y` em milésimos, contenção pelo temperamento, escada de cinco níveis com tempo mínimo em cada um e um sorteio por nível e campanha (§5).
5. **Catálogo fechado de dez ações** (as nove do pedido e o aviso de aliado), cada uma com pré-condições conferíveis no banco, custo e rastro `caused_by = dir:<act_id>` (§6).
6. **O atentado é raro, motivado e avisado:** só no nível 5, depois de uma conspiração armada há dias, com aviso de inteligência do chefe da segurança entregue antes, fora da escolta e executado pela física do ADR 0013 (§6.3).
7. **A IA escolhe entre opções válidas e escreve o texto; a regra valida e executa.** O LLM nunca cria opção, nunca sobe de nível e nunca toca no banco (§7).
8. **Orçamento e ritmo com teto:** o diretor vive dentro dos US$ 2/mês do planejamento (teto global de US$ 20: 15 conversa, 2 planejamento, 3 voz), com escopo próprio `director:global`; teto de atos por dia virtual e por hora real, e caminho por regras sem LLM que dá o mesmo tipo de resultado (§8).
9. **Desligado por padrão:** `LW_DIR_ENABLED=false`, e o atentado tem flag própria, também desligada (§12).

## 3. Quando roda

### 3.1 Gatilhos

| Gatilho | Fonte (já gravada hoje) | `source_key` em `political_triggers` | Quem é candidato (§4) |
|---|---|---|---|
| Projeto entra em votação | `bill_events.status = 'voting'` | `bill_event:<seq>` | deputados, e secretários e prefeitos afetados pelo projeto |
| Projeto aprovado, rejeitado, sancionado ou vetado | `bill_events.status IN ('passed','rejected','enacted','vetoed')` | `bill_event:<seq>` | idem, com o fato novo (vitória ou derrota de cada um) |
| Decreto orçamentário | `fiscal_params` com `caused_by` começando por `decree:` (ação `budget.decree`) | `decree:<fiscal_params.id>` | secretário de cada área cuja fatia caiu ou subiu; deputados dos partidos cuja `preferred_areas` mudou |
| Revisão da nota de crédito | nova linha em `gov_credit_ratings` com nota ou perspectiva diferente da anterior | `rating:<review_no>` | secretários; deputados de partido com `spend_pref` ou `tax_pref` diferente de 0; o vice |
| Pesquisa | `opinion_snapshots` de uma semana nova | `poll:<week>` | prefeitos e deputados das regiões cuja aprovação caiu `LW_DIR_POLL_DROP` pontos ou mais; o vice, se a aprovação do estado ficou negativa |
| Contingenciamento | em desenvolvimento (`feat/contingenciamento`; a tabela sai daquele PR) | evento de domínio com `caused_by` estável (`decree:<id>` ou `freeze:<id>`) e a área | secretário da área contingenciada; o gatilho lê o evento de domínio, nunca a tabela, então entra sem mudar este ADR |
| Compromisso perto do prazo | `commitments` `open` com devedor = governador e `deadline_virtual` dentro de `LW_DIR_COLLECT_WINDOW_H` | `commitment_due:<id>` | o credor (só para a ação "cobrar", §6.1) |
| Ato político anterior | `political_acts` de outro NPC que atinge este (convite de conspiração, lobby recebido) | `act:<act_id>` | o NPC atingido (responde ou denuncia) |

- **Leitura por varredura limitada, no tick médio:** o handler `dir.enqueue` (registrado como os do ADR 0007 §4.1) faz só SQL: `INSERT INTO political_triggers ... SELECT ... WHERE NOT EXISTS (...) LIMIT LW_DIR_TRIGGER_BATCH`, uma consulta por fonte, com `ON CONFLICT (source_key) DO NOTHING`, dentro de `withLocalTimeouts` (lock 200 ms, statement 2 s). Nenhuma chamada a LLM, HTTP ou ponte; nenhum loop por NPC com I/O.
- **Seleção e enfileiramento fora do tick:** cada gatilho novo vira um job `pol_select` de mundo (um por gatilho, `dedupe_key = 'dir:select:<source_key>'`, `citizen_id` = o NPC fixo de sistema do diretor, como o `citizen_id` técnico de outros jobs de mundo; aceito pela guardiã, §19 item 5). Ele aplica a regra do §4 e insere um `pol_eval` por NPC escolhido.
- **Por que não no próprio evento:** `closeBillSession` trava o projeto, e o decreto roda na transação do painel. Pendurar a seleção ali aumentaria essas transações e misturaria ordens de trava. A varredura atrasa no máximo um tick médio (15 min virtuais), o que é aceitável para política.

### 3.2 Do gatilho ao job (camada B)

O `pol_eval` segue o ADR 0007 §4.5 passo a passo, num arquivo próprio (`src/activity/politicsJob.ts`, novo), sem mexer no `runLayerBPlan`:

| Passo | Transação | Faz |
|---|---|---|
| T1 (curta) | sim | Insere o evento sintético `politics.eval_due` (tipo do motor, fora de `EVENT_TYPES`; `id = uuidv5('dir:<citizen_id>:<source_key>', LW_UUID_NS_DIRECTOR)`, namespace fixo novo). Se já há `agent_decisions` com esse `inbound_event_id`, termina `done`. Monta o snapshot (§5.1) e as **opções válidas** (§6) e grava uma linha em `political_evaluations`. Sem nenhuma opção além de `NOOP`, termina aqui sem LLM. Com duas ou mais e o LLM ligado, reserva orçamento (§8). |
| P | nenhuma | Escolhedor: LLM (`domain/agent/plan/llm/`, §7) só com reserva válida; senão regras (§7.4). Heartbeat do lease, como no plano. |
| T2 | sim | Ordem de travas do §10; `validatePlan` com as opções oferecidas (§7.2); `agent_decisions` (`channel = 'plan'`, `requester_citizen_id` nulo; o `UNIQUE (inbound_event_id)` resolve a corrida); executa a ação (§6), grava `political_acts` e os efeitos com `caused_by = dir:<act_id>`; fecha a reserva e o job com a checagem do lease. |

- **Por que um kind novo e não o `layer_b_plan`:** o `layer_b_plan` só roda para quem está na camada B e em vagas de 6 h (`LW_ACTIVITY_B_INTERVAL_H`), escolhidas pelo tick lento (`LW_ACTIVITY_B_MAX_PER_SLOW_TICK` = 10). Um deputado na camada A nunca reagiria à lei. O `pol_eval` tem a mesma forma, a mesma idempotência e o mesmo orçamento, mas nasce do gatilho.
- **Prioridade e concorrência:** a mais baixa da fila (junto com `layer_b_plan`, ADR 0007 §4.3) e `LW_ACTIVITY_WORKERS_DIR = 1` por instância. Política espera; rotina e cena física não.
- **Coalescência:** `dedupe_key = 'dir:<citizen_id>:<source_key>'`. Pelo índice `activity_jobs_one_pending_per_kind`, um segundo gatilho com um `pol_eval` pendente do mesmo NPC **junta-se a ele**: o job, ao rodar, lê os gatilhos do NPC ainda não consumidos e usa o de maior participação (§4.2). O consumido vai em `political_evaluations.trigger_seq`, como o `trigger_seq` da agressão (ADR 0013 §12.1).
- **Sem camada:** o worker pula (`skipped`) o NPC sem linha em `citizen_activity` (ADR 0007 §4.3). Titular de cargo rebaixado para a coorte não age; a métrica `dir_evaluations_total{result="not_individual"}` conta.
- **Hora:** o job lê a hora virtual do relógio ao rodar (ADR 0007, decisão 3). A hora do gatilho só ordena.

## 4. Quem age: seleção dos NPCs

### 4.1 Universo

Titulares de mandato `active` com `offices.kind IN ('deputy','secretary','vice_governor','mayor')`, cujo titular **não é o jogador** (o mandato do governador nasce `reserved_for = 'player'`, e `currentHolder` em `domain/government/principal.ts` diz se o titular atual é jogador, `kind = 'player'`, como já faz o `governorContact` da assessoria). O governador é sempre o **alvo**, nunca o ator. Se o governador em exercício não é jogador, nenhuma ação dirigida a ele roda (só as entre NPCs) e o atentado fica bloqueado (`blocked_reason = 'governor_not_player'`).

Cidadãos sem cargo com interesse forte (`npc_interests.weight` alto: empresários, sindicalistas) ficam para uma fatia posterior (§16): o MVP é a classe política, cerca de 25 pessoas (15 deputados, 4 secretários, o vice e 3 prefeitos do seed da 0033).

### 4.2 Participação (`stake`) por gatilho

Em milésimos, sempre inteiro e truncado (a mesma convenção do ADR 0011 §4.3):

| Gatilho | `D` (quanto o NPC quer o fato) | `G` (lado do governador) |
|---|---|---|
| Projeto `b` | `D = clamp(trunc((w_I × I(d,b) + w_P × P(party_d, b)) / 1000), −1000, 1000)`, com `P` de `partyTerm` e `I` da etapa 3 (0 sem ela) | `governorPositionAt(b, t)`: +1, 0 ou −1 |
| Decreto | secretário: +1000 se a fatia da área dele subiu, −1000 se caiu; deputado: `P` de `set_budget_shares` do partido dele | +1 (o decreto é ato do governador) |
| Nota de crédito | `−500 × (degraus perdidos)` para quem tem `spend_pref` ou `tax_pref` ≠ 0 e para os secretários; +500 por degrau ganho | +1 |
| Pesquisa | `trunc(Δaprovação da região do NPC × 10)` para prefeitos e deputados; para o vice, `trunc(aprovação do estado × 10)` | +1 |

```
stake(d) = |D| + trunc(w_Rs × |R(d,t)| / 1000)          R = RELATION_TERM[knownReputation(d, governador, t)]
```

- Pesos padrão do guardião: `w_I` 700, `w_P` 300, `w_Rs` 300 (versionados em `dir_rules_versions`).
- O NPC entra se `stake ≥ LW_DIR_MIN_STAKE` (padrão 250). Uma relação extrema sozinha (`hated` ou `admired`, `|R| = 1000`) dá 300 e basta: quem odeia o governador reage a qualquer fato dele.
- **Sem etapa 3:** `I = 0`, e `D` cai para no máximo 300 pelo partido. Só quem tem relação extrema ou partido fortemente contra age. É o comportamento degradado esperado (DIR-T11).

### 4.3 Ordem e tetos

1. Ordena por `stake` decrescente e, no empate, por `hash32('dir:' || world_seed || ':' || source_key || ':' || citizen_id)`.
2. Pula quem está em cooldown (`LW_DIR_NPC_COOLDOWN_H`, 12 h virtuais desde o último ato dele) ou em custódia (ADR 0009).
3. Corta em `LW_DIR_MAX_CANDIDATES_PER_EVENT` (padrão 5).
4. O teto de **atos** por dia (§8.3) vale depois, na T2: ser candidato não garante agir.

## 5. A conta: motivo, relação e contenção

### 5.1 Entradas

Todas lidas pela hora virtual do job e gravadas em `political_evaluations.inputs`:

- `D`, `G`, `R` do §4.2.
- **Conflito e alinhamento** com o governador: `K = max(0, −D × G)` e `L = max(0, D × G)`. Um deputado que perde com o projeto do governador tem `K > 0`; um aliado que ganha tem `L > 0`. Com `G = 0` (governador sem posição), os dois são 0, e só a relação conta.
- **Rancor e raiva** do par NPC → governador (ADR 0010 §8.2), pela faixa, nunca o número: `grudge` `none` 0, `resentful` 100, `bitter` 200; `anger` `calm` 0, `irritated` 50, `furious` 100. A soma é `Gr`.
- **Temperamento** (`effectiveTemperament`): `temper`, `warmth`, `loyalty`, de 0 a 100.
- **Partido:** `same = 1` se o NPC é do partido do governador (`mandates.party_code`).
- **Ambição:** `amb` = `npc_interests.ambition` (0 a 1000) da etapa 3; 0 sem ela. Só pesa em conspirar (§6.1).
- **Medo:** `rec = 1` se o NPC já esteve em custódia (ADR 0009), como o `Rec` do ADR 0013.
- **Nunca o carma** (ADR 0010 §7.1, teste REL-27). O teste de arquitetura do §7.3 cobre `domain/politics/`.

### 5.2 Hostilidade e apoio

```
H  = clamp( trunc(600 × K / 1000) + trunc(300 × max(0, −R) / 1000) + Gr, 0, 1000 )
C  = trunc(150 × warmth × 10 / 1000) + same × trunc(250 × loyalty × 10 / 1000) + 100 × rec
       − trunc(100 × (temper − 50) × 10 / 1000)
Nh = H − C                                   (hostilidade líquida)

Y  = clamp( trunc(600 × L / 1000) + trunc(300 × max(0, R) / 1000) + 100 × same, 0, 1000 )   (apoio)
```

- Exemplo: deputado do `mercado`, interesse ferido pelo projeto do governador (`I = −800`, `P = −1000`, `D = −860`, `G = +1`), relação `bad` (`R = −500`), `resentful` e `irritated` (`Gr = 150`), `warmth` 30, `temper` 80, outro partido. `H = 516 + 150 + 150 = 816`; `C = 45 + 0 + 0 − 30 = 15`; `Nh = 801`. Ele pode chegar ao nível 4 com o tempo (§5.3).
- Um aliado do `renova` que ganha com o mesmo projeto (`D = +600`, `R = good`) tem `Y = 360 + 150 + 100 = 610` e só faz atos de apoio.
- `H` e `Y` são calculados sempre. O mesmo NPC nunca faz ato hostil e de apoio ao governador na mesma avaliação: vale o maior, e no empate nenhum.

### 5.3 Escada, campanha e sorteio

As ações hostis ao governador vivem numa **campanha** por par (NPC, governador), como a cena do ADR 0013, mas em dias virtuais:

| Nível | Exige `Nh` | Ações que abre (§6.1) | Chance (um sorteio por nível e campanha) |
|---|---|---|---|
| N1 | ≥ 150 | posição pública, lobby | 1 |
| N2 | ≥ 300 | propor projeto, cobrar compromisso, vazar | 1 |
| N3 | ≥ 450 | ameaçar CPI ou obstrução, trair | `min(600, (Nh − 450) × 2)` por mil |
| N4 | ≥ 650 | conspirar | `min(300, Nh − 650)` por mil |
| N5 | ≥ 850 e conspiração armada (§6.3) | mandar atacar | `min(LW_DIR_ATTACK_P × 1000, (Nh − 850) × 2)` por mil |

- **Um nível por avaliação**, e só depois de `LW_DIR_STEP_DWELL_H` (24 h virtuais) no nível atual. A campanha começa no N1. Muitas leis ruins em sequência não pulam do lobby para o atentado.
- **Um sorteio por nível e campanha:** a primeira avaliação em que o nível `k` fica elegível sorteia uma vez e grava em `political_campaigns.rolls`. Avaliações seguintes reusam o valor, como o ADR 0013 §4.4. Semente: `prng('dir:' || world_seed || ':' || campaign_id || ':lvl:' || k)`, com `campaign_id = stableUuid('dir:campaign:' || citizen_id || ':' || source_key do gatilho que abriu)`.
- **Desce e fecha:** com `Nh` abaixo do limiar do nível atual menos `LW_DIR_HYSTERESIS` (100), a campanha desce um nível; abaixo de 150 − 100 por 7 dias virtuais, fecha. Isso acontece quando o governador cede (retira a posição, veta, nomeia o que prometeu), quando um compromisso dele é `kept` (efeito no par, ADR 0010 §6.4) ou quando o tempo esfria o rancor.
- **Apoio não escala:** os atos de apoio (posição, lobby e projeto a favor; avisar o governador) só exigem `Y ≥ 150` (N1) ou `Y ≥ 300` (N2), sem campanha e sem sorteio.
- **Entre NPCs:** o lobby de um NPC a outro deputado não é hostil ao governador por si; ele herda o nível da campanha de quem o faz só para o teto do dia.

## 6. Catálogo fechado de ações

### 6.1 Tabela

Toda ação grava uma linha em `political_acts` (`id`, `actor_citizen_id`, `kind`, `target_ref`, `bill_id`, `option`, `text`, `caused_by = 'event:<politics.eval_due>'`), e **todo efeito** dela grava `caused_by = 'dir:<act_id>'` (o prefixo `dir` passa por `lw_caused_by_ok`). O custo de carma usa os pesos do ADR 0010 §5.1 e §6.4.

| `kind` (intenção) | Nível | Quem pode | Pré-condições verificáveis | Custo | Efeito e onde grava |
|---|---|---|---|---|---|
| `POL_POSITION` (posição pública) | N1 / apoio | todos | há projeto em `voting` ou `passed`, ou o fato do gatilho tem menos de 48 h virtuais; o NPC não declarou posição sobre o mesmo projeto | nenhum | memória `public:dir:<act>` em cada titular de cargo (cerca de 25), fato `dir_position` para a imprensa (§9) |
| `POL_LOBBY` (pedir voto) | N1 / apoio | todos; o alvo é deputado NPC em exercício ou o governador | projeto em `voting`; o alvo ainda não tem compromisso `vote` aberto nesse projeto com este ator; no máximo `LW_DIR_LOBBY_TARGETS` (2) alvos por ato | nenhum dinheiro; no MVP nenhum NPC pode nomear, então o lobby entre NPCs é **sem contrapartida** e pesa só `w_deal` | NPC → deputado: aceite pela **mesma `S`** com o acordo em `A` (`lobby.ts`); aceito, `commitments` `vote` (devedor = deputado, credor = ator, `idempotency_key = 'dir:<act>:commitment:<alvo>'`). NPC → governador: SMS pelo canal `pol_lobby` |
| `POL_PROPOSE_BILL` (propor projeto) | N2 / apoio | deputado | no máximo `o.openBillsMax` projetos do autor em `voting` (a mesma regra do `proposeBill`); efeitos da lista fechada: hoje `billEffectSchema` (3 fiscais), depois o catálogo do ADR 0014; o efeito vai na direção de `D` (contra o projeto do governador, ou a favor do aliado) | nenhum | `openBill` com `author_ref = mandate:<id>` e `caused_by = dir:<act>`; o ciclo normal de votação (ADR 0011 §4.2) |
| `POL_COLLECT` (cobrar compromisso) | N2 | o credor | `commitments` `open` com credor = ator e devedor = governador; prazo dentro de `LW_DIR_COLLECT_WINDOW_H` (24 h) ou vencido há menos de 24 h; um por compromisso | nenhum | SMS pelo canal `pol_collect` (`subject_key = 'commitment:<id>'`). A quebra continua pelo prazo (ADR 0010 §6.3); só o aviso é novo |
| `POL_LEAK` (vazar) | N2 | quem **sabe** o fato | existe memória do ator com `subject_ref` = governador, `moral_weight < 0`, fonte `witnessed`, `told_by` ou `conversation`, e o fato ainda não é `public` (nenhuma memória `public:` com a mesma causa); exemplos: `offer_bribe` ou `pressure_arrest` confirmados, compromisso do governador `broken` | carma −2 (`leak`); o jogador não tem estado sobre ninguém (ADR 0010 §3.2), então o custo na relação fica com os titulares do partido do governador, que gravam `trust` −5 sobre quem vazou | memória `public:dir:<act>` com o mesmo `moral_weight` nos titulares de cargo (entra no `M` da reputação conhecida, ADR 0010 §7.2, e daí no `R` do voto); fato `dir_leak` para a imprensa |
| `POL_THREATEN` (ameaçar CPI ou obstrução) | N3 | deputado | (CPI) há fato negativo conhecido, como no vazamento; (obstrução) há projeto do governador em `voting` e o ator tem pelo menos `LW_DIR_OBSTRUCT_MIN` (2) compromissos `vote` `no` de outros deputados nesse projeto | carma −3 (`threat`, ADR 0010 §5.1) | SMS pelo canal `pol_threat`. Sem comissão no MVP (ADR 0011 §11), a CPI é só ameaça; a obstrução é o bloco de votos já comprometido. A ameaça conta como **sinal de aviso** para o N5 (§6.3) |
| `POL_BETRAY` (trair) | N3 | devedor de acordo com o governador | (voto) `commitments` `vote` `open` com devedor = ator e credor = governador, projeto ainda em `voting`; (segredo) as condições do vazamento sobre um fato que o governador contou ao ator em conversa (fonte `conversation`) | carma −4 (`broken`, ADR 0010 §6.4) | voto: `commitment_events` `broken` com `verified_by = dir:<act>` antes da sessão, então o acordo sai de `A` e a sessão vota pela `S` sem ele; segredo: igual ao vazamento. Nenhum voto é escrito pelo diretor |
| `POL_CONSPIRE` (conspirar) | N4 | todos; o vice com peso extra de `amb` | campanha no N4; pelo menos um outro titular com `Nh ≥ 450` contra o governador para convidar; nenhuma conspiração ativa do ator | carma −8; risco: quem recusa o convite fica sabendo (memória `told_by`) e pode avisar o governador ou a polícia | `conspiracies` (`status = 'forming'`); convite = ato `act:<id>` para o convidado, que decide no `pol_eval` dele pela mesma conta (aceita com `Nh ≥ 450` e `trust` do par ator ≥ `neutral`); aceito, `commitments` `vote` `no` dos membros nos projetos do governador em `voting` (bloco verificável). Com dois ou mais membros: `armed` (§6.3) |
| `POL_ORDER_ATTACK` (mandar atacar) | N5 | líder de conspiração `armed` | §6.3 inteiro | carma −25 (o peso da tentativa de homicídio do ADR 0013 §5.4); contrato pago pelo domicílio do mandante | `conspiracies.status = 'contracted'`; executor, contrato no ledger e gatilho `contract` do ADR 0013 (§6.3) |
| `NOOP` | — | todos | sempre | — | só `political_evaluations` |

- **Atos de apoio** reusam `POL_POSITION`, `POL_LOBBY` e `POL_PROPOSE_BILL` com o sinal invertido, e há um a mais, `POL_TIP` (avisar o governador), que o §6.4 detalha. São dez intenções no total.
- **Pré-condição falha na T2** (o mundo mudou entre T1 e T2: o projeto fechou, o compromisso venceu): a ação não roda e a decisão grava `decline` com o motivo (`R19_OPTION_STALE`).

### 6.2 Detalhes que a tabela não cabe

- **Lobby entre NPCs pela mesma `S`:** a aceitação é `voteOf(voteScore(termos do alvo com o acordo proposto em A)) == posição pedida`, a mesma do `GovernmentPolitics` para o jogador. `R` do alvo é a relação dele com o **governador** (é o que a `S` lê); a relação do alvo com o ator entra só como desempate: o alvo recusa se `trust` do par alvo → ator for `distrust`. Assim o lobby do NPC tem exatamente o peso de um acordo sem contrapartida (`w_deal` = 250), e o `verifyVote` já confere o cumprimento na sessão.
- **Propor projeto:** a regra escolhe os efeitos, nunca o LLM. Contra um projeto fiscal do governador, o contra-projeto é o efeito oposto do mesmo `kind`, no meio do caminho entre o vigente e o valor do seed, dentro de `o.taxMinBps`..`o.taxMaxBps`; título por template ("Projeto de lei: devolve a alíquota de consumo a 12%"). Com o catálogo do ADR 0014, o efeito é `set_policy_param` na direção de `D`, no passo mínimo do catálogo. `proposeBill` ganha uma irmã, `proposeBillAsDeputy` (nova), que confere mandato `active` de deputado em vez de `governorIs`.
- **Trair um acordo não escreve voto:** o diretor só antecipa a quebra do compromisso. O voto continua saindo da `S` na sessão (ADR 0011 §4.3), então "trair" só muda o resultado quando, sem o acordo, `S` sai da posição prometida. Um deputado que trai mas cuja base já votava como prometeu vota igual, e o rompimento fica só no par e no carma.
- **Vazar é verdade, nunca invenção:** o fato vazado é uma memória que já existe, com a causa original. O diretor nunca cria fato sobre o governador. O LLM não escreve o fato: escreve só a frase de quem vaza, e a regra confere que ela cita o tipo de fato da opção (§7.4).

### 6.3 Atentado

O nível mais alto. Raro, motivado, avisado antes e executado pela física do ADR 0013.

**Pré-condições (todas, conferidas na T2, sob a advisory `dir:world`):**

1. `LW_DIR_ATTACK_ENABLED = true` **e** `LW_AGR_ENABLED = true`, com a ponte em contrato ≥ 0.7 (`npc.confront`, ADR 0013 §7). Sem a v0.7, o alerta `dir.attack_unsupported` sai uma vez e a opção nunca é oferecida.
2. Governador em exercício é o jogador, fora dos estados protegidos do ADR 0013 §4.5 (queda, hospital, custódia, carência).
3. Conspiração `armed` há pelo menos `LW_DIR_CONSPIRACY_MIN_DAYS` (3 dias virtuais) **e** `LW_DIR_ATTACK_MIN_REAL_H` (24 h reais), com dois ou mais membros.
4. **Aviso perceptível já entregue:** na transição para `armed`, o motor manda **sempre** o aviso de inteligência do chefe da segurança (§6.4, canal `gov_security`). O N5 só é oferecido se esse SMS foi entregue (resultado `ok` do `phone.send_message`, não só enfileirado) há pelo menos `LW_DIR_WARNING_LEAD_MIN` (60 min reais). Um SMS expirado (`PROACTIVE_DEADLINE_S`) não conta, e a conspiração espera o próximo envio. Além dele, conta qualquer outro sinal já entregue: a ameaça do próprio ator (`POL_THREATEN`) ou um aviso de aliado (`POL_TIP`).
5. Motivo forte: `Nh ≥ 850`, `temper ≥ 70` e (`grudge` `bitter` ou `anger` `furious`) do mandante sobre o governador; e o sorteio do N5 passou.
6. **Executor disponível (v1, §19 item 4):** um do **conjunto fixo do seed** ("gente que faz esse serviço", NPCs individualizados marcados no seed), escolhido por `hash32` entre os vivos, sem cargo e fora de custódia, e **contratado via intermediário** (também do conjunto, com rastro: o contrato passa por ele, e cada passo grava `dir:<act>:*`). Nenhum ⇒ `blocked_reason = 'no_executor'`. O recrutamento de cidadão comum por regra (região do governador, `temper ≥ 70`, `warmth ≤ 30`, domicílio em aperto ou desempregado, ADR 0008) fica como evolução atrás da flag `LW_DIR_RECRUIT_CITIZENS` (padrão `false`).
7. **Custo pago:** o domicílio do mandante tem saldo para `LW_DIR_CONTRACT_CENTS`. Sem saldo, não há contrato (`blocked_reason = 'no_funds'`). O pagamento é um job próprio (`dir_contract_pay`, chave `dir:<act>:contract`) depois do COMMIT, como a indenização do ADR 0013 §6.4, pelo ledger, passando pelo intermediário (domicílio do mandante → do intermediário → do executor, duas pernas), com `caused_by = dir:<act>:contract`. Nenhum `issueFromWorld`.
8. Tetos: `LW_DIR_ATTACK_MAX_PER_4W` (1 por 4 semanas virtuais no mundo), `LW_DIR_ATTACK_MIN_REAL_GAP_H` (72 h reais entre atentados) e os tetos do ADR 0013 §4.5, que continuam valendo por cima (`LW_AGR_MAX_VS_PLAYER_PER_DAY`, `LW_AGR_LETHAL_MAX_PER_WEEK`).

**A janela e a escolta:**

- O contrato vira o job `pol_strike` do executor, tentado até `LW_DIR_STRIKE_MAX_TRIES` (3) vezes, uma por dia virtual. Cada tentativa confere a **janela**: o governador online, com posição fresca (≤ 30 s, como o `STANDBY_POSITION_TTL_S`), a pé ou fora de veículo, e **sem comitiva viva** (nenhuma linha em `motorcades` com `requester_citizen_id` = governador e `state IN ESCORT_ACTIVE`). Com escolta, a tentativa fica `blocked_reason = 'escorted'`. Assim a verba de segurança (`securityBudget`, `escortCars`) protege de verdade: mais verba, mais vezes o governador anda escoltado, menos janelas.
- Com janela, o executor ganha duas pernas `DRIVE_TO` a pé (`params.on_foot = true`): a espera, até um ponto escondido a 150–450 m do governador (a mesma geometria do `standbySpot`), e a aproximação, que segue a posição viva do governador e para a 3 m dele, sem teleporte. Com a aproximação aberta e a até `LW_AGR_TRIGGER_RADIUS_M`, recebe o gatilho novo **`contract`** em `aggression_triggers` (`P = LW_DIR_CONTRACT_P`, padrão 40). O detalhe fica em "A aproximação", na implementação abaixo.
- **Daí em diante é o ADR 0013 sem mudança de regra:** `agr_eval`, `N = I − C`, escada D1 → D3 com um degrau por avaliação e tempo mínimo, `npc.confront`, freio de HP. A contenção `C` já conta testemunhas, polícia e `Pub`. A única mudança é a do ramo sem freio: numa cena aberta por `contract`, o sorteio do freio usa `LW_DIR_CONTRACT_LETHAL_P` (padrão 0,5) no lugar de `LW_AGR_LETHAL_P`, ainda dentro de `LW_AGR_LETHAL_MAX_PER_WEEK`. Com `LW_AGR_MAX_STEP = 3`, o atentado do MVP é uma surra que pode derrubar; arma branca e arma de fogo só com a AGR-06 e a AGR-08.
- **Seguranças a pé** (Task E, `GUARDS_CAPABILITY`): com eles por perto, a cena nem abre, porque a janela exige estar sem comitiva. A defesa física pelos seguranças (eles reagirem ao executor) fica para depois (§16).
- **O D1 é o último aviso:** a cena do ADR 0013 sempre começa pela ameaça verbal, e o jogador pode fugir, chamar a polícia ou reagir.

**Consequências:** as do ADR 0013 §5 e §6 (incidente pela conduta, percepções, hospital sem identificar o autor, mandato intacto). O diretor acrescenta:

- `incidents.details.ordered_by_act = <act_id>`, **que a polícia não lê para identificar o mandante**, como o hospital não identifica o autor (ADR 0013 §5.2). A identificação do mandante vem só de percepções: quem recusou o convite (memória `told_by`, canal `informant` do ADR 0009) ou o executor preso, na visita ou no interrogatório (etapa 4 do ADR 0009);
- crime novo `conspiracy` em `lw_justice_crime_ok` (lista inteira), para o caso contra o mandante e os membros;
- o rastro do dinheiro (`dir:<act>:contract` no ledger) fica auditável pelo painel admin e por uma investigação futura.

### 6.4 Avisos: boato, ameaça e inteligência

O jogador sempre tem como perceber uma escalada antes do pior:

| Sinal | Quem manda | Quando | Canal |
|---|---|---|---|
| Inteligência | chefe da segurança (`gov_staff.role = 'chefe_seguranca'`, `STAFF_IDS.chief`, `CHIEF_PHONE`) | sempre, na transição da conspiração para `armed`, e de novo a cada tentativa de `pol_strike` bloqueada por escolta (no máximo uma por dia virtual) | `gov_security`, `subject_key = 'conspiracy:<id>:<n>'` |
| Ameaça | o próprio ator | `POL_THREATEN` (N3) | `pol_threat` |
| Boato (`POL_TIP`) | um aliado (relação `good` ou `admired` com o governador) que sabe: recusou o convite da conspiração, ou é assessor (vice, secretário) com memória `told_by` do fato | no `pol_eval` dele, como ato de apoio | `gov_briefing` (um assunto `dir:<act>` em `briefingTopics`, pela assessoria do #109) |

- O texto do aviso de inteligência é do mundo e não identifica ninguém ("Governador, temos informação de que um grupo quer atentar contra o senhor nos próximos dias. Evite sair sem a escolta."). Ele não cita nome, porque a segurança não sabe quem é; o boato de um aliado pode citar, porque o aliado sabe.
- Os três passam pelo `ImmersionGuard` (modo `output`) e pela trava de intervalo real por canal (`lastProactiveAt`).

### 6.5 Como a DIR-02 fechou o que a tabela deixava aberto

A DIR-02 sobe o teto da escada (`DIR_FORMULA.maxLevel`) de 2 para 3 e liga as quatro ações abaixo, só por regras e templates (`dir_templates_v1`). Sem migração nova: `politics` em `relationship_entries.source`, o prefixo `dir:` e os tipos livres de `karma_entries.kind` já existiam.

- **Contra-projeto** (`domain/politics/counter.ts`, puro). O efeito é o oposto do mesmo `kind`, para o primeiro efeito do projeto que der um oposto válido, e anda **sempre no sentido contrário ao da medida** que o ator rejeita. O passo da medida é alvo − referência: a referência é o vigente, num projeto em votação, ou a linha de `fiscal_params` anterior à lei, numa lei já em vigor. Com o seed do lado oposto ao da medida, o contra-projeto vai ao meio do caminho entre o vigente e o seed. Senão, desfaz metade do passo da medida (o espelho, em votação; a volta para o valor de antes, na lei). Lei já superada (o vigente desse `kind` não é mais o alvo dela) não tem contra-projeto. Exemplo: o governador propõe renda de 10% para 20%, e o contra-projeto baixa para 5%; uma lei que baixou o consumo de 16% para 12% (rumo ao seed de 8%) recebe um contra-projeto que sobe para 14%, nunca um que siga baixando. A alíquota fora de `taxMinBps..taxMaxBps` não vira opção, e não há corte para caber na faixa (DIR-T24). As fatias fazem a mesma conta com o vetor (produto escalar no lugar do sinal), e o resto do arredondamento vai para a maior fatia. O gasto total fica em múltiplo de 100.
- **Lado do contra-projeto.** Só é oferecido com o governador no fato: contra o projeto dele é hostil (N2 da campanha), contra o da oposição que ele rejeita é apoio (N2 por `Y`). Há um contra-projeto por projeto, de quem chegar primeiro (`params.against_bill`). O `proposeBillAsDeputy` devolve `not_deputy` fora da lista fechada `GovRejection`, que é a do painel e não muda.
- **Fato vazado.** O fato é o pior primeiro (o `moral_weight` mais negativo e, no empate, o mais novo). O tipo sai da memória: `commitment_outcome` vira `broken_deal`, e os textos do `SocialActRules` viram `bribe`, `pressure_arrest` ou `threat`. O resto é `misconduct`. O texto diz o tipo, nunca o conteúdo da memória.
  - A memória pública não vai para quem vazou nem para quem já tem memória da mesma causa, para não haver contagem dupla no `M`.
  - "Já é público" quer dizer que já existe uma memória `public:` com a mesma causa, ou um `POL_LEAK` ou `POL_BETRAY` com o mesmo `params.fact_cause`.
- **Quem vê o vazamento.** A imprensa vê pelo fato `dir_leak:<ato>` em `pressFacts`. A assessoria vê pelo assunto `dir_leak` em `briefingTopics`, pelo vice, logo atrás do `dir_tip`. O segredo do `POL_BETRAY` aparece igual nos dois.
- **Ameaça.** Há uma ameaça por projeto (`obstruct:bill:<id>`) e uma por fato (`cpi:<causa>`), que são os assuntos do canal `pol_threat`. O SMS não diz quantos votos o ator tem (a regra de números do §7.4).
  - `warningSignals` (store) lista as ameaças com SMS registrado e os `POL_TIP` ao governador. A DIR-04 confere a entrega antes do N5.
- **Traição de segredo.** Exige um acordo do ator com o governador (um compromisso `open` ou `kept` com o governador de credor). Os efeitos são os do vazamento, com carma −4 (`broken`).
- **Traição de voto.** Só é oferecida quando o acordo segura o voto: o `vote` conta hoje no termo A e, pela mesma S, com ele o deputado vota o prometido e sem ele não. Uma quebra que não mudaria o voto não existe (seria um `broken` falso no carma). Passa pelo `resolveCommitment` (`broken`, `verified_by = dir:<ato>`). O carma −4 (`commitment_broken`) leva a causa `commitment:<id>`, como toda quebra. A contrapartida do acordo (o `appoint` que o governador devia ao traidor) cai junto: `cancelled` pelo mesmo ato, sem carma, e o `POL_COLLECT` deixa de cobrá-la.
- **Efeito recusado = nada gravado.** Se o `proposeBillAsDeputy` recusa, ou o acordo a romper já não está aberto (resolvido pela sessão ou pela saída do mandato entre a opção e o ato), o ato lança erro e a avaliação inteira volta (rollback). Nenhum ato fantasma conta no teto hostil, nem trava o projeto com um contra-projeto que não existe; o job refaz a avaliação com o mundo de agora.
- **Tratamento do governador.** "o governador" ou "a governadora" sai do cadastro (`citizens.sex` do titular), não do contato online: o vazamento e o segredo não exigem o governador online, e o texto fica nas memórias, na imprensa e na assessoria.
- **Contra-projeto na assessoria.** O `deputy_request` ("me ligou pedindo o seu apoio") é só para projeto de deputado que não veio do diretor. O projeto com `caused_by = dir:<ato>` de um `POL_PROPOSE_BILL` vira o assunto `dir_counter`: "apresentou o PL N como contraprojeto ao PL M". Ninguém ligou pedindo nada.
- **Para a DIR-03** (registrado na revisão do #130): o texto do fato com fonte de terceiros (`told_by`, `witnessed`) ainda põe o ator como vítima (hoje só gravam peso moral o próprio credor e o próprio alvo); o `knownFacts` roda até três vezes por avaliação sem índice por `caused_by`; a ameaça de obstrução não confere a direção do próprio ator nem um `vote yes` dele com o governador no mesmo projeto ("os meus"); e o SMS de template ainda não passa pelo `ImmersionGuard`, que entra quando o texto vier do LLM. Fechado na DIR-03 (§7.5).

### 6.6 Como a DIR-04 fechou a conspiração e os avisos

A DIR-04 sobe `DIR_FORMULA.maxLevel` de 3 para 4 e liga o `POL_CONSPIRE`, a resposta ao convite, o bloco de votos e o aviso de inteligência, só por regras e templates. A migração 0058 é a parte das conspirações da migração B (§13). O `contract` em `aggression_triggers` e o crime `conspiracy` ficam para a DIR-05.

- **Quem conspira.** O ator precisa estar com a campanha no N4. O sorteio do N4 é `min(300, Nh − 650)` por mil. O vice soma `trunc(100 × amb / 1000)` (`DIR_FORMULA.conspireAmb`, `amb` = maior `npc_interests.ambition` dele), e esse é o "peso extra" do §6.1.
  - Os convidados são outros titulares (nunca o governador) cuja **última avaliação** deu `Nh ≥ 450`, até `LW_DIR_CONSPIRACY_INVITES` (2). A ordem é o maior `Nh` primeiro e, no empate, `hash32('dir:conspire:<líder>:<id>')`.
  - Tetos (§8.3, §19): nenhuma conspiração ativa no mundo (`forming`, `armed` ou `contracted`; índice parcial na 0058), o que cobre a do próprio ator, e a última criada há mais de `LW_DIR_CONSPIRACY_GAP_D` (56) dias virtuais.
  - Efeitos (`caused_by = dir:<ato>`): a `conspiracies` nasce `forming` com id `stableUuid('dir:conspiracy:' || ato)`, o líder entra como membro e o carma é −8 (`conspire`). Os convidados e o governador são travados num passo só (`lockActCitizens`: `params.targets` e `target_ref`).
- **O convite é segredo.** A fonte `act` dos gatilhos passa a incluir o `POL_CONSPIRE`.
  - Só os convidados são candidatos desse gatilho (nenhum outro titular avalia o ato). O cooldown não os segura, porque responder não é ato, e o corte de `LW_DIR_MAX_CANDIDATES_PER_EVENT` também não: são no máximo `LW_DIR_CONSPIRACY_INVITES` (até 15), e um convidado cortado nunca responderia.
  - O ato não vira memória pública nem fato de imprensa.
- **A resposta é a avaliação inteira do convidado.** Ela não tem opções e grava `result = 'noop'`, com `inputs.invite` (o ato, a conspiração, `accept` ou `refuse` e o código do motivo).
  - "Pela mesma conta": o convite não é fato novo sobre o governador, então `D` e `G` são os do último fato que o convidado avaliou (gatilho que não é `act`). A relação, o tom e o temperamento são os de agora.
  - Aceita com `Nh ≥ 450` e `trust` do par convidado → líder `neutral` ou `trusting`. Os códigos de recusa são `low_hostility` e `distrust_leader`. Um convite de conspiração já encerrada, ou `forming` com o prazo vencido, caduca sem gravar nada.
  - As travas seguem o §10: o convidado e o líder no passo 2, os compromissos novos no 4 e a conspiração `FOR UPDATE` no 5.
  - Quando um aviso de inteligência pode sair na avaliação (um aceite, que pode armar, ou a conspiração `armed` com o último aviso `none` ou `failed`), o governador e o chefe da segurança entram no mesmo `lockCitizens` do passo 2 (`warningLockIds`), no caminho de ato (`lockActCitizens`, `extra`), no `noop` e no bloqueado. O `insert` em `npc_proactive_messages` pega `KEY SHARE` nas duas linhas pela FK, e sem isso fecharia ciclo com uma conversa do governador (a janela do R13). Sem essas travas, o `pendingWarning` não roda.
- **Aceite.** O membro entra com `joined_by_act` = o convite. Para deputados, nasce o **bloco**: um `vote no` do membro (devedor) com o líder (credor) em cada projeto do governador em `voting`, com chave `dir:<convite>:commitment:<membro>:<PL>` e a causa do convite.
  - Um projeto em que o membro já tem voto comprometido fica de fora.
  - Esses votos contam para a ameaça de obstrução do líder (`blockVotes`).
  - Com dois ou mais membros, a conspiração fica `armed` (`armed_at` = hora virtual).
- **Recusa.** O convidado ganha a memória `told_by:citizen:<líder>` (predicado `dir_conspiracy`, sujeito o líder, causa do convite) e o evento `refused`.
  - Em qualquer avaliação seguinte, se a relação dele com o governador é `good` ou `admired` e a conspiração ainda está ativa, o `POL_TIP` da conspiração (`params.variant = 'conspiracy'`) é oferecido, uma vez por convite.
  - O aviso vai pela assessoria (`dir:<ato>`, como o boato do lobby) e cita o líder, porque o aliado sabe quem é.
  - Quando **todos** os convidados (o `invitees` do evento `formed`) recusaram e nenhum entrou, a última recusa encerra a conspiração `forming`: `aborted`, `ended_reason = 'no_members'`, evento `aborted` com `all_refused` e a causa do convite. Sem isso, a única conspiração ativa do mundo seguraria o N4 de todos até o `Nh` do líder cair.
- **Prazo do `forming`.** Um convidado pode nunca responder (preso, sem camada de atividade, ou o gatilho do convite saiu da janela de coleta). A conspiração `forming` vive `LW_DIR_CONSPIRACY_FORMING_TTL_D` (7) dias virtuais desde `created_virtual`; depois disso, a primeira avaliação do diretor, de qualquer titular, a encerra (`expireForming`): `aborted`, `no_members`, detalhe `ttl_d`, causa o `politics.eval_due` da avaliação. O evento não tem cidadão, então não pede trava de cidadão. O prazo entra em `dirRulesParams`.
- **Aviso de inteligência.** Na transição para `armed`, o chefe da segurança (`gov_staff`, `chefe_seguranca`) manda o SMS `gov_security` com o assunto `conspiracy:<id>:<n>` e a chave `dir:<ato>:warning:<n>`. O texto do §6.4 não tem nome.
  - O envio respeita o intervalo real do canal (`LW_DIR_MSG_INTERVAL_S`, `lastProactiveAt`) e exige o governador online.
  - Se não sai na hora, sai na próxima avaliação de qualquer titular (`pendingWarning`). O mesmo vale quando o último aviso terminou na ponte sem `ok` (expirou ou foi recusado): o motor manda o seguinte (`n + 1`). Com o último pendente ou entregue, nada.
  - `conspiracies.warnings` e `warning_sent_at` guardam o último.
- **Pré-condição do N5 (DIR-T15).** `attackWarningReady` é a checagem que a DIR-05 chama antes de oferecer o `POL_ORDER_ATTACK`. Ela exige um sinal com resultado `ok` em `bridge_commands` e `completed_at` há pelo menos `LW_DIR_WARNING_LEAD_MIN` (60) minutos reais, **registrado depois da formação** (`npc_proactive_messages.virtual_time ≥ conspiracies.created_virtual`). Valem:
  - o aviso desta conspiração (`gov_security`);
  - uma ameaça do líder (`pol_threat`) feita depois da formação;
  - ou o `POL_TIP` da variante `conspiracy` com `source_act` = o ato que formou **esta** conspiração.

  Não valem (revisão da #131, R1): a ameaça antiga do líder (CPI ou obstrução de antes da conspiração), o boato de lobby da DIR-01 (`POL_TIP` com `lobbyist` = líder, que pede votos e não avisa de perigo) e o aviso de aliado de outra conspiração. O "jogador sempre percebe a escalada antes do pior" do §6.4 vale para **esta** escalada.

  Na DIR-04 a escada para no N4.
- **Aborto (DIR-T05).** Numa avaliação de **fato** (não de ato de outro NPC), o líder de conspiração `forming` ou `armed` com `Nh < 650 − histerese` (550) a aborta: `status = 'aborted'`, `ended_reason = 'motive_dropped'`, evento `aborted` com o `Nh` e o limiar, `caused_by` = o `politics.eval_due` da avaliação. O fim é sem volta (trigger da 0058). Os votos `no` já comprometidos seguem como compromissos, e o `verifyVote` confere na sessão.
- **Histórico.** `conspiracies` muda só por `domain/politics/conspiracy.ts`, sempre com a linha em `conspiracy_events` (`formed`, `joined`, `refused`, `armed`, `warning`, `aborted`; só acréscimo) na mesma transação. A identidade da conspiração é imutável. `dir_conspiracies_active` em `/metrics` conta as ativas.
- **Para depois:** o membro que perde o motivo não sai sozinho (`left_at` fica para a DIR-05). O projeto do governador que entra em votação depois do aceite não ganha voto do bloco automaticamente. A percepção `informant` de quem recusou (ADR 0009) é da DIR-05.
- **Anotado na revisão da #131 (baixa prioridade, sem mudança nesta fatia):**
  - R4: `conspiracyInvitees` usa a **última** avaliação de cada titular, sem janela de tempo, então quem foi hostil há meses ainda pode ser convidado. A correção sugerida é limitar a avaliações recentes (por exemplo `LW_DIR_COLLECT_WINDOW_H` ou um prazo em dias).
  - R5: com o vice como líder (é ele quem tem o bônus do N4), o `POL_TIP` da conspiração sai pela assessoria do vice (`briefing.ts`, assunto `dir_tip`), e o próprio líder entrega o boato sobre si. Fica para a DIR-05 mandar por outro cargo quando o líder for o vice.
  - R6: a avaliação do convite roda `stepCampaign` e `persistCampaign` com a base do último fato, então a escada do convidado pode subir ou guardar sorteio sem fato novo. Hoje é aceito, porque a conta é a mesma do último fato; a DIR-05 decide se a resposta ao convite deixa de dar passo.

### 6.7 Como a DIR-05 fechou o atentado

A DIR-05 liga o `POL_ORDER_ATTACK`, o pagamento do contrato, as tentativas do executor e a cena encomendada, só por regras e templates. A migração 0062 é a parte da DIR-05 na migração B (§13). Tudo fica atrás de `LW_DIR_ATTACK_ENABLED` (padrão `false`), além de `LW_DIR_ENABLED` e `LW_AGR_ENABLED`.

- **A escada.** `DIR_FORMULA.maxLevel` continua 4. O job passa o teto 5 ao `stepCampaign` só com `LW_DIR_ATTACK_ENABLED`, e a chance do N5 é `min(LW_DIR_ATTACK_P × 1000, (Nh − 850) × 2)` por mil. Sem a flag, nada muda nas campanhas.
- **A opção.** O `POL_ORDER_ATTACK` (`orderAttackOption`) é oferecido com a campanha no N5 e o `attackRoom` inteiro passando, na ordem do §6.3. A avaliação do ator grava o diagnóstico em `inputs.attack`: `{offered: false, reason}` ou `{offered: true, conspiracy_id, signal}`. Os motivos são `unsupported`, `not_player`, `protected`, `custody`, `no_conspiracy`, `too_soon`, `members`, `no_warning`, `weak`, `attack_cap`, `attack_gap`, `no_executor` e `no_funds`.
  - `unsupported` (sem a agressão ou sem `confront`) grava o alerta `dir.attack_unsupported` uma vez (deduplicado enquanto não reconhecido).
  - `protected` reusa a checagem do alvo da agressão (`targetProtectedState`: queda, recuperação, carência do login), pelo relógio real injetado. `custody` olha a custódia do governador (`booking`, `remand`, `serving`, `escaped`).
  - `too_soon` usa as duas idades: `armed_at` (dias virtuais) e `detail.armed_real` do evento `armed` (horas reais). O evento `armed` passou a gravar `armed_real`.
  - `no_warning` é o `attackWarningReady` da DIR-04: só os sinais **desta** conspiração (R1 da #131).
  - `attack_cap` e `attack_gap` contam os eventos `contracted` (28 dias virtuais e o `detail.real` do último). Um contrato que depois abortou ainda conta.
- **O conjunto fixo (v1, §19 item 4).** São cinco NPCs: três executores e dois intermediários (`domain/politics/contractors.ts`), com ids `stableUuid('dir:contractor:<chave>:<sal>')`. Cada um tem domicílio próprio e `demotion_locked_reason = 'dir_contractor'`.
  - Nascem no boot (`ensureContractors`, idempotente), **só com `LW_DIR_ATTACK_ENABLED`**, e nunca por migração (regra 7).
  - O `traits` dos cidadãos é estrito, então eles não levam temperamento nem papel no `traits`. O papel vem da lista de ids, e o temperamento é o derivado do id (`deriveTemperament`, v1). O sal foi escolhido para cada executor ter `temper ≥ 80` e `warmth ≤ 25`.
  - `pickContractor` escolhe por `hash32('dir:<papel>:<conspiração>:<id>')` entre os vivos, sem mandato ativo e fora de custódia. O intermediário nunca é o executor.
- **O ato.** O `POL_ORDER_ATTACK` trava o executor e o intermediário com os outros cidadãos do ato (`lockActCitizens`, num passo só) e chama `contractConspiracy`. A conspiração vai para `contracted`, com `executor_citizen_id`, e ganha o evento `contracted` (`act_id`, `intermediary`, `cents`, `real`). O carma é −25 (`attack`).
  - O texto do ato é o template "mandou, por um intermediário, alguém atacar o governador", sem o nome do executor nem o valor.
  - O ato não toca ninguém na hora: só enfileira o `dir_contract_pay` (chave `dir_contract_pay:<ato>`, cidadão = o mandante).
- **O pagamento (`dir_contract_pay`).** Roda sob a advisory `dir:world`. A ordem das travas segue o §10: os cidadãos, depois a conspiração por id, depois os domicílios (`FOR UPDATE`) e por fim as contas, por id.
  - Sai pelo ledger em duas pernas com o mesmo `caused_by` `dir:<ato>:contract` (o contrato passa pelo intermediário, item 6): do domicílio do mandante ao do intermediário (chave `dir:<ato>:contract`) e dele ao do executor (chave `dir:<ato>:contract:executor`). Nenhum `issueFromWorld`.
  - Sem saldo na hora do pagamento: `aborted`, `no_funds`. Intermediário ou executor sem domicílio próprio: `aborted`, `no_executor`.
  - Com a chave do atentado desligada (abaixo), `aborted`, `disabled`, sem pagar.
  - Reentregue, o job não lança de novo (`already_paid`). Pago, grava o evento `paid` (com os ids das duas transações) e enfileira o `pol_strike` `pol_strike:<ato>:1` (cidadão = o executor).
- **As tentativas (`pol_strike`).** Uma por dia virtual, até `LW_DIR_STRIKE_MAX_TRIES` (3). Um job que acorda antes da hora virtual dele volta para a fila (`defer`, 60 s). Cada tentativa confere a janela, nesta ordem:
  - `escorted`: comitiva viva do governador;
  - `no_window`: sem posição fresca (≤ 30 s reais) ou dentro de veículo;
  - `en_route`: o executor ainda tem uma aproximação aberta deste ato.

  Bloqueada, a tentativa grava o evento `strike` com o motivo. Com escolta, o chefe da segurança avisa de novo (`sendIntelWarning`, `n + 1`), **no máximo uma vez por dia virtual** (o último evento `warning` da conspiração). Na última tentativa bloqueada, a conspiração aborta (`escorted` ou `no_window`).
- **A aproximação (revisão do #136, B4).** Com janela, o executor ganha duas pernas `DRIVE_TO` a pé (`on_foot`; na ponte, o `npc.drive_to` a pé da extensão `confront`, o ped sem carro andando), com prazo de 2 h virtuais:
  - **espera:** até um ponto escondido a 150–450 m do governador, estável por ato e tentativa (`strikeSpot`, por hash). A ponte o materializa fora da vista e ele anda até lá; a perna conclui ao chegar (`complete_on_arrival`), sem aviso nem desembarque;
  - **aproximação:** começa quando a espera conclui (`after_task completed`), com a mesma entidade (nada nasce de novo, nada salta) e `follow_requester`: o destino sai da posição fresca mais recente do governador e a ponte o segue pelo `target_citizenid`, até 3 m (`WALK_ARRIVE_RADIUS_M`).

  A tentativa grava `strike` com `dispatched` e os ids das duas pernas, e enfileira a seguinte para o dia seguinte. Se ele não chegar ao raio da cena, a próxima tenta de novo.
  - O solicitante das pernas é o **governador**, como na `CONFRONT` da agressão (o alvo): a ponte usa o escopo dele (`relevant_citizenid`) para materializar o executor e o segue na aproximação. O intermediário fica em `params.dir_strike`, só como rastro.
  - Por isso `activeMovementTasks` não conta uma tarefa com `dir_strike` como "tarefa com o jogador": a cena pode encerrá-la.
  - Nenhum aviso das pernas (o efeito `notice` da tarefa: chegada, atraso, falha) vai ao governador por SMS (R1).
- **O fim do contrato (B1).** A tentativa `LW_DIR_STRIKE_MAX_TRIES + 1` é o fechamento, no dia virtual seguinte à última despachada: com a conspiração ainda `contracted`, cancela as pernas abertas e aborta com `expired`. Assim a conspiração sai de `conspiracies_one_active`.
- **A chave de desligar (B3).** O pagamento, cada tentativa e o gatilho conferem `LW_DIR_ENABLED`, `LW_DIR_ATTACK_ENABLED`, `LW_AGR_ENABLED` e a capacidade `confront`. Com qualquer um desligado no meio do contrato, o gancho do executor cancela as pernas abertas no próximo sinal dele (`contract_ended`), e o `pol_strike` seguinte aborta com `disabled` (detalhe com as quatro chaves), sem esperar a hora virtual dele. Os jobs `pol_strike` e `dir_contract_pay` rodam mesmo com `LW_DIR_ENABLED` desligado, só para isso: sem o diretor, o runtime monta no worker só esses dois, com a configuração desligada (`directorMount` = `contract_only`; revisão delta, R1).
- **`tries` no detalhe do `aborted`** (revisão delta, R6): é sempre o número de tentativas feitas (despachadas ou bloqueadas). O aborto no pagamento (`disabled`, `no_funds`, `no_executor`) grava 0; o fechamento (`expired`) e a chave desligada no meio (`disabled`) gravam `n − 1`, porque a tentativa n não chegou a acontecer; o aborto pela última tentativa bloqueada (`escorted`, `no_window`) grava `n`.
- **O gatilho `contract`.** No `npc.entity.state` do executor (materializado, ou qualquer estado fora `left_relevance` e `ped_dead`), `contractStrikeOf` acha a tentativa despachada mais recente da conspiração `contracted` **com uma perna dela ainda aberta** (B1: fora da aproximação, o executor é só um morador). Com a comitiva do governador viva (B2), a tentativa fica bloqueada (`strike` com `blocked_reason = 'escorted'` e `late`, uma vez), as pernas dela são canceladas e nada dispara. Senão, o gatilho é registrado com o raio de sempre (`LW_AGR_TRIGGER_RADIUS_M`), `P = LW_DIR_CONTRACT_P`, evento `dir:<ato>:strike:<n>` (um por tentativa) e causa `dir:<ato>`. O `agr_eval` confere de novo antes de abrir a cena encomendada: comitiva viva dá `protected_state` (`escorted`), e a chave desligada dá `contract_disabled`. Se esse `agr_eval` não abre a cena (bloqueio, `none`, longe), o executor desiste da tentativa: `strike` com `abandoned` e o motivo (uma vez) e as pernas abertas canceladas, sem ficar parado a 3 m do governador até o prazo de 2 h (revisão delta, R3).
- **A cena.** É o ADR 0013 sem mudança de escada: começa pelo D1 (a ameaça verbal é o último aviso), um degrau por avaliação, com o tempo mínimo de cada degrau. Numa cena encomendada (aberta por `contract`, causa `dir:`) mudam só duas coisas:
  - a provocação tem piso `LW_DIR_CONTRACT_P`;
  - o sorteio do freio usa `LW_DIR_CONTRACT_LETHAL_P` (`unrestrainedP`), ainda dentro de `LW_AGR_LETHAL_MAX_PER_WEEK`.

  Ao abrir a cena, `markContractScene` passa a conspiração para `executed`, com `scene_id` e `ended_reason = 'scene'`, e grava o evento `executed`. No fechamento, `incidents.details.ordered_by_act` recebe o ato. Só o fechamento da cena (`consequences.ts`) escreve esse campo, e nenhum código o lê (teste estático).
- **Justiça.** O crime `conspiracy` entra em `CRIMES`, em `lw_justice_crime_ok` (0062), no peso e na faixa de pena. Abrir o caso contra o mandante pela percepção (quem recusou, o executor preso) fica para a fatia da investigação.
- **A 0062.** Recria, com as listas inteiras:
  - o CHECK de `activity_jobs.kind` (com `agr_restitution`);
  - `aggression_triggers.kind` e `aggression_evaluations.trigger` (com `contract`);
  - `lw_justice_crime_ok`;
  - `conspiracy_events.kind`;
  - o índice de uma vez por conspiração.
- **Para depois:**
  - os seguranças a pé ainda não defendem (§16);
  - o recrutamento de cidadão comum (`LW_DIR_RECRUIT_CITIZENS`) continua só na configuração;
  - o membro que perde o motivo ainda não sai (`left_at`).

## 7. Papel da IA

### 7.1 Quem decide o quê

| Quem | Faz | Nunca faz |
|---|---|---|
| Regra (`domain/politics/`, novo, sem SDK) | escolhe os candidatos, calcula `H`, `Y`, `Nh`, sorteia, monta as opções válidas com os parâmetros já resolvidos (alvo, projeto, efeitos, fato), valida e executa | ler carma; chamar LLM |
| LLM (`domain/agent/plan/llm/`, novo) | recebe as opções (id, tipo, resumo do mundo) e as faixas do NPC; devolve **um** `option_id` dessa lista e o texto do ato (até 280 caracteres) | criar opção, mudar parâmetro, escolher alvo, nível ou valor; tocar no banco, na ponte ou na rede fora do SDK |
| Job `pol_eval` | junta os dois, fora de transação para o LLM | — |

O LLM pode escolher uma opção **menor** que a mais forte oferecida (desescalar) ou `NOOP`. Nunca escala: uma opção que a regra não ofereceu é recusada.

### 7.2 Opções, `PLAN_INTENT_KINDS` e `validatePlan`

- `PLAN_INTENT_KINDS` (`src/activity/plan.ts`, linha 39) ganha as dez intenções do §6.1: `POL_POSITION`, `POL_LOBBY`, `POL_PROPOSE_BILL`, `POL_COLLECT`, `POL_LEAK`, `POL_THREATEN`, `POL_BETRAY`, `POL_CONSPIRE`, `POL_ORDER_ATTACK`, `POL_TIP`. No `PlanIntent` (zod `strict`), cada uma tem só `{ kind, option_id: uuid, text: string ≤ 280 }`: os parâmetros vivem na opção gravada em `political_evaluations.options`, nunca na saída da IA.
- `validatePlan(proposals)` ganha um segundo argumento opcional, `offered?: readonly OfferedOption[]`:
  - **sem `offered`** (o `layer_b_plan` de sempre): toda intenção `POL_*` é recusada com o código novo `R19_OPTION_NOT_OFFERED`. O plano periódico nunca faz política;
  - **com `offered`:** a intenção precisa ter `option_id` de uma opção oferecida **e** o mesmo `kind`; senão `decline` com `R19_OPTION_NOT_OFFERED`. Mais de uma intenção `POL_*` na mesma proposta também recusa (um ato por avaliação);
  - `R19` porque `R16_NO_REQUESTER` é do ADR 0007 e `R18_NORM_FORBIDS` é do ADR 0014.
- A opção oferecida tem id estável: `stableUuid('dir:opt:' || evaluation_id || ':' || kind || ':' || alvo)`. A mesma avaliação reprocessada oferece os mesmos ids.

### 7.3 ARC-01 e isolamento

- **ARC-01** (`engine/test/arch/no-llm-side-effects.test.ts`) é estendido assim:
  - `isLlmFile` passa a aceitar também `${AGENT}plan/llm/` (o escolhedor do diretor fala com o SDK) e `${AGENT}plan/factory.ts`;
  - `FACTORY` vira um conjunto, `FACTORIES = { parser/factory.ts, plan/factory.ts }`. O teste "as raízes de composição só alcançam o SDK pela factory" passa a cortar a travessia em qualquer uma delas, e o de importadores confere que só `runtime.ts` importa cada uma;
  - `domain/agent/plan/**` fica sujeito à mesma lista de permitidos (zod, `node:crypto`/`node:path`/`node:url`, arquivos de `domain/agent`). Ele recebe as opções e as faixas já montadas e devolve `{ option_id, text, usage }`. Banco, ledger, ponte e HTTP continuam fora de alcance;
  - o teste "o teste não é vazio" ganha `${AGENT}plan/llm/LlmDirectorChooser.ts` (nome proposto) na lista esperada.
- **Isolamento do diretor** (novo, `engine/test/arch/politics-isolation.test.ts`, no molde do `aggression-isolation.test.ts`): `domain/politics/` não alcança o SDK, nenhum módulo que alcance o SDK o importa, e ele não importa o leitor de `karma_entries` (a mesma lista do `karma-readers.test.ts`, que ganha `domain/politics/` só como escritor de carma, nunca leitor).

### 7.4 Texto e fallback

- **Texto do LLM:** passa pelo `ImmersionGuard` (modo `output`) e por uma checagem própria, `DirectorTextGuard` (nova, pura): até 280 caracteres; nenhum número além do número do projeto da opção; nenhum nome de pessoa fora dos nomes da opção; nenhuma promessa de ato fora do da opção (léxico curto: "vou te matar", "vou votar" num `POL_LEAK`). Reprovado ⇒ template do ato, sem nova chamada. A métrica `immersion_guard_rejections_total{surface="director"}` conta.
- **Sem LLM** (desligado, sem orçamento, erro, tempo esgotado ou texto reprovado): a regra escolhe a opção de maior escore (`Nh` ou `Y` do nível da opção, com desempate por `hash32` do id da opção) e o template `dir_templates_v1` escreve o texto. O tipo de resultado é o mesmo; só o texto é mais seco.
- O escolhedor por regras é determinístico: o mesmo banco e a mesma semente dão o mesmo ato (DIR-T10).

### 7.5 Como a DIR-03 fechou o escolhedor com LLM

A DIR-03 liga o escolhedor com LLM atrás de `LW_DIR_USE_LLM` (desligado por padrão). A regra continua decidindo quem age, o nível e as opções. O LLM só escolhe entre elas e escreve o texto. Sem migração de tabela: a 0061 é só um índice (R6 abaixo).

- **Onde mora.** `domain/agent/plan/chooser.ts` traz a interface `DirectorChooser`, a entrada (`DirectorChoiceInput`: persona, faixas, a frase do fato e as opções com o mesmo id que a regra grava) e a saída. `domain/agent/plan/llm/` traz o prompt e o `LlmDirectorChooser`, que fala com o SDK. `plan/factory.ts` monta o escolhedor só com a flag ligada, o LLM do motor válido (`LW_LLM_ENABLED`, a chave no ambiente, o mesmo modelo do parser) e o orçamento persistente. Faltando um deles, a factory loga o motivo, devolve nada e a regra escolhe. `domain/politics/llm.ts` (sem SDK) monta a entrada e confere o texto.
- **A saída do LLM.** O `DirectorWire` tem só `intents[]` com `{kind, option_id, text}`. Alvo, nível, valor e voto não existem no esquema, e campos a mais são descartados (DIR-T23). Antes do `validatePlan`, cada intenção que não for `NOOP` nem `POL_*` com um `option_id` oferecido vira `R19_OPTION_NOT_OFFERED`. Depois, o `validatePlan(proposals, offered)` do §7.2 confere o `kind` e a regra de um ato por avaliação. Recusada, a regra escolhe pelo fallback (DIR-T07 a–c).
- **Duas passadas no `pol_eval`.** O LLM não pode ser chamado com transação aberta nem com a advisory do diretor presa.
  - A primeira passada (`probe`) faz a avaliação inteira até a escolha. Quando há duas ou mais opções e não é resposta a convite, ela para, guarda a entrada e desfaz a transação.
  - A chamada roda fora de transação, com `AbortController` e corrida contra `LW_DIR_LLM_TIMEOUT_MS`. O job manda heartbeat a cada 5 s, e a chamada nunca lança: erro vira motivo de fallback.
  - A segunda passada refaz a avaliação com o mundo de agora e aplica a escolha. Os ids das opções são estáveis (§7.2), então a mesma avaliação oferece os mesmos ids. Se o `eventId` mudou entre as passadas, a escolha é descartada (`llm_rejected`, motivo `stale`) e a regra escolhe.
  - Com uma opção só, ou sem opção, não há chamada.
- **Texto.** O texto do LLM passa pelo `ImmersionGuard` (modo `output`) e pelo `DirectorTextGuard`. Os números permitidos são o número do projeto e os do resumo da opção. Os nomes permitidos são o do ator, os do resumo, os de `target_names` e o título do projeto. Reprovado, o ato é o escolhido pelo LLM com o texto do template, e a rejeição conta em `immersion_guard_rejections_total{surface="director"}` (DIR-T07 d–e).
- **Rastro.** `political_evaluations` é só acréscimo, então a escolha é decidida antes do `INSERT`. `inputs.chooser` guarda `{by, outcome, reason?, proposed?, text?, text_rejected?}`.
  - `by` é `rules` ou `llm`. `outcome` é `llm`, `llm_rejected`, `llm_timeout`, `budget`, `llm_error` ou nulo (LLM não pedido).
  - O mapeamento do fallback: tempo esgotado vira `llm_timeout`; orçamento vira `budget`; recusa do modelo, JSON fora do esquema e corte por tamanho viram `llm_rejected`; erro de API e circuito aberto viram `llm_error`.
  - `agent_decisions` grava `parser = 'llm'` quando o LLM escolheu e `fallback_reason` com o motivo quando a regra escolheu. `political_acts.chosen_by` é o mesmo `parser`.
- **Métrica.** `dir_chooser_total{by}` conta cada avaliação uma vez, com um rótulo só (R7 da #134): a queda do LLM (`llm_rejected`, `llm_timeout`, `budget`, `llm_error`) vale sobre o ato que a regra fez no lugar; o LLM que escolheu conta como `llm`, com ato ou com `NOOP`; sem LLM, o ato conta como `rules`. O texto do LLM reprovado conta como `llm_rejected`. O rótulo `llm_error` é novo em relação ao §11, e separa a falha da API da resposta rejeitada.
- **Orçamento.** A reserva é do propósito `plan` com escopo `director`. O teto `director:global` é `min(LW_AI_DIRECTOR_MONTHLY_BUDGET_USD, LW_AI_PLAN_MONTHLY_BUDGET_USD)`, dentro do global. Sem orçamento, não há chamada (`budget`), e uma chamada com erro devolve a reserva (DIR-T09).
- **Determinismo (DIR-T09, DIR-T10).** Com o LLM desligado, sem orçamento ou com erro, o ato é igual ao do mundo só com regras. Com uma escada já no N2, o LLM pode escolher a opção de nível menor (desescalar) sem mudar a campanha.
- **Revisão do #130 (o que ficou para cá):**
  - R4: o fato com fonte de terceiros (`told_by`, `witnessed`) não põe mais o ator como vítima. `factVictimOf` decide: `conversation` e `commitment_outcome` são do próprio ator, o resto é de terceiro e o texto diz o que houve sem dizer contra quem. A opção grava `params.victim`; opção antiga sem o campo vale `actor`.
  - R6: o `knownFacts` roda uma vez por avaliação (cache por entrada; o segredo filtra `conversation` da mesma lista), e a 0061 cria `memories_caused_by_idx` para o "já é público".
  - R7: a ameaça de obstrução só é oferecida com o ator contra o projeto (direção < 0) e sem `vote yes` aberto com o governador no mesmo projeto, porque o SMS fala de "os meus" votos.
  - R11: o texto do LLM passa pelo `ImmersionGuard` em todo ato, as ameaças incluídas. Os templates (os SMS de ameaça incluídos) são conferidos no guard por teste.
- **Revisão da #134:**
  - R1: o texto do LLM vai só na fala (`political_acts.text` da posição, do lobby, da dica, do convite) e no SMS. As memórias (a fala pública do `POL_POSITION`, o vazamento, o segredo) saem sempre do template (`applyAct(c, text, template)`). No `POL_LEAK` e no segredo do `POL_BETRAY`, o próprio texto do ato é o fato público que a imprensa e a assessoria leem: ali o texto é sempre o template, e o do LLM é descartado sem contar como rejeição. Mantém o R4 da #130.
  - R2: o `DirectorTextGuard` (agora `director_text_guard_v2`) pega número por extenso ("treze", "dois mil e quinhentos"; "um" e "uma" só contam dentro de um número) e nome de pessoa conhecido em qualquer caixa (os prenomes e sobrenomes da população e os titulares de cargo). Sobrenome que é palavra comum ("dias", "reis", "vale") só conta com maiúscula.
  - R3: o título do projeto sai da frase do fato e vai num bloco `<projeto>` próprio, sanitizado (sem controle, quebra de linha, delimitador, crase ou chaves; no máximo 120 caracteres). O prompt diz que o bloco é dado e que o projeto se cita pelo número. O título não entra mais na lista de nomes que o texto pode citar.
  - R4: `LW_AI_DIRECTOR_MONTHLY_BUDGET_USD` passa a ter padrão 1 (§8.1).
  - R5 e R6: o heartbeat que devolve false durante a chamada (ou antes dela) não conta `api_error` nem roda a segunda passada: o job sai como `lease_lost` e o worker que tem o lease refaz. Testes da segunda passada: opção sumida (R19), stale e heartbeat false.
  - R8: o parser de imports dos testes de arquitetura não atravessa `;` nem aspas, e pega o `import '…'` de efeito colateral seguido de outro import.
- **Forma.** O corpo do `runPolEval` virou `evalOnce(..., mode)` para as duas passadas. A indentação mudou e o diff do `politicsJob.ts` fica grande, mas a lógica da avaliação é a mesma da DIR-04 fora do ponto de escolha.

## 8. Orçamento, latência e limites

### 8.1 Orçamento

- **Teto global: US$ 20/mês** (decisão do usuário, §19 item 1): 15 para conversa, 2 para planejamento (camada B) e 3 para voz. O padrão de `LW_AI_MONTHLY_BUDGET_USD` em `domain/ai/config.ts` passa de 10 para 20 na DIR-01. O diretor vive **dentro dos 2 do planejamento** (`LW_AI_PLAN_MONTHLY_BUDGET_USD`), com escopo próprio `director:global` (`LW_AI_DIRECTOR_MONTHLY_BUDGET_USD`, padrão 1, nunca acima do teto do planejamento), sem mudar o global e sem comer a conversa (o mesmo raciocínio do plano no ADR 0007 §4.5). O padrão é 1 (R4 da revisão da #134): metade dos 2 do planejamento, para o diretor nunca deixar a camada B sem orçamento dentro do mesmo escopo `plan:global`. Se a calibração (DIR-06) mostrar que não cabe, o ADR registra o número medido e a decisão de aumentar fica com o usuário.
- **Escopos**, na ordem fixa da reserva: `global:<YYYY-MM>` → `plan:global:<YYYY-MM>` → `director:global:<YYYY-MM>` (novo) → `npc:<id>:<YYYY-MM-DD>`. O `purpose` continua `plan` (o diretor é um plano sem solicitante), e o índice `ai_usage_one_open_plan_per_event` já impede reserva dobrada por evento. O CHECK de `ai_budget_counters.scope` ganha o padrão `director:global` (migração, §13).
- **Limite suave:** o ADR 0004 prevê `LW_AI_SOFT_LIMIT_PCT` (80% do global), mas ele ainda não existe no código (`domain/ai/` não o lê). Quando existir, o diretor vai para regras acima dele, como o plano. Até lá, valem só os tetos duros dos escopos.
- **Só chama o LLM quando há escolha:** avaliação com uma única opção além de `NOOP` usa a regra e o template. Com os tetos do §8.3, isso limita as chamadas a no máximo `LW_DIR_MAX_ACTS_PER_DAY` por dia virtual.
- **Conta de referência:** entrada estimada de 2.500 tokens (persona, faixas, fato, até 6 opções) e saída máxima de 300. Com `LW_TIME_SCALE = 1`, 6 atos por dia dão até 180 chamadas por mês, cerca de 0,5 milhão de tokens. O custo em dólar sai dos preços do env (`LW_LLM_PRICE_IN_PER_MTOK_USD`, `LW_LLM_PRICE_OUT_PER_MTOK_USD`), e o subteto corta antes de passar. Com escala de tempo alta, o teto por hora real do §8.3 segura o número.

### 8.2 Latência

- Nada do diretor roda no tick nem segura o relógio (ADR 0007, decisão 2). O handler `dir.enqueue` tem os timeouts locais de 200 ms de trava e 2 s de comando.
- O LLM roda fora de transação, com `LW_DIR_LLM_TIMEOUT_MS` (8.000) e heartbeat do lease. Tempo esgotado ⇒ regras, na mesma tentativa.
- Meta: p95 do `pol_eval` abaixo de 10 s com LLM e de 300 ms sem. Política não precisa de tempo real: um ato que sai minutos depois do fato continua coerente, porque o job lê o mundo na hora em que roda e a T2 confere as pré-condições de novo.

### 8.3 Limites de ritmo

| Limite | Padrão | Regra |
|---|---|---|
| `LW_DIR_ENABLED` | `false` | desligado, o `dir.enqueue` não grava nada |
| `LW_DIR_MAX_ACTS_PER_DAY` | 6 | atos (fora `NOOP`) por dia virtual no mundo |
| `LW_DIR_MAX_HOSTILE_PER_DAY` | 3 | atos hostis ao governador por dia virtual |
| `LW_DIR_MAX_ACTS_PER_REAL_H` | 4 | atos por hora real, para escala de tempo alta |
| `LW_DIR_NPC_COOLDOWN_H` | 12 | horas virtuais entre dois atos do mesmo NPC |
| `LW_DIR_MSG_INTERVAL_S` | 900 | segundos reais entre dois SMS do diretor ao governador, somados todos os canais `pol_*` |
| `LW_DIR_MAX_CANDIDATES_PER_EVENT` | 5 | candidatos por gatilho (§4.3) |
| Conspirações ativas | 1 no mundo | uma segunda espera |
| Atentado | 1 por 4 semanas virtuais e 72 h reais | §6.3 |

- **Contagem sob trava:** a T2 pega a advisory `dir:world` antes dos cidadãos e conta os atos na janela dentro dela, como a `agr:world` do ADR 0013 §4.5. Duas avaliações em paralelo nunca passam juntas do teto; a segunda grava `blocked_reason = 'limit'`.

## 9. Pontos de integração

| Ponto | Arquivo | Mudança |
|---|---|---|
| Intenções do plano | `src/activity/plan.ts` (`PLAN_INTENT_KINDS`, `PlanIntent`) | as dez intenções `POL_*` (§7.2) |
| Validação | `src/activity/plan.ts` (`validatePlan`) | argumento `offered` e o código `R19_OPTION_NOT_OFFERED` (§7.2) |
| Job | `src/activity/politicsJob.ts` (novo), registrado no worker de `src/activity/worker.ts` | `pol_select`, `pol_eval`, `pol_strike`, `dir_contract_pay` (§3.2, §6.3) |
| Regra | `src/domain/politics/` (novo): `select.ts`, `rules.ts`, `options.ts`, `apply.ts`, `templates.ts` | §4 a §6 |
| Escolhedor LLM | `src/domain/agent/plan/llm/` e `src/domain/agent/plan/factory.ts` (novos) | §7 |
| Voto | `domain/government/vote.ts` | nenhuma mudança na `S`; o diretor só **lê** `partyTerm`, `RELATION_TERM`, `governorPositionAt` e o `I` da etapa 3, e o lobby entre NPCs chama a mesma conta de aceite do `lobby.ts` |
| Projetos | `domain/government/bills.ts` | `proposeBillAsDeputy` (nova); `openBill` sem mudança |
| Compromissos | `domain/relations/commitments.ts` | `createCommitment` com credor NPC (já aceito pelo CHECK `^citizen:`); `resolveCommitment` com `verified_by = dir:<act>` para a traição; nenhuma regra de verificação muda |
| Relações | `relationship_entries.source` | valor novo `politics` (migração) para os efeitos de par dos atos |
| Assessoria (#109) | `domain/government/briefing.ts` (`briefingTopics`) e `proactive.ts` | assunto `dir:<act_id>` do `POL_TIP`; canais novos `pol_lobby`, `pol_collect`, `pol_threat`, `gov_security` em `npc_proactive_messages` (o CHECK do canal já aceita) |
| Imprensa (#111) | `domain/government/press.ts` (`pressFacts`) | fatos novos `dir_position` e `dir_leak`, lidos de `political_acts` nas últimas `PRESS_WINDOW_H` horas; a repórter pede declaração ao governador como já faz |
| Escolta | `domain/government/escort.ts` (`ESCORT_ACTIVE`), `motorcades` | só leitura, para a janela do atentado (§6.3) |
| Agressão | `domain/aggression/triggers.ts`, `aggression_triggers.kind` | gatilho `contract` e o `LW_DIR_CONTRACT_LETHAL_P` no ramo sem freio (§6.3) |
| Justiça | `lw_justice_crime_ok` | crime `conspiracy` (§6.3) |
| Contrato da ponte | nenhum novo | o diretor usa `phone.send_message` (v0.2) e, no atentado, o `npc.confront` da v0.7 do ADR 0013 |

## 10. Rastro, causalidade e travas

- **Cadeia completa e investigável:** `political_triggers.source_key` (o fato) → `political_evaluations` (entradas, opções, sorteios, versão da regra) → `agent_decisions` (o que a IA ou a regra escolheu) → `political_acts` → efeitos com `caused_by = dir:<act_id>` (`bills`, `bill_events`, `commitments`, `commitment_events`, `relationship_entries`, `karma_entries`, `memories`, `npc_proactive_messages`, `conspiracies`, `aggression_triggers`, lançamentos do ledger com `dir:<act>:contract`). O painel admin mostra a cadeia, mascarada como os pares do ADR 0010 §9.
- **Idempotência:** `political_triggers.source_key UNIQUE`; `political_evaluations.idempotency_key = 'dir:<citizen>:<source_key>' UNIQUE`; `political_acts` com chave `'dir:<evaluation_id>:act'`; efeitos com chaves derivadas (`'dir:<act>:commitment:<alvo>'`, `'dir:<act>:karma'`, `'dir:<act>:mem:<citizen>'`). Reprocessar ou fazer replay não duplica nada.
- **Só acréscimo:** `political_triggers`, `political_evaluations` e `political_acts` têm trigger de só acréscimo (`lw_gov_append_only`, da 0033). `political_campaigns` e `conspiracies` mudam só por função de serviço, com o evento da mudança na mesma transação, e `rolls` só ganha chaves.
- **Ordem de travas na T2** (a ordem global do ADR 0010 §8.3, sem exceção):
  1. advisory `dir:world` (externa, como a `agr:world`);
  2. cidadãos (ator e NPCs alvo), `FOR UPDATE` por `id`, numa chamada só, logo depois da escolha e antes de gravar a campanha, a avaliação e o ato (`lockActCitizens`; as FKs de `political_campaigns` e `political_evaluations` pegam `FOR KEY SHARE` na linha do ator, que não pode vir antes do `FOR UPDATE`): o ator, o alvo do ato (o governador, nos atos contra ele), os deputados do lobby e, no vazamento e no segredo, os titulares do partido do governador. Até a escolha, a avaliação só lê linhas de cidadão (o diretor inteiro está serializado pela advisory), então nenhuma trava de cidadão é pega aos poucos e o passo não fecha ciclo com uma conversa ou com o `verifyVote` (`40P01`). O `resolveCommitment` e o lobby reencontram as mesmas linhas já travadas;
  3. pares (`relationship_state`) por `(subject_id, object_id)`;
  4. compromissos por `id`;
  5. o resto: `bills` pela advisory `gov:bill_number` (em `openBill`) e `conspiracies` por `id`.
  - O dinheiro do contrato nunca é movido na T2: vai para o job `dir_contract_pay`, depois do COMMIT, na ordem do ADR 0008 §5.3.
  - Nenhuma transação de sessão (`closeBillSession`), de decreto ou de fechamento do tesouro chama o diretor.

## 11. Privacidade e métricas

- **`/metrics`**, só contagens globais, sem pessoa nem cargo: `dir_triggers_total{source}` (`bill_event`, `decree`, `rating`, `poll`, `commitment_due`, `act`), `dir_evaluations_total{result}` (`noop`, `act`, `blocked_limit`, `blocked_state`, `not_individual`, `stale`), `dir_acts_total{tier}` (`support`, `low` para N1–N2, `high` para N3–N4, `severe` para N5; sem o `kind`, porque com um jogador só o rótulo diria o que aconteceu com ele), `dir_chooser_total{by}` (`rules`, `llm`, `llm_rejected`, `llm_timeout`, `budget`, `llm_error`; §7.5), `dir_eval_duration_ms` (histograma), `dir_conspiracies_active`.
- **Calibração** (simulação, não `/metrics`): atos por dia virtual, parcela hostil, campanhas por nível, conspirações por 8 semanas e atentados por 8 semanas.
- **Logs:** só ids técnicos (`act_id`, `evaluation_id`, `campaign_id`) e códigos. Nunca nome, `citizenid`, texto, valor de `H` ou faixa de relação.
- **Texto ao jogador:** só o do ato, já aprovado pelo `ImmersionGuard`. A IA recebe faixas, nunca números (ADR 0010 §9).

## 12. Configuração

| Env | Padrão | Uso |
|---|---|---|
| `LW_DIR_ENABLED` | `false` | liga o diretor |
| `LW_DIR_USE_LLM` | `false` | `false` = só regras e templates |
| `LW_AI_DIRECTOR_MONTHLY_BUDGET_USD` | `1` | subteto mensal (§8.1) |
| `LW_DIR_LLM_TIMEOUT_MS` | `8000` | tempo máximo da chamada |
| `LW_DIR_TRIGGER_BATCH` | `50` | gatilhos lidos por fonte e tick médio |
| `LW_DIR_MIN_STAKE` | `250` | participação mínima (§4.2) |
| `LW_DIR_POLL_DROP` | `5` | queda de aprovação da região que vira gatilho |
| `LW_DIR_MAX_CANDIDATES_PER_EVENT` | `5` | §4.3 |
| `LW_DIR_MAX_ACTS_PER_DAY` / `_MAX_HOSTILE_PER_DAY` / `_MAX_ACTS_PER_REAL_H` | `6` / `3` / `4` | §8.3 |
| `LW_DIR_NPC_COOLDOWN_H` / `_STEP_DWELL_H` / `_HYSTERESIS` | `12` / `24` / `100` | §4.3, §5.3 |
| `LW_DIR_MSG_INTERVAL_S` | `900` | §8.3 |
| `LW_DIR_LOBBY_TARGETS` / `_OBSTRUCT_MIN` / `_COLLECT_WINDOW_H` | `2` / `2` / `24` | §6.1 |
| `LW_DIR_CONSPIRACY_GAP_D` / `_CONSPIRACY_INVITES` | `56` / `2` | §6.6, §19 (uma conspiração a cada 8 semanas virtuais) |
| `LW_DIR_CONSPIRACY_FORMING_TTL_D` | `7` | §6.6 (prazo da `forming` sem aceite; depois, `aborted`/`no_members`) |
| `LW_DIR_ATTACK_ENABLED` | `false` | libera o N5 |
| `LW_DIR_ATTACK_P` | `0.2` | teto da chance do N5 |
| `LW_DIR_ATTACK_MAX_PER_4W` / `_ATTACK_MIN_REAL_GAP_H` / `_ATTACK_MIN_REAL_H` | `1` / `72` / `24` | §6.3 |
| `LW_DIR_CONSPIRACY_MIN_DAYS` / `_WARNING_LEAD_MIN` | `3` / `60` | §6.3 |
| `LW_DIR_CONTRACT_CENTS` / `_CONTRACT_P` / `_CONTRACT_LETHAL_P` | `500000` / `40` / `0.5` | §6.3 |
| `LW_DIR_STRIKE_MAX_TRIES` | `3` | §6.3 |
| `LW_ACTIVITY_WORKERS_DIR` | `1` | concorrência do `pol_eval` por instância |

Pesos e limiares das fórmulas do §4.2 e do §5 (`w_I`, `w_P`, `w_Rs`, os pesos de `H`, `C` e `Y`, os limiares N1–N5 e as faixas de `Gr`) ficam em `dir_rules_versions` (hash da configuração), e cada avaliação grava a versão, como o `agr_rules_versions`.

## 13. Esquema proposto e migrações

Nenhum número reservado. Duas migrações, **a reservar** na hora, da **0054 em diante** (a 0053 é a `npc_interests` da etapa 3):

**Migração A (fatia DIR-01), a reservar:**

```sql
dir_rules_versions   (version smallint PK, config_hash text UNIQUE, config jsonb)
political_triggers   (seq bigserial PK, source_key text UNIQUE,          -- 'bill_event:<seq>', 'decree:<id>', 'rating:<n>', 'poll:<W>', 'commitment_due:<id>', 'act:<id>'
                      kind text, bill_id uuid NULL, virtual_time timestamptz,
                      caused_by text CHECK (lw_caused_by_ok(caused_by)))        -- só acréscimo
political_campaigns  (id uuid PK,                                        -- stableUuid('dir:campaign:' || citizen || ':' || source_key)
                      citizen_id uuid, target_ref text,                  -- 'player:<citizenid>'
                      level smallint CHECK (level BETWEEN 0 AND 5), level_since timestamptz,
                      rolls jsonb, status text CHECK (status IN ('open','closed')),
                      opened_by text, caused_by text, rules_version smallint)   -- uma aberta por (citizen_id, target_ref)
political_evaluations (seq bigserial PK, idempotency_key text UNIQUE,    -- 'dir:<citizen>:<source_key>'
                      citizen_id uuid, trigger_seq bigint, campaign_id uuid NULL,
                      inputs jsonb, options jsonb, h int, y int, net int, level smallint,
                      roll_milli int NULL, blocked_reason text NULL,
                      virtual_time timestamptz, caused_by text, rules_version smallint)  -- só acréscimo
political_acts       (id uuid PK, idempotency_key text UNIQUE, evaluation_seq bigint,
                      actor_citizen_id uuid, kind text CHECK (kind IN (... as dez do §6.1 ...)),
                      target_ref text, bill_id uuid NULL, option jsonb, text text NULL,
                      chosen_by text CHECK (chosen_by IN ('rules','llm')),
                      virtual_time timestamptz, caused_by text)          -- só acréscimo
```

- `activity_jobs_kind_check` reescrito com a **lista unida** (regra 3 do `MIGRATIONS.md`, como fez a 0035): a da 0035, mais `pol_select`, `pol_eval`, `pol_strike` e `dir_contract_pay`, mais o `agr_restitution` da 0059 (AGR-04). O texto é idêntico ao da 0059, terminando em `'dir_contract_pay', 'agr_restitution'`, então as duas dão o mesmo CHECK em qualquer ordem (o `migrate.test.ts` aplica a 0056 depois da 0059 e compara).
- `relationship_entries.source` aceita `politics` (CHECK reescrito com a lista inteira).
- `ai_budget_counters.scope` aceita `director:global:<YYYY-MM>` (CHECK reescrito).
- `agent_decisions.channel` **não muda** (`plan`).

**Migração B (fatias DIR-04 e DIR-05), a reservar:**

```sql
conspiracies        (id uuid PK, leader_citizen_id uuid, target_ref text,
                     status text CHECK (status IN ('forming','armed','contracted','executed','aborted','exposed')),
                     armed_at timestamptz NULL, warning_sent_at timestamptz NULL,
                     executor_citizen_id uuid NULL, scene_id uuid NULL,
                     caused_by text, created_virtual timestamptz)        -- uma ativa no mundo (índice parcial)
conspiracy_members  (conspiracy_id uuid, citizen_id uuid, joined_by_act uuid, left_at timestamptz NULL,
                     PRIMARY KEY (conspiracy_id, citizen_id))
```

- **Na DIR-04, a 0058** criou `conspiracies` (com `warnings`, `ended_reason`, `ended_virtual`, `formed_by_act` e `updated_virtual` além do esboço), `conspiracy_members` (com `role` e `joined_virtual`) e `conspiracy_events` (só acréscimo). Os dois itens abaixo ficam para a migração da DIR-05.
- `aggression_triggers.kind` aceita `contract` (CHECK reescrito).
- `lw_justice_crime_ok` aceita `conspiracy` (função recriada com a lista inteira).
- `tasks`: nenhum tipo novo (as duas pernas da aproximação usam `DRIVE_TO` a pé).
- Nenhuma das duas insere NPC (regra 7 do `MIGRATIONS.md` não se aplica).

## 14. Testes de aceitação

### 14.1 Do critério do usuário aos cenários

A frase do usuário (topo deste ADR) tem cinco partes, e cada uma vira um cenário:

| Parte da frase | O que precisa acontecer | Cenário |
|---|---|---|
| "se tiver lei contra mim" | um projeto que fere o governador (do lado dele) ou os interesses do NPC (do lado do NPC) vira gatilho | DIR-A1 a DIR-A4 |
| "relacionadas aos seus interesses" | o motivo é o `I` da etapa 3 e o partido (`D`) | DIR-A1, DIR-A4 |
| "e ao nosso relacionamento" | a relação (`R`, rancor, raiva) muda o que o NPC faz | DIR-A1 contra DIR-A4 |
| "com poder de decidir e agir" | o ato acontece sem o jogador aprovar, com efeito no mundo | todos |
| "avançar ou barrar o projeto" | lobby, contra-projeto e bloco de votos mudam o resultado da sessão | DIR-A1, DIR-A4 |
| "me trair" | quebra de acordo e vazamento | DIR-A2 |
| "mandar me matar" | conspiração, aviso e atentado pela física do ADR 0013 | DIR-A3 |

| Id | Dado | Quando | Então |
|---|---|---|---|
| DIR-A1 (barrar) | o governador propõe subir o imposto de consumo; 4 deputados do `mercado` têm `I ≤ −700` e relação `neutral`; o placar previsto pela `S` é 8 a 7 a favor | o projeto entra em `voting` | em até um tick médio, os afetados são candidatos; pelo menos um faz `POL_LOBBY` contra com dois deputados indecisos; os que aceitam ganham compromisso `vote no` com credor NPC (`caused_by = dir:<act>`); a sessão, pela `S` de sempre, rejeita; `bill_events` `rejected` e cada voto têm a cadeia até o gatilho |
| DIR-A2 (trair) | um deputado aceitou o lobby do governador (compromisso `vote yes` aberto); depois o governador põe em votação outro projeto que fere o setor dele (`I = −900`) e a relação cai para `bad`; campanha no N3 com o sorteio passando | `pol_eval` | `POL_BETRAY`: `commitment_events` `broken` com `verified_by = dir:<act>`, carma −4, e na sessão o acordo não conta mais em `A`; se ele sabe de um fato negativo do governador, a outra opção do N3 é vazar, e o vazamento vira memória `public` nos titulares e pauta da imprensa |
| DIR-A3 (mandar matar) | o vice com `amb = 900`, `temper` 85, relação `hated`, `grudge` `bitter`; três projetos seguidos do governador contra os interesses dele, em dias diferentes; um deputado com `Nh ≥ 450` | semanas virtuais | a campanha sobe um nível por vez, com 24 h ou mais em cada; no N4 a conspiração nasce e fica `armed` com o segundo membro; **o chefe da segurança manda o aviso de inteligência e ele é entregue antes** de qualquer opção N5; com o governador escoltado, `pol_strike` fica `escorted` e o chefe avisa de novo; sem escolta, o executor recebe o gatilho `contract`, a cena do ADR 0013 começa pelo D1 e segue a escada; o incidente sai pela conduta; o mandante não é identificado pelo `ordered_by_act`, só por percepção |
| DIR-A4 (avançar, aliado) | um projeto da oposição corta a fatia da infraestrutura e o governador declarou posição contra (`g = −1`); um deputado do `renova` (partido do governador) tem relação `admired` e `I(d,b) = −600` (o corte fere o setor dele), então `D = −720`, `L = 720` e `Y = 832` | o projeto entra em `voting` | ele faz `POL_LOBBY` contra o projeto da oposição e, na avaliação seguinte (o cooldown do NPC é de 12 h), `POL_PROPOSE_BILL` com o efeito oposto (`author_ref = mandate:<id>`); nenhum ato hostil ao governador. O mesmo deputado com relação `hated` (e `Gr = 0`) tem `Y = 532` contra `H = 300`: o lobby contra o projeto da oposição continua, pelo interesse, mas `POL_TIP` nunca é oferecido a ele (exige relação `good` ou `admired`) |

### 14.2 Motor (vitest, determinísticos)

| Id | Dado | Quando | Então |
|---|---|---|---|
| DIR-T01 | o mesmo gatilho, o mesmo banco e a mesma semente, em dois bancos novos | seleção, avaliação, reprocesso e replay | os mesmos candidatos na mesma ordem, a mesma opção escolhida pelas regras, o mesmo `roll_milli`; uma linha em `political_evaluations` e uma em `political_acts` |
| DIR-T02 | 15 deputados, 4 secretários, o vice e 3 prefeitos; um projeto que afeta 9 deles | seleção | no máximo 5 candidatos, ordenados por `stake`; quem está em cooldown ou em custódia fica de fora; o governador nunca é ator |
| DIR-T03 | um `bill_events` novo durante um tick médio com um handler lento | o tick roda | o handler só insere em `political_triggers` e `activity_jobs`; nenhuma chamada ao escolhedor; com trava ocupada, o tick falha rápido pelo `lock_timeout` e tenta de novo |
| DIR-T04 | campanha com `Nh = 900` e gatilhos a cada hora virtual | 3 dias | nunca pula de nível: N1 → N2 → N3 com 24 h ou mais em cada; o sorteio do N3 é feito uma vez e reusado |
| DIR-T05 | o governador retira a posição do projeto (`g` vai a 0) ou cumpre o `appoint` prometido | nova avaliação | `K` e o rancor caem; a campanha desce de nível; com a conspiração ativa e `Nh` abaixo do N4 menos a histerese, `conspiracies.status = 'aborted'` e nenhum `pol_strike` roda |
| DIR-T06 | 50 gatilhos num dia virtual com `LW_TIME_SCALE = 30` | um dia | no máximo 6 atos no dia, 3 hostis, 4 por hora real; o resto grava `blocked_limit`; duas avaliações em paralelo nunca passam juntas do teto |
| DIR-T07 | escolhedor LLM simulado que devolve (a) `option_id` fora da lista, (b) `POL_ORDER_ATTACK` sem a opção oferecida, (c) duas intenções `POL_*`, (d) texto "sou só um personagem", (e) texto com um nome que não está na opção | `pol_eval` | (a)–(c) `R19_OPTION_NOT_OFFERED` e a regra escolhe pelo fallback; (d)–(e) a opção vale e o texto vira template; `dir_chooser_total{by="llm_rejected"}` sobe |
| DIR-T08 | `layer_b_plan` comum com um planner que propõe `POL_LOBBY` | `validatePlan` sem `offered` | `decline` com `R19_OPTION_NOT_OFFERED` |
| DIR-T09 | orçamento do `director:global` esgotado; depois o LLM desligado | `pol_eval` | as duas dão o mesmo ato e o mesmo texto de template; nenhuma reserva aberta fica para trás |
| DIR-T10 | o LLM simulado escolhe a opção menor (desescala) | `pol_eval` | o ato é o menor; a campanha não sobe de nível por causa disso (o nível é da regra, o ato é o escolhido) |
| DIR-T11 | sem a tabela `npc_interests` (etapa 3 fora) | seleção e avaliação | `I = 0` gravado em `inputs`; só NPCs com relação extrema ou partido contra agem; nenhum erro |
| DIR-T12 | o governador em exercício não é jogador | gatilho com conflito | nenhum SMS ao governador, nenhuma campanha contra ele, `blocked_reason = 'governor_not_player'` no N5; o lobby entre NPCs continua |
| DIR-T13 | uma sessão com atos de todos os tipos | auditoria | toda linha nova em `bills`, `bill_events`, `commitments`, `commitment_events`, `relationship_entries`, `karma_entries`, `memories`, `npc_proactive_messages`, `conspiracies` e `aggression_triggers` tem `caused_by` que leva a um `political_acts` e dele a um `political_triggers` |
| DIR-T14 | sessão com atos de todos os tipos | `/metrics` e logs | nenhum id de cidadão, nome, texto, faixa ou valor de `H`; só os rótulos do §11 |
| DIR-T15 | conspiração `armed`; (a) o SMS de inteligência expira na ponte; (b) é entregue há 30 min reais; (c) há 90 min | avaliação do N5 | (a) e (b): opção N5 não oferecida; (c): oferecida se o resto passa |
| DIR-T16 | o governador prometeu nomear o deputado (compromisso `appoint` aberto, prazo em 20 h) | gatilho `commitment_due` | `POL_COLLECT` manda um SMS (`subject_key = 'commitment:<id>'`), uma vez só; vencido o prazo, o ADR 0010 marca `broken` e a próxima avaliação do deputado tem `Gr` maior |
| DIR-T17 | `POL_THREATEN` de obstrução com só um voto `no` comprometido | `pol_eval` | opção não oferecida (`LW_DIR_OBSTRUCT_MIN` = 2); com dois, oferecida, e a ameaça conta como sinal de aviso |
| DIR-T18 | convite de conspiração recusado por um secretário com relação `good` com o governador | `pol_eval` do secretário | ele ganha memória `told_by`; na avaliação seguinte, `POL_TIP` é oferecido e vira assunto da assessoria (`gov_briefing`, `dir:<act>`) |
| DIR-T19 | atentado `contracted` com o domicílio do mandante sem saldo | `dir_contract_pay` | nenhum lançamento; conspiração `aborted` com `no_funds`; nenhum `pol_strike` |
| DIR-T20 | o contrato pago e o job reentregue | `dir_contract_pay` | um lançamento só, soma zero, `caused_by = dir:<act>:contract`, nenhum `issueFromWorld` |
| DIR-T21 | `pol_strike` com o governador numa comitiva `following` | tentativa | `blocked_reason = 'escorted'`, novo aviso do chefe (no máximo um por dia virtual); depois de 3 tentativas bloqueadas, a conspiração fica `aborted` |
| DIR-T22 | cena aberta por `contract` | `agr_eval` | a escada do ADR 0013 sem mudança (começa no D1); o sorteio do freio usa `LW_DIR_CONTRACT_LETHAL_P` e continua dentro de `LW_AGR_LETHAL_MAX_PER_WEEK`; `incidents.details.ordered_by_act` gravado e não lido pela identificação |
| DIR-T23 | todo o código de `domain/politics/` e `domain/agent/plan/` | testes de arquitetura | ARC-01 estendido passa; `politics-isolation` passa; nenhum leitor de carma em `domain/politics/` |
| DIR-T24 | contra-projeto com `set_tax_rate` fora de `taxMinBps..taxMaxBps`; autor com `openBillsMax` projetos em votação | `POL_PROPOSE_BILL` | opção não oferecida nos dois casos; com o catálogo do ADR 0014, só efeitos do catálogo no passo dele |

Os testes de ponte do atentado são os AGR-TB do ADR 0013 (nada muda na ponte). O teste manual em jogo é do DIR-06.

## 15. Entrega fatiada

| Fatia | Conteúdo | Pré-requisito |
|---|---|---|
| **DIR-01** (motor), base por regras | migração A; `political_triggers` e `dir.enqueue`; `pol_select`, `pol_eval` só com regras e templates; conta do §5; campanha e escada até o N2; ações `POL_POSITION`, `POL_LOBBY` (entre NPCs e ao governador), `POL_COLLECT`, `POL_TIP`; `PLAN_INTENT_KINDS` e `validatePlan` com `offered`; métricas; DIR-T01..06, T08, T11..14, T16, T18 | nenhum além do `main`; com a etapa 3 no `main`, já usa `I` |
| **DIR-02** (motor), ações do N2 e N3 | `POL_PROPOSE_BILL` (`proposeBillAsDeputy`), `POL_LEAK` (memórias `public` e fato da imprensa), `POL_THREATEN`, `POL_BETRAY`; DIR-T17, T24, DIR-A1, A2, A4 | DIR-01; o catálogo do ADR 0014 Leva 1 amplia o propor, mas não bloqueia |
| **DIR-03** (motor), escolhedor LLM | `domain/agent/plan/llm/`, `plan/factory.ts`, ARC-01 estendido, `politics-isolation`, subteto `director:global`, `DirectorTextGuard`; DIR-T07, T09, T10, T23 | DIR-01 |
| **DIR-04** (motor), conspiração e avisos | migração B (parte das conspirações); `POL_CONSPIRE`, convite, bloco de votos, aviso de inteligência (`gov_security`); DIR-T05, T15, T18 | DIR-02 |
| **DIR-05** (motor), atentado | `POL_ORDER_ATTACK`, executor, `dir_contract_pay`, `pol_strike`, gatilho `contract`, crime `conspiracy`; DIR-T19..22, DIR-A3 | DIR-04; **AGR-03, AGR-04 e AGR-05** do ADR 0013 (ponte v0.7, consequências e calibração) |
| **DIR-06** (calibração) | 8 semanas simuladas com o seed: atos por dia, campanhas por nível, conspirações e atentados dentro das metas do §19; teste manual em jogo; só então `LW_DIR_ENABLED=true` e, depois, `LW_DIR_ATTACK_ENABLED=true` | DIR-05 (ou DIR-04, ligando só o resto) |

O pedido do usuário fica coberto por inteiro na DIR-05. As fatias DIR-01 a DIR-04 já entregam "avançar ou barrar" e "me trair".

## 16. O que fica fora

- CPI e comissões como instituição (ADR 0011 §11): a CPI é só ameaça.
- Impeachment, renúncia forçada e queda do governador por conspiração. A sucessão do ADR 0011 §3.4 não é acionada pelo diretor.
- Morte permanente do jogador (ADR 0013 §6.3): o atentado bem-sucedido termina no hospital, com o mandato intacto.
- Arma branca e arma de fogo no atentado antes da AGR-06 e da AGR-08.
- Defesa física pelos seguranças (reagir ao executor); a escolta protege fechando a janela.
- Atentado ou conspiração de NPC contra NPC, e atentado contra governador NPC.
- Cidadãos sem cargo como atores (empresários, sindicatos), mesmo com `npc_interests`.
- Notícia para as coortes: o vazamento vira memória só da classe política e pauta da repórter. A opinião das coortes reage só pelo ADR de notícias.
- Projetos com texto livre (ADR 0014 §11) e qualquer efeito escolhido pelo LLM.
- Propina entre NPCs ou oferecida pelo diretor (`offer_bribe` continua sempre recusada, ADR 0011 §4.4).
- Partidos como atores coletivos e eleições.

## 17. Alternativas consideradas

| Alternativa | Por que não |
|---|---|
| LLM como agente livre, com ferramentas para votar, propor e agir | quebra o ARC-01 e o princípio "a IA nunca decide" (ADR 0014 §2, regra 4); custo e resultado sem teto; nada reprodutível no replay |
| Rodar a avaliação dentro do tick | contra a decisão 2 do ADR 0007: um NPC com problema travaria o relógio de todos, e o LLM não pode estar numa transação |
| Só o `layer_b_plan` periódico, sem gatilho | o deputado na camada A nunca reagiria; quem reage reage horas depois, sem ligação com o fato; não há `caused_by` do fato ao ato |
| Escolher sempre a ação de maior utilidade, sem escada | pula do lobby para o atentado em uma lei ruim; sem tempo mínimo nem aviso, o jogador não tem como perceber e reagir |
| Atentado abstrato (o governador "leva um tiro" por evento, sem cena) | o usuário quer o mundo físico, e o ADR 0013 já tem a física, a justiça e a morte do jogador; dois caminhos de violência dariam dois conjuntos de regras |
| Roteiro fixo pelo motor de cenas da história (0049, prólogo) | não é emergente: a mesma lei daria sempre a mesma trama, sem ligação com interesses e relações; pode conviver como evento especial |
| Diretor por partido (o partido decide e manda os membros) | partidos não têm estado nem relação no ADR 0010; o critério do usuário fala das pessoas ("eles", "nosso relacionamento") |

## 18. Riscos

| Risco | Prob. | Mitigação |
|---|---|---|
| O mundo vira caos (muitos atos, todo mundo hostil) | média | desligado por padrão; tetos por dia virtual e por hora real; um nível por vez com 24 h; cooldown por NPC; 8 semanas simuladas antes de ligar (DIR-06) |
| O jogador se sente perseguido (SMS demais, atentados frequentes) | média | `LW_DIR_MSG_INTERVAL_S` somando todos os canais; 1 atentado por 4 semanas e 72 h reais; atentado com flag própria |
| Expectativa de "mandar me matar" maior que o MVP entrega | alta | com `LW_AGR_MAX_STEP = 3`, o atentado é uma surra sem freio; dito no §6.3 e no §16; arma depende da AGR-06 e da AGR-08 |
| Cadeia de dependências longa (etapa 3, ADR 0014 Leva 1, ADR 0013 AGR-03..05, v0.7) | alta | DIR-01 a DIR-04 não dependem delas; o atentado é a última fatia |
| Custo de IA acima do previsto | baixa | subteto próprio, LLM só com escolha real, teto duro por escopo, fallback igual em tipo |
| A IA escreve algo que contradiz o ato ou quebra a imersão | média | `DirectorTextGuard` e `ImmersionGuard`; template no lugar; a IA nunca muda o ato |
| Lobby entre NPCs desequilibra a Assembleia (todo projeto do governador cai) | média | lobby sem contrapartida pesa só `w_deal`; 2 alvos por ato; teto diário; calibração com meta de taxa de aprovação |
| Deadlock com a sessão, o lobby do jogador ou o consumidor de relações | baixa | ordem global do ADR 0010 §8.3; o dinheiro fora da T2; nenhuma transação existente chama o diretor |
| Vazamento de fato que o jogador acha injusto | baixa | só fatos verdadeiros, com causa original; o jogador pode responder à repórter |

## 19. Decisões da guardiã (revisão do #119, rodada 1)

As perguntas abertas da primeira versão, com as respostas incorporadas no texto:

1. **Orçamento.** O teto global fixado pelo usuário é **US$ 20/mês**: 15 para conversa, 2 para planejamento (camada B) e 3 para voz. O diretor vive **dentro dos 2 do planejamento**, com escopo `director:global`, sem mudar o global (§8.1). O padrão de `LW_AI_MONTHLY_BUDGET_USD` em `config.ts` passa a 20 (na DIR-01). Se a calibração (DIR-06) mostrar que não cabe, o ADR registra o número medido e a decisão de aumentar fica com o usuário.
2. **"Lei contra mim" vale nos dois sentidos**, como na visão do usuário: o NPC ferido por lei do governador reage; numa lei da oposição contra o governador, os aliados defendem e os inimigos empurram.
3. **Líder do governo.** É só mais um ator, com peso `Y` maior, sem regra à parte. A DIR-01 **não espera** a etapa 4; a etapa 4 parte deste ADR.
4. **Executor do atentado.** Na v1, um **conjunto fixo do seed** ("gente que faz esse serviço"), contratado via intermediário com rastro, porque é mais controlável e calibrável (§6.3 item 6). O recrutamento de cidadão comum por temperamento e aperto fica como evolução registrada, atrás de flag (`LW_DIR_RECRUIT_CITIZENS`, padrão `false`).
5. **Job de mundo.** Aceito o cidadão técnico do diretor, como as outras instituições: o `pol_select` roda com o `citizen_id` dele.
6. **Calibração (DIR-06).** Metas aceitas: 1 a 4 atos por dia virtual; no máximo 2 campanhas no N3 ou acima ao mesmo tempo; no máximo 1 conspiração a cada 8 semanas virtuais; aprovação dos projetos do governador entre 40% e 80% com o diretor ligado.
7. **Contingenciamento.** Em desenvolvimento no branch `feat/contingenciamento`; a tabela sai daquele PR. O gatilho do diretor usa o `caused_by` estável (`decree:<id>` ou `freeze:<id>`) e a área, ligado a um **evento de domínio**, nunca à tabela (§3.1).

## 20. Consequências

- **ADR 0004:** o ARC-01 ganha `domain/agent/plan/llm/` e um segundo arquivo de factory (§7.3).
- **ADR 0007:** a fila ganha `pol_select`, `pol_eval`, `pol_strike` e `dir_contract_pay`; `PLAN_INTENT_KINDS` ganha as intenções `POL_*`; `validatePlan` ganha o argumento `offered` e o código `R19_OPTION_NOT_OFFERED`; o orçamento ganha o escopo `director:global`.
- **ADR 0009:** crime `conspiracy`; percepções `informant` de quem recusou a conspiração.
- **ADR 0010:** `relationship_entries.source` ganha `politics`; compromissos com credor NPC passam a nascer do diretor; a traição é uma causa nova de `broken` antes do prazo (`verified_by = dir:<act>`).
- **ADR 0011:** deputados NPC passam a propor projetos (`proposeBillAsDeputy`) e a fazer lobby entre si pela mesma `S`; a `S` em si não muda.
- **ADR 0013:** gatilho `contract` e a chance do ramo sem freio própria da cena encomendada; nenhuma outra regra da agressão muda.
- **ADR 0014:** o contra-projeto usa o catálogo quando ele existir.
- **#109 e #111:** a assessoria ganha o assunto `dir:<act>` e a imprensa os fatos `dir_position` e `dir_leak`.
