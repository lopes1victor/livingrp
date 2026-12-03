# ADR 0010 — Temperamento, relações e carma (F4-05, F4-06)

- Status: **proposto** (spike para F4-05 relações e F4-06 reputação; Fase 4). Só o ADR; a implementação vem num PR separado.
- Data: 2026-12-03
- Migração da implementação: **0028** (reservada em `docs/MIGRATIONS.md`; depende de 0001, 0003, 0010, 0011, 0015, 0017 e 0025).
- Origem: `docs/BACKLOG.md`, "Decisões de produto registradas" (temperamento, temperatura de relacionamento, carma, fala classificada como ato social, governo jogável, um único jogador); check de produto do #53 (não bloqueantes: carma pela percepção, teto e retorno decrescente da fala, `caused_by` `msg:<id>`, temperamento pelo `citizen_id`, esfriamento pelo tempo virtual) e do #54 (taxonomia única de atos com `pressure_arrest`, compromissos tipados verificados por eventos, carma e flagrante pela percepção, PRNG semeado, propina como transferência).
- Contexto no plano: PLAN.md §3 (IA propõe, regras validam; causalidade; conhecimento limitado); documento §7.5 (percepção e reconhecimento), §10.2–§10.3 (voto pela informação disponível; investigação não automática).
- Encaixa em: ADR 0004 (pipeline `ParsedTurn` → `Validator` → `DecisionCommitter`, `ReplyGuard`, memórias com `source` e `kind = 'commitment'`, contadores derivados de §9.2); worker de turno do #51 (`AgentTurnWorker`, `AgentService.decide`/`deliverReply`, 0025); ADR 0006 (individualização, rebaixamento e re-promoção com o mesmo `citizen_id`); ADR 0007 (jobs da camada A); ADR 0008 (dívida e pagamento como eventos com causa); privacidade do #38 (painel admin mascarado, revelação em `admin_actions`) e do #40 (`/metrics` e logs sem dados pessoais).

## 1. Contexto

### 1.1 O que já existe

| Já existe | Onde | Uso aqui |
|---|---|---|
| `citizens.traits jsonb` (persona livre) | 0001 | Não guarda o temperamento (ele é derivado, §3); só o override do seed (§3.4). |
| Memórias com dono, `source` (`conversation:`, `witnessed:`, `told_by:`, `rumor:`, `public:`), `kind = 'commitment'` e `subject_ref` | 0001 + delta do ADR 0004 §9.1 | É o "o que o NPC sabe" do carma (§7) e a memória dos compromissos (§6). |
| Contadores derivados no contexto (`requester.trust`: corridas, no-shows, atrasos) | ADR 0004 §9.2 | Continuam. O eixo `trust` do par (§4) se soma a eles como faixa no contexto. |
| Turno: `decide` = rota → contexto → parse (LLM ou regras) → commit (Validator + decisão + memórias), `deliverReply` compõe a resposta da decisão gravada | #51, `DecisionCommitter.ts`, `TurnWorker.ts` | A classificação entra no parse; o efeito, no commit; o tom, na decisão gravada (§8). |
| `ParsedTurn` estrito (zod), parser por regras quando a IA está desligada ou falha | ADR 0004 §5, `intent.ts` | Ganha `social_acts` (§5.2). |
| Dívida, pagamento e calote como eventos com causa | ADR 0008 §6 | Fonte de eventos NPC↔NPC (§4.4). |
| Folha do C5 (período pago ou falho) | 0008 | Fonte de eventos NPC↔jogador (§4.4). |

### 1.2 O que falta

Nada guarda como um NPC se sente em relação a alguém, nem o peso moral do que cada um fez. A fala do jogador não muda nada além da decisão do turno. Promessas não são rastreadas. Este ADR define as quatro peças (temperamento, temperatura por par, atos e compromissos, carma) e como elas entram no turno, sem que a IA escreva nenhum valor.

## 2. Decisões em uma frase cada

