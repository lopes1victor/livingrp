# ADR 0010 — Temperamento, relações e carma (F4-05, F4-06)

- Status: **proposto** (spike para F4-05 relações e F4-06 reputação; Fase 4). Só o ADR; a implementação vem num PR separado.
- Data: 2026-12-03 (revisado pela revisão do #60: confirmação determinística, ordem global de travas, override com entrada `rebase`, escala única da reputação, tom dentro da decisão)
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
5. **Uma taxonomia única** de atos, social e político (§5.1). A IA, ou o parser por regras, **só classifica** e propõe intensidade. A regra decide o efeito com teto por ato, retorno decrescente por par e janela, e **confirmação determinística** (léxico, padrão fixo ou pergunta de confirmação ao jogador). Sem confirmação, o ato fica só registrado, sem carma, compromisso nem notícia, e o objeto de todo ato político é conferido contra o mundo (§5.3).
6. `caused_by` = **`msg:<id do world_event>`**. Idempotência por mensagem (`msg:<id>:act:<n>`) e por efeito (`…:eff:<subject>:<object>`) (§5.4).
7. **Compromisso** é tipado: credor, devedor, objeto verificável de uma lista fechada, prazo, e verificação por eventos. Uma promessa sem objeto reconhecível vira `ASK_CLARIFICATION`, sem compromisso (§6).
8. **Carma** é um valor interno de cada ator. **Ninguém lê o carma de outro**: a regra que trata um terceiro lê a **reputação conhecida** pelo observador, montada só com o que ele sabe (memórias com fonte, notícia pública, reconhecimento) (§7).
9. O **tom** da resposta sai de **faixas** calculadas no commit, antes da composição, e gravadas dentro da própria decisão (`decision.reply_facts.tone`). O compositor (template ou LLM) só vê as faixas, nunca números, e o `ReplyGuard` continua valendo (§8).
11. **Travas:** par e compromisso entram na ordem global, logo depois dos cidadãos e antes de domicílio, contas e relógio. Verificadores de compromisso e efeitos de eventos econômicos rodam numa transação própria depois do COMMIT do evento (§8.3).
10. **Privacidade:** nenhum valor, ato, par ou texto aparece em `/metrics` ou em log, e `/metrics` não conta atos por tipo. O painel admin mostra pares mascarados, e a revelação é registrada em `admin_actions` (§9).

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
- **Depende do `citizen_id`, não da `LW_POP_SEED`.** O mesmo id tem o mesmo temperamento em qualquer mundo. Dois mundos gerados com a mesma semente só têm os mesmos temperamentos se a geração da população der os mesmos ids; a semente não entra na fórmula. Isso é de propósito: o temperamento acompanha a pessoa (re-promoção, migração), não a geração.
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

**Mudar o override depois que o NPC já tem entradas grava uma entrada `rebase` em cada par dele** (escolhida entre as duas opções da revisão):

- Na mesma transação da escrita do override (cidadão → pares do sujeito em ordem → `citizens.traits`), para cada par em que o NPC é sujeito, o motor aplica o esfriamento até `t` com os traços **antigos** e grava `relationship_entries(kind = 'rebase', deltas 0, params = { temperament: <traços novos>, hash })`. Daí em diante o esfriamento usa os traços novos.
- **Replay:** os parâmetros de esfriamento de cada trecho vêm da última `rebase` anterior (ou, sem nenhuma, da derivação ou do override vigente na primeira entrada, gravado no `params` da primeira entrada do par). O replay não lê `citizens.traits` atual, então dá o mesmo número antes e depois da mudança.
- Custo: no máximo `LW_REL_MAX_PAIRS_PER_SUBJECT` entradas por mudança, e a mudança é rara (seed e admin).
- **Por que não "só antes da primeira entrada":** o ajuste fino dos personagens escritos à mão vem justamente das sessões de jogo (REL-14 e a sessão manual com o Carlos), depois que eles já conversaram. Proibir a mudança obrigaria a apagar o livro ou recriar o mundo para calibrar, e o livro é só de acréscimo. A entrada `rebase` mantém o replay exato e deixa a mudança visível no livro, com causa `seed:` ou `admin:`.
- Os deltas do livro já são gravados multiplicados (§4.3), então a mudança não reescreve o efeito de atos antigos: muda só o esfriamento e o repouso da confiança dali para frente.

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
  kind text        -- ato (§5.1), 'commitment_kept' | 'commitment_broken', evento econômico (§4.4), 'prune', 'rebase'
  d_affection int, d_trust int, d_anger int, d_grudge int    -- deltas JÁ multiplicados
  params jsonb     -- só em 'prune' (resíduo), 'rebase' e na 1ª entrada do par (traços efetivos e hash, §3.4)
  applied_virtual timestamptz, caused_by text CHECK (lw_caused_by_ok), rules_version smallint,
  created_at timestamptz

relationship_state (cache; reconstruível)
  (subject_id, object_id) PK, affection int, trust int, anger int, grudge int,
  as_of_virtual timestamptz, last_seq bigint, interactions int, last_interaction_virtual timestamptz
```

- Escrever = travar a linha do estado do par (`FOR UPDATE`, criada vazia se não existir), aplicar o esfriamento até `t_aplic`, somar o delta, gravar a entrada e o estado na mesma transação, sempre na ordem global de travas (§8.3).
- **Replay:** `rebuildRelationship(subject, object)` dobra as entradas do par em ordem de `seq`, a partir da última `prune` (§4.6), com as regras da `rules_version` de cada entrada. O resultado tem de ser igual ao cache.
- **Conferência:** um job de conferência (fora do tick, como a reconciliação do ADR 0006) compara uma amostra de pares com o cache e emite o alerta `relationship.drift` (sem ids no texto do alerta, §9).

### 4.4 Fontes de eventos

Só eventos com fonte e só para o sujeito que **percebeu** o evento: é parte dele, testemunhou ou foi informado (ADR 0004 §1 item 5).

Os eventos econômicos e de tarefa abaixo **não** gravam o par dentro da transação que os produziu (folha, ledger, dívida, tarefa). Um consumidor (`RelationshipEventConsumer`) os lê depois do COMMIT, numa transação própria, com a ordem do §8.3. Assim nenhuma transação que segura contas do ledger trava um par.

| Evento | Sujeito → objeto | Efeito base | `caused_by` |
|---|---|---|---|
| Ato social classificado (§5) | NPC alvo da conversa → falante | tabela §5.1 | `msg:<id>` |
| Período de salário pago ou falho (C5) | NPC contratado → empregador | `trust` ±5, `affection` +2 / `anger` +5 | `contract:<id>:period:<n>` |
| Dívida paga ou calote (ADR 0008 §6) | credor → devedor | `trust` ±8, `affection` +3 / `anger` +10 | `debt:<id>:<paid\|defaulted>` (com o lançamento do ledger em `params.ledger_cause`) |
| Compromisso cumprido ou quebrado (§6) | credor → devedor | §6.4 | `commitment:<id>:<kept\|broken>` |
| Tarefa do NPC: jogador não apareceu (no-show) | NPC → jogador | `trust` −6, `anger` +4 | `task:<id>:failed` |
| Medida do governo que atinge os interesses do personagem político (lei em vigor, decreto, contingenciamento, veto; ADR 0011 Emenda 3) | personagem político → governador em exercício | `policy_benefit` `trust` +6, `affection` +4 / `policy_harm` `trust` −5, `anger` +10, proporcionais a |I|/1000 (nada abaixo de 100) | `fiscal:<id>`, `freeze:<id>` ou `bill:<id>:vetoed` (fonte `politics`) |

Fontes futuras (agressão física, presentes, testemunhas) entram como linhas novas desta tabela, sempre com a mesma assinatura.

**Um pagamento, um efeito.** Um mesmo lançamento do ledger pode quitar uma dívida (ADR 0008) e cumprir um compromisso `pay` (§6). Para o par não ganhar `trust` +8 duas vezes, os dois caminhos usam a mesma chave de efeito, derivada da causa do lançamento: `ledger:<causa do lançamento>:rel:<subject>:<object>`. O primeiro a gravar vence, e o segundo é no-op pela `UNIQUE`. Quando o lançamento cumpre um compromisso, o verificador do compromisso grava antes (ele roda no mesmo consumidor pós-COMMIT, primeiro), então o efeito registrado é o de `commitment_kept` e o carma +2 do §6.4; a quitação da dívida não soma nada ao par. Calote e compromisso quebrado seguem a mesma regra, com a causa do evento de calote.

**Mesma origem (revisão do #60):** a dívida (ADR 0008) e o compromisso `pay` são verificados a partir do **mesmo evento**: a entrada do ledger (`ledger_entries` com a causa do lançamento). O consumidor agrupa por essa causa e roda, na ordem, o verificador do compromisso e depois a quitação da dívida, na mesma transação; os dois derivam a chave de efeito da mesma causa, então o segundo nunca grava de novo. Nesta parte 1 (sem a dívida do ADR 0008 no main e sem compromissos), o consumidor só aplica período pago/falho e tarefa falha (`player_no_show`); a regra acima entra com a parte 2.

### 4.5 Quem tem estado

- Só NPC `population_tier = 'individual'` é sujeito. Um NPC agregado não ganha entradas novas: o efeito é descartado e conta só em métrica.
- No **rebaixamento**, o estado fica congelado (nada é apagado; ADR 0006 §8). Na **re-promoção**, o esfriamento preguiçoso cobre o tempo que passou.
- Na **morte** do sujeito, os pares ficam congelados. Na morte do objeto, o estado do sujeito sobre ele continua (luto e rancor existem), e a poda (§4.6) trata dele.

### 4.6 Custo, armazenamento e poda

- **Só pares com interação** têm linha. Não há matriz N×N.
- Ordem de grandeza no MVP (cerca de 100 individualizados): domicílio, colegas e o jogador dão de 10 a 30 pares por NPC, uns 3 mil pares. As entradas são uma por ato ou evento, com dezenas a centenas por dia virtual.
- **Estimativa para 1.000 individualizados** (linha de estado ~200 B, entrada ~250 B com índices):

  | Grandeza | Caso típico | Pior caso |
  |---|---|---|
  | Linhas de `relationship_state` | 10 a 30 mil (2 a 6 MB) | 200 mil, com todos no teto de 200 pares (~40 MB) |
  | Entradas por dia virtual | 1 a 2 mil (~0,5 MB/dia) | — |
  | Livro por ano virtual | ~180 MB | — |

  O cache cabe com folga. O livro é o que cresce, então o arquivamento das entradas anteriores à última `prune` (§13) deixa de ser "um dia" e passa a ser condição para ligar o F4-05 com mais de 300 individualizados.
- **Teto por sujeito:** `LW_REL_MAX_PAIRS_PER_SUBJECT` (padrão 200). Acima disso, a próxima escrita poda primeiro o par mais "apagado" (menor `max |v − repouso|` entre os quatro eixos, sem compromisso aberto; empate pelo `last_interaction_virtual` mais antigo e depois pelo `object_id`).
- **Resíduo da poda forçada: retomado, não descartado.** A entrada `prune` grava em `params` os quatro valores no instante da poda. Se o par voltar a ter interação, o estado é reconstruído a partir dela: o resíduo é o `v0` e continua esfriando pelo tempo que passou. Na poda normal o resíduo é menor que `LW_REL_PRUNE_EPSILON` e na prática some; na forçada pode ser um rancor grande, e ele não é apagado só porque o NPC conheceu gente demais.
- **Poda:** um par com os quatro eixos a menos de `LW_REL_PRUNE_EPSILON` (padrão 2 pontos) do repouso no instante da poda, sem compromisso aberto e sem interação há `LW_REL_PRUNE_AFTER_D` dias virtuais (padrão 180), recebe uma entrada `prune` com o resíduo e perde a linha do cache. O replay começa na última `prune`, a partir do resíduo.
- A poda é um job da camada A do sujeito (ADR 0007), com teto de 50 pares por job, que trava o cidadão sujeito e depois os pares em ordem de `(subject_id, object_id)`. Ela nunca roda no tick.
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
| `offer_bribe` | `trust` −4 se recusada | — | −5 | proposta; se aceita, transferência no ledger com causa própria e rastro (#54). Só existe com alvo que exerce função pública e contrapartida de ofício (§5.3) |
| `pressure_arrest` | `anger` +6 no policial, `trust` −6 | 3 | −6 | ato político (ADR 0009 §3.7); **só vale com alvo policial**; escândalo só se alguém souber (§7.3) |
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
- **Padrões fixos** (`social_patterns_v1`, versionado com o léxico): expressões estruturais com lacunas tipadas para os atos com objeto, por exemplo "te pago `<valor>` até `<dia>`", "voto `<sim|não>` no projeto `<n>`", "te nomeio `<cargo>`", "toma `<valor>` pra `<ato de ofício>`", "prende `<pessoa>` sem mandado". Uma lacuna só é preenchida pelo léxico numérico (valores por extenso ou em dígitos), pelo léxico de datas relativas e pelos nomes que já estão no contexto do turno (cargos, projetos, lugares e pessoas conhecidas).
- A classificação **nunca** traz valor de eixo, alvo diferente do NPC da conversa nem efeito: só tipo, intensidade e, para `promise`/`offer_*`/`pressure_arrest`, o rascunho do objeto.

### 5.3 Da proposta ao efeito (regra, sem IA)

**Confirmação determinística.** Todo ato proposto pela IA precisa ser confirmado por uma de três vias, todas sem IA:

| Via | Vale para | Como |
|---|---|---|
| Léxico | `insult`, `praise`, `thanks`, `apology`, `threat` | o léxico acha o mesmo ato na mesma mensagem |
| Padrão fixo | `promise`, `offer_*`, `ask_support`, `pressure_arrest` | um padrão do `social_patterns_v1` casa, e o objeto que ele extrai é igual ao rascunho da IA (mesmo tipo, mesmo valor, mesmo alvo) |
| Pergunta de confirmação | os atos com objeto, quando só a IA os viu | a decisão vira `ASK_CLARIFICATION` com uma pergunta fechada montada por template a partir do objeto resolvido ("Você está me oferecendo R$ 500 para eu votar sim no projeto 12?"). Uma resposta afirmativa pelo léxico ("sim", "isso", "exato") na próxima mensagem do jogador **ao mesmo NPC** confirma; qualquer outra coisa descarta. O ato confirmado é gravado com `caused_by` = a mensagem da confirmação e `confirms_act_id` = o ato original. Detalhes da pendência abaixo. |

**Onde fica a pergunta pendente (revisão do #60).** A pendência é a própria linha do ato em `social_acts`, com `status = 'awaiting_confirmation'` (não há tabela nem estado em memória). A resposta grava uma linha **nova** com `confirms_act_id` = a pendente (`UNIQUE`: uma pendência só tem uma resposta), e a linha original nunca muda (só acréscimo).
- **Janela:** conta só as mensagens `phone.message.inbound` do **mesmo jogador** (`from_citizenid`) para o **mesmo NPC** (`to_number`), em `ingest_seq` depois da mensagem que criou a pendência, até `LW_REL_CONFIRM_WINDOW_MSGS` (padrão 1, contando a resposta). Mensagens do jogador a outros NPCs não contam nem confirmam.
- **Uma pergunta por mensagem:** se a mensagem tem mais de um ato com objeto que só a IA viu, pergunta-se só sobre o **primeiro na ordem normalizada** (por ato, depois intensidade decrescente). Os outros ficam registrados com motivo `not_asked` e o "sim" não os confirma (REL-23/REL-24).
- **Expiração (parte 2, revisão do #68):** além da janela de mensagens, a pendência vale só por `LW_REL_CONFIRM_WINDOW_H` horas virtuais (padrão 24) a partir do ato pendente. Um "sim" depois disso não confirma nada.
- **Oferta viva do mesmo NPC (ADR 0004 §4.6):** enquanto houver oferta (`CONFIRM_OFFER`) viva **deste NPC para este jogador**, o "sim" é da oferta: a pendência social nem é lida, e a mensagem não abre pergunta social nova (os atos com objeto que só a IA viu ficam registrados com o motivo `offer_pending`). Oferta de outro NPC não interfere. O snapshot do turno traz `pending_offers` (a oferta mais recente gravada, migração 0037).
- **Desligado:** com `LW_REL_ENABLED=false` o motor nunca pergunta (nem a pergunta fechada, nem "Prometer o quê?"); os atos ficam registrados com o motivo `disabled`.
- **Nome na pergunta:** a pergunta de `pressure_arrest` usa o primeiro nome como o mundo o escreve ("Zé"), não a forma normalizada do rascunho.
- **R-REL-02 de novo no "sim":** o objeto é conferido outra vez contra o mundo **do turno do "sim"** (o alvo pode ter deixado o cargo, o projeto pode ter saído de votação) e o teto diário de `pressure_arrest` é checado de novo. Se não confere, a resposta grava a linha só registrada, com o motivo, e sem carma.

**Sem confirmação, o ato fica só registrado:** uma linha em `social_acts` com `confirmed = false` e intensidade aplicada 0 para carma, compromisso e notícia. Os atos puramente sociais (léxico) sem corroboração ainda mexem no par com intensidade 1 (o erro é pequeno e esfria); os atos com objeto não mexem em nada.

**O objeto é conferido contra o mundo** pelo `Validator` (regra nova `R-REL-02`), antes de qualquer efeito. Se não confere, o ato fica só registrado, mesmo confirmado:

| Objeto | Confere quando |
|---|---|
| `vote`, `amend` | o projeto existe e está em votação (ou aberto a emendas) |
| `appoint` | o cargo existe e o jogador tem poder de nomear para ele |
| `pay` | `to_ref` é uma das partes da conversa, e o valor é o mesmo que o léxico numérico extraiu do texto |
| `meet` | o lugar é conhecido no contexto e o horário é futuro |
| `deliver_task` | a tarefa existe e o devedor é o responsável |
| `offer_bribe` | há valor (léxico numérico), **o alvo exerce função pública com poder de decisão** (policial, servidor, parlamentar, juiz, pela ocupação vigente) **e** há contrapartida de ofício resolvida (um voto, uma prisão, uma multa, uma nomeação) |
| `pressure_arrest` | **o alvo é policial** (ocupação vigente da polícia, ADR 0009) e a pessoa a prender é um cidadão resolvido no contexto |

**Função pública pelo título (até o ADR 0009 entrar):** a ocupação vigente é comparada com uma **lista fechada** de títulos inteiros, depois de normalizar acentos e espaços. Polícia: policial (militar, civil, federal, rodoviário, penal), delegado(a), investigador(a) de polícia, agente/escrivão de polícia, guarda municipal/civil e as patentes "da PM". Função pública: juiz(a), desembargador(a), promotor(a), vereador(a), deputado(a), senador(a), prefeito(a), governador(a), secretário(a) municipal/estadual, ministro(a), fiscal da prefeitura/de obras/de tributos/da receita/sanitário, auditor(a) fiscal, servidor(a) público(a), chefe de gabinete. "Agente", "cabo", "soldado", "guarda" ou "fiscal" soltos não contam ("agente de viagens", "cabo eleitoral", "guarda-volumes", "fiscal de loja"). Com o ADR 0009, a lista vira os códigos de ocupação.

**Falso positivo de propina:** dinheiro sem função pública no alvo ou sem contrapartida de ofício **não é propina**. "Fica com o troco, valeu" para o garçom é `thanks` (e uma gorjeta, se houver lançamento); pagar o preço de um serviço da tabela do ADR 0008 é compra. Nenhum dos dois gera carma. A mesma frase "toma 50 pra você" vira `offer_bribe` só quando o alvo é o guarda e a mensagem (ou a confirmação) traz a contrapartida ("…e esquece a multa").

Com o ato confirmado e o objeto conferido:

```
intensidade_aplicada = min(proposta, teto_do_ato, corroboração)
  corroboração = 3 se o léxico ou o padrão fixo achou o mesmo ato; senão 1
                  (a IA sozinha nunca passa de intensidade 1)
carma, compromisso e candidato a notícia: só com confirmed = true e objeto conferido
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
- `social_acts` (só acréscimo): `idempotency_key = 'msg:<id>:act:<n>'`, com `n` = posição do ato na lista normalizada (ordenada por ato e depois intensidade). Guarda falante, alvo, ato, intensidade proposta e aplicada, `confirmed` e a via (`lexicon` | `pattern` | `question` | nula), o motivo quando o objeto não confere, parser e a versão do léxico. Não guarda o texto.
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

- **Implementado na parte 2:** `pay` (lançamento no ledger do devedor para o credor, ou cobrança Qbox `charge_player` confirmada do devedor, com valor ≥ o prometido, entre a promessa e o prazo), `deliver_task` (transição `completed`/`failed` da tarefa, em tempo virtual) e `vote` (`verifyVote`, chamado pelo registro de voto da F5). `appoint` e `amend` aceitam o compromisso e só quebram por prazo até a F5 ter o evento. **`meet` fica de fora** até existir o verificador de posição: a promessa `meet` confirmada não cria compromisso.
- **Prazo:** o do objeto (`today`, dia da semana, `end_of_week`, fim do dia em UTC; o mesmo dia conta como hoje) ou, sem prazo no objeto, `LW_COMMITMENT_DEFAULT_DEADLINE_H` (padrão 72 h virtuais).
- **Promessa sem objeto reconhecível** ("prometo te ajudar", "depois a gente vê") vira `ASK_CLARIFICATION` (intenção que já existe no ADR 0004), com a pergunta "Prometer o quê, exatamente, e até quando?". Nenhum compromisso é gravado. O mesmo vale para objeto sem prazo: o prazo padrão só existe para `meet` e `deliver_task` (o do próprio objeto).
- O NPC também promete: a decisão aceita do ADR 0004 com horário futuro (memória `commitment`, §9.2 de lá) gera um compromisso `meet` ou `deliver_task` com devedor NPC e credor jogador.

### 6.3 Verificação

- **Por evento, depois do COMMIT:** cada `object.kind` tem um `CommitmentVerifier` para os eventos de domínio que o resolvem (lançamento no ledger, voto, nomeação, posição, tarefa). O handler do evento **não** verifica dentro da própria transação (o do ledger segura contas; verificar ali criaria o ciclo conta → compromisso × compromisso → conta). Ele só enfileira o evento. O verificador roda numa transação própria depois do COMMIT, no `RelationshipEventConsumer` (§4.4), trava na ordem do §8.3 (cidadão credor, par credor → devedor, compromisso) e grava `commitment_events` com `verified_by` = causa do evento. A chave do enfileiramento é a causa do evento, então reentrega não duplica.
- **Por prazo:** um job da camada A do credor (ou do devedor, quando o credor é o jogador) olha `deadline_virtual ≤ t` e marca `broken` com `verified_by = 'deadline:<id>'`. Isso é idempotente pelo status. Quando trata vários compromissos, o job trava os cidadãos por id, depois os pares em ordem de `(subject_id, object_id)` e depois os compromissos por id.
- A verificação **nunca** usa a IA nem o texto da conversa.
- **Tempo virtual (revisão do #68):** o consumidor lê tarefas por `task_transitions.virtual_time` (índice da 0031), não por `tasks.finished_at` (hora real). A ordem em cada passada é: pagamentos, tarefas, prazo, para um pagamento feito antes do prazo nunca perder para o job de prazo. Um compromisso por transação, travando credor → par → compromisso (§8.3).
- **Um pagamento, um efeito:** a entrada `commitment_kept` de um `pay` usa a chave `ledger:<tx>:rel:<credor>:<devedor>` (§4.4). **Um lançamento resolve no máximo um compromisso `pay`**: o verificador ignora lançamentos que já aparecem em `commitment_events.verified_by`, e um índice único parcial da 0031 garante isso no banco. Dois compromissos de R$ 500 e um pagamento de R$ 500: só um fica `kept`. A escolha é gulosa: o compromisso de prazo mais curto leva o lançamento elegível mais antigo, e o verificador repete a busca até não haver progresso, antes do job de prazo. Com dois pagamentos válidos antes do prazo, os dois compromissos ficam `kept`. Se outro processo já usou o lançamento (violação do índice), a resolução é um no-op.
- **Dívida no par (pendente):** a dívida do ADR 0008 já está no `main` (0023), mas é com fornecedor abstrato (`sinkToWorld`) e ainda não grava no par. O efeito de dívida paga ou calote no par, e o REL-30, ficam para um follow-up registrado no BACKLOG; o REL-30 é um teste pulado até lá.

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

- O peso vem das tabelas §5.1 e §6.4 e de eventos futuros (propina descoberta, prisão sem base, crime registrado). Ato de fala só gera carma com `confirmed = true` e objeto conferido (§5.3).
- `karma(actor, t)` é a soma com meia-vida longa (`LW_KARMA_HALFLIFE_D`, padrão 365 dias). Vale para o jogador e para NPCs.
- **Nenhuma regra que decide como um terceiro trata o ator lê `karma`.** Ele só é lido por:
  1. o gerador de fatos noticiáveis (§7.3);
  2. a auditoria e o painel admin (mascarado, §9).

### 7.2 Reputação conhecida (o que pesa no outro)

**Escala única: −100..100**, a mesma dos eixos do par (§4.1), com as faixas `hated` < −50 ≤ `bad` < −15 ≤ `neutral` < 15 ≤ `good` < 50 ≤ `admired`. Os consumidores leem a faixa, nunca o número.

```
M(observer, actor, t) = clamp( LW_REP_MEMORY_SCALE ×
      Σ sobre as memórias do observer com subject_ref = actor, moral_weight ≠ 0
        e caused_by SEM entrada no par observer → actor:
          moral_weight × confidence × 2^(−(t − virtual_time) / LW_REP_HALFLIFE_D),
    −100, 100)
P(observer, actor, t) = (trust + affection) / 2 do par observer → actor (§4), esfriado até t

known_reputation =
    sem par:  M
    com par:  clamp( LW_REP_PAIR_WEIGHT × P + (1 − LW_REP_PAIR_WEIGHT) × M, −100, 100 )
```

- `moral_weight` é uma coluna nova em `memories` (smallint, padrão 0, na unidade do carma: −6..+2 hoje), preenchida só por template do motor, quando a memória registra um ato com peso de carma. `LW_REP_MEMORY_SCALE` (padrão 10) converte uma unidade de carma em 10 pontos da escala; `LW_REP_PAIR_WEIGHT` padrão 0,6.
- **Sem contagem dupla:** quem já tem par com o ator usa o par (o que o ator fez **a ele**) mais só as memórias de atos **contra terceiros**. Uma memória cujo `caused_by` já produziu entrada no par observer → actor fica fora de `M`, porque o efeito dela já está no par. Exemplo: o jogador insultou o NPC A (entra no par de A) e ameaçou B na frente de A (memória `witnessed` em A, sem entrada no par de A sobre o jogador): A usa o par mais a ameaça.
- A **fonte** é a da própria memória: `witnessed` (viu), `told_by`/`rumor` (contaram, com `confidence` menor que 1) ou `public` (notícia).
- **Estranho sem memória do ator:** reputação 0, tratamento neutro. Um estranho **não sabe** o carma de ninguém.
- **Reconhecimento:** figura pública (o governador, titulares de cargo) tem fatos `public:` que chegam às coortes e aos individualizados da região pela notícia. Um anônimo só é reconhecido por quem já tem memória dele.
- **Quem lê:** preços e favores (economia, F4), votos e aprovação (F5, pela informação que chegou a cada coorte) e a justiça (F5: indício vem de memória com fonte, nunca do carma). Todos usam `known_reputation`.
- **Implementação (parte 2):** `knownReputation(observer, actor, t)` em `src/domain/relations/reputation.ts` devolve só a faixa; `reputationScore` (o número) existe para o motor e os testes. Nenhum dos dois lê `karma_entries` (teste de arquitetura). A memória de desfecho de compromisso usa `caused_by = commitment:<id>`, a mesma causa da entrada no par do credor, então ela não conta duas vezes.
- **Coortes da F5 nunca leem o carma.** O voto e a aprovação de uma coorte agregada (que não tem memórias individuais) leem só os fatos `public:` que chegaram àquela coorte pelo caminho de notícias, com o mesmo `moral_weight` e a mesma escala. Um teste de arquitetura (REL-27) falha se algum módulo da F5 importar o leitor de `karma_entries`.

### 7.3 Do carma à notícia

- Um ato **confirmado** (§5.3) com peso de carma de módulo ≥ `LW_KARMA_NEWS_MIN` (padrão 5) **e** com testemunha (memória `witnessed` de algum NPC) ou rastro público vira candidato a fato noticiável.
- Exemplos de rastro público: propina descoberta no ledger por investigação, ou `pressure_arrest` denunciado pelo policial pressionado, que é quem tem a memória.
- A publicação (quem fica sabendo, com que atraso) é do ADR de notícias e reputação da Fase 4 ou 5. Este ADR só define que **sem testemunha ou rastro não há notícia**: carma escondido continua escondido.

## 8. Integração com o worker de turno (#51)

### 8.1 Onde entra

| Fase do `AgentService.decide` | O que muda |
|---|---|
| 1ª transação, `route` | nada |
| 2ª, `prepareContext` | O contexto ganha `relationship` com as **faixas** do NPC sobre o falante (§8.2), calculadas em `ctx.virtualTime` do turno. Nunca números, e nunca de outro par. |
| Parse (fora de transação) | `ParsedTurn.social_acts` (LLM com esquema estendido, ou léxico). A corroboração pelo léxico roda sempre, também quando o LLM respondeu. |
| 3ª, `commit` | Depois do `Validator` (com `R-REL-02`, §5.3) e antes de gravar a decisão, `SocialActRules.apply` grava, na mesma transação e na ordem: `social_acts` → `relationship_entries`/estado → `karma_entries` → `commitments` → memórias. Em seguida calcula as faixas **depois** dos atos e as põe em `decision.reply_facts.tone`, **dentro** do jsonb da decisão. Só então rodam `selectReply` e `assertSendable` (a checagem da resposta antes do INSERT em `DecisionCommitter.ts`), já com o tom, e a decisão é inserida. |
| `deliverReply` | Recompõe com `selectReply(row.decision, …)`, como hoje, e o tom já está em `row.decision.reply_facts.tone`. Não recalcula nada, então recompor depois de um reinício dá o mesmo tom, e o texto checado antes do INSERT é o mesmo que sai na entrega. |

- **Travas no commit:** a ordem global do §8.3.
- **Validator:** ganha uma regra opcional e determinística, `R-REL-01`: com `anger` na faixa `furious`, o NPC recusa pedidos não urgentes (motivo `upset`). A outra regra nova é `R-REL-02` (objeto do ato conferido contra o mundo, §5.3); fora as duas, nada muda no ADR 0004.

### 8.2 Faixas (o que o tom lê)

| Eixo | Faixas (limites em pontos) |
|---|---|
| `affection` | `hostile` < −40 ≤ `cold` < −10 ≤ `neutral` < 20 ≤ `warm` < 60 ≤ `close` |
| `trust` | `distrust` < −30 ≤ `wary` < −5 ≤ `neutral` < 25 ≤ `trusting` |
| `anger` | `calm` < 15 ≤ `irritated` < 50 ≤ `furious` |
| `grudge` | `none` < 20 ≤ `resentful` < 60 ≤ `bitter` |

- **Templates:** cada template de resposta ganha variantes por `anger` e `affection` (por exemplo uma recusa seca para `furious`, um aceite caloroso para `close`).
- **LLM:** o compositor recebe só `decision.reply_facts.tone = { affection: 'warm', anger: 'calm', ... }`. O `ReplyGuard` continua conferindo que o texto não contradiz a decisão. Um texto que cite número, "carma" ou estado interno é rejeitado, e o template é usado no lugar.

### 8.3 Ordem global de travas

Par e compromisso entram na ordem única que o ADR 0008 §5.3 e o ADR 0009 já usam, **logo depois dos cidadãos**:

1. (externas, quando existem) a advisory do turno do NPC (#51); operação → tentativa (ADR 0009);
2. **cidadãos**, `FOR UPDATE` em ordem de `id`;
3. **pares** (`relationship_state`), em ordem de `(subject_id, object_id)`;
4. **compromissos**, em ordem de `id`;
5. o resto das ordens existentes, sem mudança: tarefas e região (ADR 0009); domicílio, **contas do ledger** em ordem de `id` e `place` (ADR 0008);
6. **relógio**, no COMMIT.

Regras que saem daí:

- **Nenhuma transação que já segura contas do ledger, tarefa, domicílio ou região trava par ou compromisso.** Folha (C5), dívida, calote, lançamento e tarefa só enfileiram o evento; o `RelationshipEventConsumer` aplica o efeito no par e roda os verificadores de compromisso numa transação própria, depois do COMMIT do evento (§4.4, §6.3).
- **Escritas em lote** (o consumidor quando drena vários eventos, o job de prazo, a poda, o `rebase` do §3.4) travam primeiro todos os cidadãos envolvidos por `id`, depois todos os pares em ordem de `(subject_id, object_id)`, depois os compromissos por `id`. Nunca travam um par, depois um cidadão.
- O turno trava o cidadão do NPC (sujeito) antes do par. O objeto do par (o jogador ou outro NPC) **não** é travado: o par só é escrito com o sujeito travado.

## 9. Privacidade

- **`/metrics`:** só contadores globais sem rótulo de pessoa **nem de tipo de ato**. Desde a parte 2 (revisão do #68), por **janela** de tempo real (`window_s`), lidos pelos índices BRIN da 0031, sem `count(*)` sobre tabelas que só crescem: `social_acts_window{parser, confirmed}`, `relationship_entries_window{source}` (`speech` | `economy` | `task` | `commitment` | `prune` | `rebase`), `commitment_outcomes_window{status}`, `relationship_prunes_window{forced}`, `relationship_drift_window`; `commitments_open` (índice parcial); e os totais aproximados `social_acts_total_approx`/`relationship_entries_total_approx` (o maior `id`/`seq`, sem varrer a tabela). Com um único jogador, uma contagem por tipo de ato ("`offer_bribe` = 1") já diz o que ele fez, por isso o tipo não vira rótulo. Nenhum valor de eixo, carma, par, `citizen_id`, nome ou texto.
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
| `LW_REP_MEMORY_SCALE` | `10` | pontos da escala por unidade de carma (§7.2) |
| `LW_REP_PAIR_WEIGHT` | `0.6` | peso do par na reputação conhecida (§7.2) |
| `LW_REL_CONFIRM_WINDOW_MSGS` | `1` | quantas mensagens do jogador a pergunta de confirmação espera (§5.3) |
| `LW_REL_CONFIRM_WINDOW_H` | `24` | validade da pergunta pendente, em horas virtuais (§5.3) |
| `LW_COMMITMENT_DEFAULT_DEADLINE_H` | `72` | prazo do compromisso cujo objeto não traz prazo (§6.2) |
| `LW_KARMA_NEWS_MIN` | `5` | §7.3 |

Mudar uma meia-vida ou fator muda o resultado do replay. Por isso a configuração efetiva entra no `rules_version` (hash da configuração gravado numa tabela de versões, como as curvas versionadas da Fase 5).

## 11. Migração 0028 (resumo)

- `relationship_entries` e `karma_entries`, só de acréscimo (trigger que proíbe UPDATE e DELETE), com `idempotency_key UNIQUE` e `caused_by` validado por `lw_caused_by_ok`.
- `relationship_state` (cache), com PK `(subject_id, object_id)` e índice por `(subject_id, last_interaction_virtual)` para a poda.
- `social_acts`, com chave `msg:<id>:act:<n>`, colunas `confirmed boolean`, `confirmed_via text` e `rejected_reason text`, e índice `(speaker_id, target_id, act, applied_virtual)` para a janela.
- `relationship_entries.params jsonb` e `kind` aceitando `prune` e `rebase`.
- `commitments` e `commitment_events`, com índice `(deadline_virtual) WHERE status = 'open'`.
- `memories.moral_weight smallint NOT NULL DEFAULT 0`, com o **índice parcial** `memories (citizen_id, subject_ref) WHERE moral_weight <> 0` para a leitura de `known_reputation` (só as memórias com peso, que são poucas).
- `rel_rules_versions (version, config_hash, created_at)`.
- `admin_actions`: ação `relationship.reveal` no CHECK. **Fica fora da 0028** (parte 1 não tem as telas de relação do admin): entra numa migração própria, com a tela (REL-17).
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
| REL-20 | (a) dois turnos de NPCs diferentes que gravam pares cruzados (A→jogador, B→jogador) e um verificador de compromisso; (b) a **folha do C5** pagando o NPC A enquanto o turno de A grava o par A→jogador e o consumidor aplica o período pago ao par A→empregador; (c) um **lançamento no ledger** que cumpre um `pay` aberto de A, com o turno de A e o job de prazo do mesmo compromisso | em paralelo, 50 repetições com pausa injetada depois da primeira trava | nenhum deadlock (40P01); em `pg_locks` ninguém espera par ou compromisso segurando conta do ledger; a transação do ledger não trava par; o resultado é igual ao da execução em série; o compromisso tem um único desfecho |
| REL-21 | **gorjeta × propina:** o LLM propõe `offer_bribe` para "fica com o troco, valeu" ao garçom, e para "toma 50 pra você" ao guarda sem contrapartida | commit | `social_acts` com `confirmed = false` (motivo `no_public_role` / `no_quid_pro_quo`); nenhum carma, compromisso ou candidato a notícia; o garçom recebe no máximo `thanks` |
| REL-22 | "toma 50 e esquece a multa" ao guarda (padrão fixo casa, guarda é policial, multa resolvida) | commit | `offer_bribe` confirmado pela via `pattern`; carma −5; proposta avaliada por regra |
| REL-23 | o LLM propõe `offer_bribe` e `pressure_arrest` sem léxico nem padrão | commit | os dois só registrados: `offer_bribe` (1º na ordem normalizada) como `awaiting_confirmation`, `pressure_arrest` com motivo `not_asked`; a decisão vira `ASK_CLARIFICATION` com **uma** pergunta fechada, sobre o 1º; sem carma, compromisso nem notícia |
| REL-24 | o mesmo do REL-23, e o jogador responde "sim" ao mesmo NPC | próximo turno | só o ato perguntado é gravado confirmado (via `question`, `caused_by` = a mensagem do "sim", `confirms_act_id` = a pendência), depois de passar de novo no R-REL-02; carma aplicado uma vez; "não", outra coisa, um "sim" a outro NPC ou um "sim" fora da janela não gravam nada |
| REL-25 | `pressure_arrest` dirigido a um NPC que não é policial | commit | só registrado (motivo `target_not_police`); nenhum carma |
| REL-26 | `promise` `pay` em que o LLM diz R$ 5.000 e o texto diz "quinhentos"; e `vote` num projeto arquivado | commit | os dois só registrados (`amount_mismatch` / `bill_not_in_voting`); nenhum compromisso |
| REL-27 | o código da F5 (coortes) | teste de arquitetura | nenhum import do leitor de `karma_entries`; o voto da coorte muda só com fato `public:` que chegou a ela |
| REL-28 | override de temperamento mudado por `admin:` num NPC com 3 pares | replay dos 3 pares antes e depois | 3 entradas `rebase`; replay = cache; o esfriamento antes da `rebase` usa os traços antigos |
| REL-29 | o jogador insultou A e ameaçou B na frente de A | `known_reputation(A, jogador)` | o insulto conta só pelo par; a ameaça conta só pela memória; o resultado está em −100..100 |
| REL-30 | um lançamento que quita uma dívida e cumpre um `pay` do mesmo devedor | consumidor | uma única entrada no par (`commitment_kept`), `trust` +8 uma vez só |
| REL-31 | poda forçada de um par com rancor 40 (teto de pares atingido) | o par volta a interagir 10 dias depois | o rancor reaparece esfriado a partir de 40, não de 0 |

## 13. Riscos

- **Calibragem:** os números das tabelas são de partida. O REL-14 e uma sessão manual com o Carlos ajustam os valores antes de ligar por padrão.
- **Léxico:** a classificação por regras em pt-BR erra ironia e gíria. Por isso a intensidade sem corroboração é 1, e o efeito de um erro é pequeno e esfria.
- **Retenção:** o livro só cresce (~180 MB por ano virtual com 1.000 individualizados, §4.6). Arquivar entradas antes da `prune` usa a mesma política das memórias arquivadas e é condição para passar de 300 individualizados com o F4-05 ligado.
- **Confirmação:** a pergunta de confirmação acrescenta um turno ao lobby e à propina pela IA. É de propósito: um ato político grave sem padrão reconhecido custa uma pergunta, e nunca vira carma por adivinhação.
- **Dependências da Fase 5:** `vote`, `appoint` e `amend` só verificam quando existirem projetos, votos e nomeações. Até lá, esses objetos são aceitos na classificação, mas o compromisso não é criado (vira `ASK_CLARIFICATION` com o motivo "isso ainda não existe").

## 14. Consequências

- O NPC lembra como foi tratado, de forma determinística e auditável, e o tom da conversa muda com isso sem a IA decidir nada.
- Promessas viram objetos verificáveis, base do lobby da Fase 5.
- O carma existe como contabilidade moral, mas o mundo só reage ao que sabe: segredos continuam segredos até alguém testemunhar ou investigar.
- Uma migração (0028) e um custo pequeno no commit do turno. Nenhum tick novo; a poda e os prazos rodam como jobs da camada A.