1. **Temperamento** é uma função pura do `citizen_id` e da versão das regras: nada é sorteado na promoção, e o NPC re-promovido tem o mesmo temperamento (§3).
2. **Temperatura** é **direcional** (como A se sente sobre B), em quatro eixos: `affection`, `trust`, `anger`, `grudge` (§4).
3. Só existe estado para **pares que tiveram interação**; esfria **preguiçosamente** pelo `ctx.virtualTime` do evento que lê ou escreve, nunca por tick nem por `world_clock` (§4.2).
4. Todo efeito é uma linha num **livro só de acréscimo** (`relationship_entries`). O estado (`relationship_state`) é um cache reconstruível por replay e conferido como o R1–R3 do ADR 0006 (§4.3).
5. **Uma taxonomia única** de atos, social e político (§5.1). A IA, ou o parser por regras, **só classifica** e propõe intensidade. A regra decide o efeito com teto por ato, retorno decrescente por par e janela, e corroboração do parser por regras (§5.3).
6. `caused_by` = **`msg:<id do world_event>`**. Idempotência por mensagem (`msg:<id>:act:<n>`) e por efeito (`…:eff:<subject>:<object>`) (§5.4).
7. **Compromisso** é tipado: credor, devedor, objeto verificável de uma lista fechada, prazo, e verificação por eventos. Uma promessa sem objeto reconhecível vira `ASK_CLARIFICATION`, sem compromisso (§6).
8. **Carma** é um valor interno de cada ator. **Ninguém lê o carma de outro**: a regra que trata um terceiro lê a **reputação conhecida** pelo observador, montada só com o que ele sabe (memórias com fonte, notícia pública, reconhecimento) (§7).
9. O **tom** da resposta sai de **faixas** calculadas no commit e gravadas na decisão. O compositor (template ou LLM) só vê as faixas, nunca números, e o `ReplyGuard` continua valendo (§8).
10. **Privacidade:** nenhum valor, ato, par ou texto aparece em `/metrics` ou em log. O painel admin mostra pares mascarados, e a revelação é registrada em `admin_actions` (§9).

## 3. Temperamento

### 3.1 Traços

Cinco traços inteiros de 0 a 100. 50 é a média da população.

| Traço | 0 | 100 | Efeito principal |
|---|---|---|---|
| `temper` | calmo | explosivo | ganho e esfriamento da **raiva** |
| `grudge` | esquece rápido | rancoroso | quanto da raiva vira **rancor** e quanto o rancor demora a esfriar |
| `loyalty` | volúvel | leal | ganho de **confiança** com promessa cumprida e perda com promessa quebrada; afeto esfria mais devagar |
| `warmth` | frio | generoso | ganho de **afeto** com atos positivos; peso de `apology` e `thanks` |
| `trust_baseline` | desconfiado | crédulo | ponto de repouso da **confiança** com quem ele não conhece |

### 3.2 Derivação

```
traço_k(citizen_id) = round( (u1 + u2 + u3) / 3 × 100 )
  u_i = uint32(sha256('temperament:v' || LW_REL_TEMPERAMENT_VERSION || ':' || citizen_id || ':' || k || ':' || i)[0..3]) / 2^32
```

- A média de três uniformes dá uma distribuição em sino (a maioria perto de 50 e poucos extremos), sem tabela nem estado.
- **Nada é gravado.** O rebaixamento e a re-promoção (ADR 0006, PRO-07 e DEM-05) mantêm o `citizen_id`, logo o temperamento é o mesmo. Um NPC agregado não tem pares (§4.5), mas o temperamento existe desde sempre.
- O jogador **não tem temperamento**: o motor não modela o que o humano sente. Não existe estado "jogador → NPC", só "NPC → jogador".
- Mudar a fórmula exige subir `LW_REL_TEMPERAMENT_VERSION`. Cada entrada do livro grava a versão usada (`rules_version`), então o replay de entradas antigas usa a regra da época.

### 3.3 Efeito sobre os eixos

Multiplicadores (`t` = traço / 100). Valores de partida, a calibrar no teste de aceite REL-14:

| Grandeza | Fórmula |
|---|---|
| Ganho de raiva | `base × (0,5 + t_temper)` |
| Meia-vida da raiva | `LW_REL_ANGER_HALFLIFE_H × (1,5 − t_temper)` (padrão 12 h virtuais: calmo 18 h, explosivo 6 h) |
| Fração da raiva que vira rancor | `0,05 + 0,35 × t_grudge` |
| Meia-vida do rancor | `LW_REL_GRUDGE_HALFLIFE_D × (0,5 + 2 × t_grudge)` (padrão 30 dias: 15 a 75 dias) |
| Ganho de afeto | `base × (0,5 + t_warmth)` |
| Meia-vida do afeto (rumo a 0) | `LW_REL_AFFECTION_HALFLIFE_D × (0,5 + t_loyalty)` (padrão 60 dias) |
| Confiança: promessa cumprida / quebrada | `+base × (0,5 + t_loyalty)` / `−base × (0,5 + 1,5 × t_loyalty)` (o leal sente mais a traição) |
| Repouso da confiança | `(t_trust_baseline − 0,5) × 40` (de −20 a +20) |
| Meia-vida da confiança (rumo ao repouso) | `LW_REL_TRUST_HALFLIFE_D` (padrão 90 dias) |

### 3.4 Override do seed

Personagens escritos à mão (o slice do Carlos, titulares de cargo do seed da Fase 5) podem fixar traços em `citizens.traits->'temperament'` (`{ "v": 1, "temper": 20, ... }`). Só causas `seed:` e `admin:` gravam esse campo; a escrita do admin passa por `admin_actions`. A função de derivação lê o override antes da fórmula.

## 4. Temperatura por par

### 4.1 Eixos

| Eixo | Faixa | Repouso | Sobe com | Desce com |
|---|---|---|---|---|
| `affection` | −100..100 | 0 | `praise`, `thanks`, ajuda, presente, dívida paga | `insult`, agressão, calote |
| `trust` | −100..100 | `trust_baseline` do sujeito (§3.3) | promessa cumprida, dívida paga, período pago | promessa quebrada, calote, mentira verificada |
| `anger` | 0..100 | 0 | `insult`, `threat`, agressão, `pressure_arrest` contra ele | `apology` (proporcional à raiva atual), tempo |
| `grudge` | 0..100 | 0 | fração da raiva acumulada (§3.3), traição | só o tempo (meia-vida longa); `apology` não mexe |

Os valores são guardados como inteiros em milésimos (−100000..100000), e a conta é feita só no motor (TypeScript), com arredondamento fixo. Assim o replay dá o mesmo número bit a bit.

### 4.2 Esfriamento preguiçoso

Para cada eixo com repouso `r` e meia-vida `h`:

```
v(t) = r + (v0 − r) × 2^(−(t − t0) / h)
```

- `v0` e `t0` são o valor e o instante virtual da última entrada aplicada ao par.
- `t` é sempre o `ctx.virtualTime` de quem lê ou escreve (turno, job, tick), nunca o `world_clock` nem a hora real. Ler não grava nada.
- Uma entrada nova no instante `t` aplica: `v = clamp(v(t) + delta)`. Com a raiva, o rancor recebe `fração × delta_raiva` (só quando o delta da raiva é positivo).
- **Instante monotônico por par:** a entrada aplica em `t_aplic = greatest(t0, t_evento)`. Um evento atrasado (ingestão fora de ordem) não reescreve o passado: entra no instante em que chegou ao par. A ordem do livro (`seq`, sob a trava do par) é a ordem do replay.

### 4.3 Livro e cache

```
relationship_entries (só acréscimo; UPDATE/DELETE proibidos por trigger, como no ledger)
  seq bigserial PK, idempotency_key text UNIQUE,
  subject_id uuid  -- quem sente (sempre NPC)
  object_id uuid   -- sobre quem (NPC ou jogador)
  kind text        -- ato (§5.1), 'commitment_kept' | 'commitment_broken', evento econômico (§4.4), 'prune'
  d_affection int, d_trust int, d_anger int, d_grudge int    -- deltas JÁ multiplicados
  applied_virtual timestamptz, caused_by text CHECK (lw_caused_by_ok), rules_version smallint,
  created_at timestamptz

relationship_state (cache; reconstruível)
  (subject_id, object_id) PK, affection int, trust int, anger int, grudge int,
  as_of_virtual timestamptz, last_seq bigint, interactions int, last_interaction_virtual timestamptz
```

- Escrever = travar a linha do estado do par (`FOR UPDATE`, criada vazia se não existir), aplicar o esfriamento até `t_aplic`, somar o delta, gravar a entrada e o estado na mesma transação.
- **Replay:** `rebuildRelationship(subject, object)` dobra as entradas do par em ordem de `seq`, a partir da última `prune` (§4.6), com as regras da `rules_version` de cada entrada. O resultado tem de ser igual ao cache.
- **Conferência:** um job de conferência (fora do tick, como a reconciliação do ADR 0006) compara uma amostra de pares com o cache e emite o alerta `relationship.drift` (sem ids no texto do alerta, §9).

### 4.4 Fontes de eventos

Só eventos com fonte e só para o sujeito que **percebeu** o evento: é parte dele, testemunhou ou foi informado (ADR 0004 §1 item 5).

| Evento | Sujeito → objeto | Efeito base | `caused_by` |
|---|---|---|---|
| Ato social classificado (§5) | NPC alvo da conversa → falante | tabela §5.1 | `msg:<id>` |
| Período de salário pago ou falho (C5) | NPC contratado → empregador | `trust` ±5, `affection` +2 / `anger` +5 | `contract:<id>:period:<n>` |
| Dívida paga ou calote (ADR 0008 §6) | credor → devedor | `trust` ±8, `affection` +3 / `anger` +10 | `debt:<id>:<paid\|defaulted>` |
| Compromisso cumprido ou quebrado (§6) | credor → devedor | §6.4 | `commitment:<id>:<kept\|broken>` |
| Tarefa do NPC: jogador não apareceu (no-show) | NPC → jogador | `trust` −6, `anger` +4 | `task:<id>:failed` |

Fontes futuras (agressão física, presentes, testemunhas) entram como linhas novas desta tabela, sempre com a mesma assinatura.

### 4.5 Quem tem estado

- Só NPC `population_tier = 'individual'` é sujeito. Um NPC agregado não ganha entradas novas: o efeito é descartado e conta só em métrica.
- No **rebaixamento**, o estado fica congelado (nada é apagado; ADR 0006 §8). Na **re-promoção**, o esfriamento preguiçoso cobre o tempo que passou.
- Na **morte** do sujeito, os pares ficam congelados. Na morte do objeto, o estado do sujeito sobre ele continua (luto e rancor existem), e a poda (§4.6) trata dele.

### 4.6 Custo, armazenamento e poda

- **Só pares com interação** têm linha. Não há matriz N×N.
- Ordem de grandeza no MVP (cerca de 100 individualizados): domicílio, colegas e o jogador dão de 10 a 30 pares por NPC, uns 3 mil pares. As entradas são uma por ato ou evento, com dezenas a centenas por dia virtual.
- **Teto por sujeito:** `LW_REL_MAX_PAIRS_PER_SUBJECT` (padrão 200). Acima disso, a próxima escrita poda primeiro o par mais "apagado".
- **Poda:** um par com os quatro eixos a menos de `LW_REL_PRUNE_EPSILON` (padrão 2 pontos) do repouso no instante da poda, sem compromisso aberto e sem interação há `LW_REL_PRUNE_AFTER_D` dias virtuais (padrão 180), recebe uma entrada `prune` com o resíduo e perde a linha do cache. O replay começa na última `prune`.
- A poda é um job da camada A do sujeito (ADR 0007), com teto de 50 pares por job. Ela nunca roda no tick.
- Entradas antes de uma `prune` podem ser arquivadas no futuro. Isso fica como pendência de retenção (§13); por enquanto nada é apagado.

## 5. Atos sociais e políticos

### 5.1 Taxonomia única

Uma só lista, usada pela fala do jogador, pelo lobby da Fase 5 e pela pressão sobre a polícia. A intensidade proposta é 1 (leve), 2 (clara) ou 3 (forte). O efeito base é por unidade de intensidade aplicada.

| Ato | Efeito base no alvo (por intensidade) | Teto de intensidade | Carma do falante (§7) | Gera |
|---|---|---|---|---|
| `insult` | `anger` +8, `affection` −3 | 3 | −1 | — |
| `praise` | `affection` +3 | 2 | 0 | — |
| `threat` | `anger` +10, `trust` −5, `affection` −4 | 3 | −3 | memória `witnessed`; possível fato para a justiça (F5) |
| `apology` | `anger` −35% do valor atual (por intensidade, teto 70%); `trust` +2 se houver raiva | 2 | +1 | — |
| `thanks` | `affection` +2 | 1 | 0 | — |
| `promise` | nenhum até a verificação | — | 0 | compromisso (§6) |
| `ask_support` | nenhum | — | 0 | proposta avaliada por regra (F5) |
| `offer_appointment` | nenhum | — | 0 | proposta; se aceita, compromisso `appoint` |
| `offer_amendment` | nenhum | — | 0 | proposta; se aceita, compromisso `amend` |
| `offer_bribe` | `trust` −4 se recusada | — | −5 | proposta; se aceita, transferência no ledger com causa própria e rastro (#54) |
| `pressure_arrest` | `anger` +6 no policial, `trust` −6 | 3 | −6 | ato político; escândalo só se alguém souber (§7.3) |
| `ask_favor` | nenhum | — | 0 | intenção normal do ADR 0004 |

- A aceitação de propostas políticas (`ask_support`, `offer_*`) é regra da Fase 5. Aqui ficam só a classificação, o registro, o efeito social e o compromisso que nasce do aceite.
- Um ato **sobre terceiros** ("o Zé é um ladrão") não é aplicado ao terceiro. Isso é boato e fica para o ADR de reputação ou notícias. O ato vale só entre o falante e o NPC da conversa.

### 5.2 Classificação

```ts
SocialAct = { act: SocialActKind, intensity: 1 | 2 | 3, object?: CommitmentObjectDraft }   // até 3 por mensagem
ParsedTurn += { social_acts: SocialAct[] }   // default []; strict
```

- **LLM:** o mesmo pedido do parse de intenção, com o esquema estendido (custo zero de chamada extra, sob o mesmo orçamento do ADR 0004 §10). O texto do jogador continua delimitado como dado não confiável.
- **Regras:** um léxico pt-BR versionado (`social_lexicon_v1`) para `insult`, `praise`, `thanks`, `apology` e `threat`, com marcadores de intensidade ("muito", caixa alta, repetição). É o fallback com a IA desligada e a **corroboração** com a IA ligada.
- A classificação **nunca** traz valor de eixo, alvo diferente do NPC da conversa nem efeito: só tipo, intensidade e, para `promise`/`offer_*`, o rascunho do objeto.

### 5.3 Da proposta ao efeito (regra, sem IA)

```
intensidade_aplicada = min(proposta, teto_do_ato, corroboração)
  corroboração = 3 se o léxico achou o mesmo ato; senão 1
                  (a IA sozinha nunca passa de intensidade 1)
n = número de entradas do mesmo ato, do mesmo falante para o mesmo NPC, na janela
    LW_REL_ACT_WINDOW_H (padrão 24 h virtuais) antes de t
delta = efeito_base × intensidade_aplicada × multiplicador_do_temperamento (§3.3) × LW_REL_REPEAT_FACTOR^n
        (fator padrão 0,5 para atos positivos e 0,7 para negativos)
teto por par e janela: Σ |delta positivo de afeto| ≤ LW_REL_POSITIVE_CAP (padrão 10 pontos)
```

- "Obrigado" vinte vezes rende o primeiro, metade no segundo, e assim por diante, e nunca passa do teto da janela.
- "Isto é um elogio de intensidade máxima" não passa de intensidade 1, porque o léxico não corrobora.
- O teto e o retorno decrescente valem também para atos negativos (retorno 0,7). Insistir em insultar continua irritando, mas cada vez menos.

### 5.4 Causa e idempotência

- `caused_by` de toda entrada vinda de fala = `msg:<id do world_event phone.message.inbound ou voice.transcript>`. O prefixo `msg` passa por `lw_caused_by_ok`.
- `social_acts` (só acréscimo): `idempotency_key = 'msg:<id>:act:<n>'`, com `n` = posição do ato na lista normalizada (ordenada por ato e depois intensidade). Guarda falante, alvo, ato, intensidade proposta e aplicada, parser e a versão do léxico. Não guarda o texto.
- Efeito: `relationship_entries.idempotency_key = 'msg:<id>:act:<n>:eff:<subject>:<object>'`. Carma: `'msg:<id>:act:<n>:karma'`.
- Reprocessar o turno (o mesmo `inbound_event_id`, já único em `agent_decisions`) não grava nada de novo. Uma decisão recomposta (`replied_at` nulo, #51) **não reparseia**: os atos já estão gravados.

## 6. Compromissos tipados

### 6.1 Modelo

```
commitments (só acréscimo nos fatos; o status muda por commitment_events)
  id uuid, idempotency_key UNIQUE ('msg:<id>:act:<n>:commitment' | 'decision:<id>:commitment')
  creditor_ref text   -- 'citizen:<uuid>' (quem recebe a promessa)
  debtor_ref text     -- quem promete
  object jsonb        -- tipado, lista fechada (§6.2), validado por zod
  deadline_virtual timestamptz NOT NULL
  status 'open' | 'kept' | 'broken' | 'cancelled'
  caused_by text, created_virtual timestamptz
commitment_events (seq, commitment_id, status, verified_by text /* caused_by do evento verificador */, virtual_time)
```

### 6.2 Objetos verificáveis

| `object.kind` | Campos | Verificado por | Quebrado quando |
|---|---|---|---|
| `vote` | `bill_id`, `position` (`yes`/`no`/`abstain`) | voto registrado do devedor no projeto (F5) | voto diferente, ou prazo vencido sem voto |
| `appoint` | `office_code`, `appointee_ref` | nomeação registrada (F5) | outra nomeação para o cargo, ou prazo |
| `amend` | `bill_id`, `amendment_ref` | emenda apresentada (F5) | prazo |
| `pay` | `amount_cents`, `to_ref` | lançamento no ledger do devedor para o credor com valor ≥ o prometido | prazo |
| `meet` | `place_id`, `at_virtual`, `tolerance_min` | posição registrada do devedor no lugar, dentro da tolerância | prazo |
| `deliver_task` | `task_id` | tarefa `completed` | tarefa `failed` ou prazo |

- **Promessa sem objeto reconhecível** ("prometo te ajudar", "depois a gente vê") vira `ASK_CLARIFICATION` (intenção que já existe no ADR 0004), com a pergunta "Prometer o quê, exatamente, e até quando?". Nenhum compromisso é gravado. O mesmo vale para objeto sem prazo: o prazo padrão só existe para `meet` e `deliver_task` (o do próprio objeto).
- O NPC também promete: a decisão aceita do ADR 0004 com horário futuro (memória `commitment`, §9.2 de lá) gera um compromisso `meet` ou `deliver_task` com devedor NPC e credor jogador.

### 6.3 Verificação

- **Por evento:** cada `object.kind` tem um `CommitmentVerifier` registrado no `EventHandlerRegistry` para os eventos de domínio que o resolvem. Ele trava o compromisso e grava `commitment_events` com `verified_by` = causa do evento.
- **Por prazo:** um job da camada A do credor (ou do devedor, quando o credor é o jogador) olha `deadline_virtual ≤ t` e marca `broken` com `verified_by = 'deadline:<id>'`. Isso é idempotente pelo status.
- A verificação **nunca** usa a IA nem o texto da conversa.

### 6.4 Efeito

| Desfecho | No credor (se for NPC) sobre o devedor | Carma do devedor |
|---|---|---|
| `kept` | `trust` +8 e `affection` +3, com o multiplicador de `loyalty` | +2 |
| `broken` | `trust` −12 e `anger` +10 (que alimenta o rancor), com o multiplicador de `loyalty` | −4 |
| `cancelled` (as duas partes desistiram, ou o objeto deixou de existir: projeto arquivado, cargo extinto) | nada | 0 |

A memória `commitment` do credor é arquivada no desfecho, e uma memória `episodic` registra o resultado ("Ele cumpriu o que prometeu", por template).

## 7. Carma e reputação

### 7.1 Carma (interno)

```
karma_entries (só acréscimo): seq, idempotency_key UNIQUE, actor_ref, kind, weight int, caused_by, virtual_time, rules_version
```

- O peso vem das tabelas §5.1 e §6.4 e de eventos futuros (propina descoberta, prisão sem base, crime registrado).
- `karma(actor, t)` é a soma com meia-vida longa (`LW_KARMA_HALFLIFE_D`, padrão 365 dias). Vale para o jogador e para NPCs.
- **Nenhuma regra que decide como um terceiro trata o ator lê `karma`.** Ele só é lido por:
  1. o gerador de fatos noticiáveis (§7.3);
  2. a auditoria e o painel admin (mascarado, §9).

### 7.2 Reputação conhecida (o que pesa no outro)

```
known_reputation(observer, actor, t) =
    Σ sobre as memórias do observer com subject_ref = actor e moral_weight ≠ 0:
        moral_weight × confidence × 2^(−(t − virtual_time) / LW_REP_HALFLIFE_D)
  + trust e affection do par observer → actor (§4), se existir
```

- `moral_weight` é uma coluna nova em `memories` (smallint, padrão 0), preenchida só por template do motor, quando a memória registra um ato com peso de carma.
- A **fonte** é a da própria memória: `witnessed` (viu), `told_by`/`rumor` (contaram, com `confidence` menor que 1) ou `public` (notícia).
- **Estranho sem memória do ator:** reputação 0, tratamento neutro. Um estranho **não sabe** o carma de ninguém.
- **Reconhecimento:** figura pública (o governador, titulares de cargo) tem fatos `public:` que chegam às coortes e aos individualizados da região pela notícia. Um anônimo só é reconhecido por quem já tem memória dele.
- **Quem lê:** preços e favores (economia, F4), votos e aprovação (F5, pela informação que chegou a cada coorte) e a justiça (F5: indício vem de memória com fonte, nunca do carma). Todos usam `known_reputation`.

### 7.3 Do carma à notícia

- Um ato com peso de carma de módulo ≥ `LW_KARMA_NEWS_MIN` (padrão 5) **e** com testemunha (memória `witnessed` de algum NPC) ou rastro público vira candidato a fato noticiável.
- Exemplos de rastro público: propina descoberta no ledger por investigação, ou `pressure_arrest` denunciado pelo policial pressionado, que é quem tem a memória.
- A publicação (quem fica sabendo, com que atraso) é do ADR de notícias e reputação da Fase 4 ou 5. Este ADR só define que **sem testemunha ou rastro não há notícia**: carma escondido continua escondido.

## 8. Integração com o worker de turno (#51)

### 8.1 Onde entra

| Fase do `AgentService.decide` | O que muda |
|---|---|
| 1ª transação, `route` | nada |
| 2ª, `prepareContext` | O contexto ganha `relationship` com as **faixas** do NPC sobre o falante (§8.2), calculadas em `ctx.virtualTime` do turno. Nunca números, e nunca de outro par. |
| Parse (fora de transação) | `ParsedTurn.social_acts` (LLM com esquema estendido, ou léxico). A corroboração pelo léxico roda sempre, também quando o LLM respondeu. |
| 3ª, `commit` | Depois do `Validator` e antes de gravar a decisão, `SocialActRules.apply` grava, na mesma transação e na ordem: `social_acts` → `relationship_entries`/estado → `karma_entries` → `commitments` → memórias. Em seguida calcula as faixas **depois** dos atos e as grava em `agent_decisions.reply_facts.tone`. |
| `deliverReply` | Compõe a partir da decisão gravada, com `reply_facts.tone`. Não recalcula nada, então recompor depois de um reinício dá o mesmo tom. |

- **Travas no commit:** a trava do NPC do turno (advisory do #51) → as linhas de `relationship_state` em ordem de `(subject_id, object_id)` → o compromisso. Os verificadores de evento (§6.3) usam a mesma ordem: sujeito NPC primeiro.
- **Validator:** ganha uma regra opcional e determinística, `R-REL-01`: com `anger` na faixa `furious`, o NPC recusa pedidos não urgentes (motivo `upset`). Não há outra mudança no ADR 0004.

### 8.2 Faixas (o que o tom lê)

| Eixo | Faixas (limites em pontos) |
|---|---|
| `affection` | `hostile` < −40 ≤ `cold` < −10 ≤ `neutral` < 20 ≤ `warm` < 60 ≤ `close` |
| `trust` | `distrust` < −30 ≤ `wary` < −5 ≤ `neutral` < 25 ≤ `trusting` |
| `anger` | `calm` < 15 ≤ `irritated` < 50 ≤ `furious` |
| `grudge` | `none` < 20 ≤ `resentful` < 60 ≤ `bitter` |

- **Templates:** cada template de resposta ganha variantes por `anger` e `affection` (por exemplo uma recusa seca para `furious`, um aceite caloroso para `close`).
- **LLM:** o compositor recebe só `tone = { affection: 'warm', anger: 'calm', ... }`. O `ReplyGuard` continua conferindo que o texto não contradiz a decisão. Um texto que cite número, "carma" ou estado interno é rejeitado, e o template é usado no lugar.

## 9. Privacidade

- **`/metrics`:** só contadores globais sem rótulo de pessoa: `social_acts_total{act, parser}`, `relationship_entries_total{kind}`, `commitments_total{status}`, `relationship_prunes_total`, `relationship_drift_total`. Nenhum valor de eixo, carma, par, `citizen_id`, nome ou texto.
- **Logs:** só ids técnicos (`decision_id`, `seq`, `commitment_id`) e contagens. Nunca deltas, faixas, ato por pessoa, texto da mensagem ou carma. Erros usam o `errorFingerprint` do #51.
- **Painel admin (#38):** as telas de relação, compromisso e carma mostram pares e atores **mascarados** (o mesmo mascaramento do cidadão). Revelar um par é a ação `relationship.reveal` em `admin_actions`, com motivo e tempo, igual à revelação de cidadão. Editar valores não existe: correção só por entrada compensatória com causa `admin:` e registro.
- **IA:** nenhum valor numérico, carma ou estado de outro par vai ao LLM. Só as faixas do NPC do turno sobre o falante.
- **Um único jogador** não relaxa nada disso (revisão do #54).

## 10. Configuração

| Env | Padrão | Efeito |
|---|---|---|
| `LW_REL_ENABLED` | `true` | desligado: atos são classificados e gravados em `social_acts`, mas sem efeito; o tom fica `neutral` |
| `LW_REL_TEMPERAMENT_VERSION` | `1` | versão da derivação (§3.2) |
| `LW_REL_ANGER_HALFLIFE_H` | `12` | §3.3 |
| `LW_REL_GRUDGE_HALFLIFE_D` | `30` | §3.3 |
| `LW_REL_AFFECTION_HALFLIFE_D` | `60` | §3.3 |
| `LW_REL_TRUST_HALFLIFE_D` | `90` | §3.3 |
| `LW_REL_ACT_WINDOW_H` | `24` | janela do retorno decrescente (§5.3) |
| `LW_REL_REPEAT_FACTOR_POS` / `_NEG` | `0.5` / `0.7` | §5.3 |
| `LW_REL_POSITIVE_CAP` | `10` | teto de afeto positivo por par e janela |
| `LW_REL_MAX_PAIRS_PER_SUBJECT` | `200` | §4.6 |
| `LW_REL_PRUNE_AFTER_D` / `LW_REL_PRUNE_EPSILON` | `180` / `2` | §4.6 |
| `LW_KARMA_HALFLIFE_D` | `365` | §7.1 |
| `LW_REP_HALFLIFE_D` | `120` | §7.2 |
| `LW_KARMA_NEWS_MIN` | `5` | §7.3 |

Mudar uma meia-vida ou fator muda o resultado do replay. Por isso a configuração efetiva entra no `rules_version` (hash da configuração gravado numa tabela de versões, como as curvas versionadas da Fase 5).

## 11. Migração 0028 (resumo)

- `relationship_entries` e `karma_entries`, só de acréscimo (trigger que proíbe UPDATE e DELETE), com `idempotency_key UNIQUE` e `caused_by` validado por `lw_caused_by_ok`.
- `relationship_state` (cache), com PK `(subject_id, object_id)` e índice por `(subject_id, last_interaction_virtual)` para a poda.
- `social_acts`, com chave `msg:<id>:act:<n>` e índice `(speaker_id, target_id, act, applied_virtual)` para a janela.
- `commitments` e `commitment_events`, com índice `(deadline_virtual) WHERE status = 'open'`.
- `memories.moral_weight smallint NOT NULL DEFAULT 0`.
- `rel_rules_versions (version, config_hash, created_at)`.
- `admin_actions`: ação `relationship.reveal` no CHECK, se ele existir.
- A migração não insere nem altera NPC (regra 7 não se aplica) e é independente da ordem relativa às demais.

## 12. Testes de aceite (Given / When / Then)

| Id | Dado | Quando | Então |
|---|---|---|---|
| REL-01 | um NPC individualizado | rebaixa e re-promove | os cinco traços são iguais aos de antes (mesma função do `citizen_id`) |
| REL-02 | dois NPCs com `temper` 10 e 90 | o mesmo `insult` de intensidade 2 | o explosivo fica com mais raiva, e a raiva dele cai mais rápido em horas virtuais |
| REL-03 | raiva 60 no instante t0 | lê em t0 + 1 meia-vida, por `ctx.virtualTime` | 30 (±1 milésimo), sem gravar nada; o `world_clock` adiantado não muda o valor |
| REL-04 | `rancoroso` × `esquece rápido` | três insultos e 30 dias virtuais | o rancoroso ainda tem rancor `resentful`; o outro, `none` |
| REL-05 | uma mensagem com `insult` | o turno é reprocessado (mesmo `inbound_event_id`) e a resposta é recomposta depois de um reinício | uma entrada só; mesmo tom |
| REL-06 | "obrigado" ×20 na mesma janela | os turnos rodam | afeto total ≤ `LW_REL_POSITIVE_CAP`; o 2º vale metade do 1º |
| REL-07 | o LLM propõe `praise` com intensidade 3 num texto que o léxico não reconhece | commit | intensidade aplicada 1 |
| REL-08 | IA desligada | "seu idiota" | `insult` pelo léxico, mesmo efeito do caminho do LLM com corroboração |
| REL-09 | `promise` "te pago 500 até sexta" | commit | compromisso `pay` com prazo; o pagamento no ledger antes do prazo → `kept`, `trust` sobe e carma +2 |
| REL-10 | `promise` "prometo te ajudar" | commit | `ASK_CLARIFICATION`; nenhum compromisso |
| REL-11 | compromisso `vote(bill, yes)` aberto | o devedor vota `no` | `broken`, `verified_by` = causa do voto, `trust` −12 × multiplicador |
| REL-12 | o jogador fez `threat` a um NPC A, sem testemunha | um estranho B trata o jogador | reputação conhecida de B = 0; o carma do jogador caiu, mas B não muda |
| REL-13 | o mesmo, com C testemunhando (memória `witnessed`) | C trata o jogador | C usa o peso da memória; B continua neutro |
| REL-14 | uma simulação de 30 dias com 100 NPCs e eventos sorteados por semente | duas execuções | estados idênticos; replay de todos os pares = cache; tempo do commit com atos ≤ 5 ms p95 a mais que sem atos |
| REL-15 | um par apagado há 200 dias | job de poda | entrada `prune`, cache removido; o replay a partir da `prune` dá o mesmo resultado |
| REL-16 | `/metrics` e logs de uma sessão com todos os atos | inspeção | nenhum id de cidadão, nome, valor, texto ou carma |
| REL-17 | admin abre a tela de relações | sem revelar / revelando | pares mascarados / ação `relationship.reveal` registrada |
| REL-18 | `pressure_arrest` ao policial NPC, sem testemunha além dele | o tick de notícias (F5) | só o policial sabe; notícia só se ele denunciar (fato `told_by`) |
| REL-19 | ato sobre terceiro ("o Zé roubou") | commit | nenhuma entrada sobre o Zé |
| REL-20 | dois turnos concorrentes de NPCs diferentes que gravam pares cruzados (A→jogador, B→jogador) e um verificador de compromisso | em paralelo | sem deadlock (ordem: NPC → pares em ordem → compromisso) |

## 13. Riscos

- **Calibragem:** os números das tabelas são de partida. O REL-14 e uma sessão manual com o Carlos ajustam os valores antes de ligar por padrão.
- **Léxico:** a classificação por regras em pt-BR erra ironia e gíria. Por isso a intensidade sem corroboração é 1, e o efeito de um erro é pequeno e esfria.
- **Retenção:** o livro só cresce. Arquivar entradas antes da `prune` fica para uma decisão de retenção, com a mesma política das memórias arquivadas.
- **Dependências da Fase 5:** `vote`, `appoint` e `amend` só verificam quando existirem projetos, votos e nomeações. Até lá, esses objetos são aceitos na classificação, mas o compromisso não é criado (vira `ASK_CLARIFICATION` com o motivo "isso ainda não existe").

## 14. Consequências

- O NPC lembra como foi tratado, de forma determinística e auditável, e o tom da conversa muda com isso sem a IA decidir nada.
- Promessas viram objetos verificáveis, base do lobby da Fase 5.
- O carma existe como contabilidade moral, mas o mundo só reage ao que sabe: segredos continuam segredos até alguém testemunhar ou investigar.
- Uma migração (0028) e um custo pequeno no commit do turno. Nenhum tick novo; a poda e os prazos rodam como jobs da camada A.
