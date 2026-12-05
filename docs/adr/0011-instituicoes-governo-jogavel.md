# ADR 0011 — Estrutura institucional e governo jogável no MVP (F5-01, F5-02, esqueleto do F5-03)

- Status: **proposto**. Só documentação; a implementação vem em PRs separados.
- Data: 2026-12-03 (revisado pela revisão do #73: cumulação e trava `office:`, conferências do ledger, incidência dos impostos, sem emendas, mesma conta no aceite e no voto, contrato v0.5, vínculo do jogador, privacidade, padrões do guardião; escopo reduzido pelo guardião). Terceira rodada: aprovação inicial positiva onde o governador venceu, teto da `cohort_tax` por parte e com as alíquotas de W, secretaria ocupada, adiamento único da posse, E6 com o imposto de consumo, `renova` com `spend_pref` 0. Re-revisão do #73: nomeação do lobby só depois da sessão, `S` em inteiros, teto próprio da `cohort_tax`, semana de cada lançamento do tesouro e job `gov_treasury`, `fiscal_params` por id, partidos fechados, soltura e rebaixamento lendo `mandates`; decisões confirmadas pelo usuário em 03/12/2026 (§14)
- Migração da implementação: **nenhum número citado**. O §12 traz só o esquema proposto; a implementação reserva a próxima livre no `docs/MIGRATIONS.md` na hora.
- Depende de: **#71** (ADR 0010 parte 2: `knownReputation`, compromissos, `verifyVote`, `LW_COMMITMENT_DEFAULT_DEADLINE_H`), ainda aberto. A implementação deste ADR só começa depois dele no `main`.
- Origem: `docs/BACKLOG.md`, "Decisões de produto registradas" (um único jogador; o jogador começa como governador eleito no 1º mandato e pode perder; estado, municípios, distritos e assembleia; referência de design de simuladores de governo; governo jogável; governador condenado). Pedido do usuário: **simplificar, sem fazer um monstro**.
- Contexto no plano: PLAN.md §3 (IA propõe, regras validam; causalidade; ledger; tempo virtual); documento §9 (governo e economia), §10 (política).
- Encaixa em: ADR 0006 (regiões, coortes, promoção e trava `office:`); ADR 0008 (ledger da economia, fechamento semanal, `cohort_consumption`, lista fechada de emissões, conferências E1–E5); ADR 0009 com a Emenda 1 (afastamento do governador condenado, posse do vice, regra E1 de elegibilidade, contrato v0.3/v0.4); ADR 0010 partes 1 e 2 (atos `ask_support`, `offer_appointment`, `promise`; objetos `vote` e `appoint`; compromissos e `verifyVote`; `knownReputation`; REL-27).

## 1. Contexto

### 1.1 O que já existe

| Peça | Onde | Uso aqui |
|---|---|---|
| Regiões `los_santos`, `sandy_shores`; coortes por região, faixa etária, sexo, renda e situação de trabalho | 0017 (ADR 0006) | Municípios e eleitorado. `paleto_bay` ainda não existe. |
| `citizens.demotion_locked_reason` (uma coluna), trava `office:<mandate_id>` prevista | ADR 0006, pendência do #44 | Titular de cargo não é rebaixado (§3.3). |
| Ledger de dupla entrada; contas `owner_kind = 'government'` permitidas e livres para ficar negativas | 0001, 0004 | Tesouro do estado; saldo negativo = dívida pública. |
| Fechamento semanal do domicílio (salário `econ:wage:`, despesas `econ:expense:`, dívidas `econ:debt:`), `cohort_consumption`, lista fechada de emissões `tick:`, conferências E1–E5 | ADR 0008, 0023 | Base dos impostos (§6). |
| Atos políticos, R-REL-02 com `BillFact`/`office()`, compromissos `vote`/`appoint`, `verifyVote`, `knownReputation` | ADR 0010, #68, #71 | Lobby e voto dos deputados. Hoje `bill()` e `office()` devolvem sempre `null`. |
| Afastamento por condenação, posse do vice, presidente da assembleia como 3º na linha, regra E1 | ADR 0009 Emenda 1 | Linha de sucessão (§3.4). |
| Contrato motor ↔ ponte v0.2 no `main`; v0.3 (polícia, `player.jail`) e v0.4 (`npc.transport_prisoner`, `npc.dismount`) reservadas pelo ADR 0009 | `docs/CONTRACT.md`, ADR 0009 | O painel entra na **v0.5** (§5.1). |

### 1.2 O que falta

Cargos e mandatos, partidos, projetos de lei, orçamento e impostos no ledger, opinião das coortes, o painel do governador e o esqueleto das eleições. Este ADR define o **mínimo jogável** e lista o que fica para depois (§11).

## 2. Decisões em uma frase cada

1. **Um estado, três municípios, distritos como rótulo:** `san_andreas` com governador e vice; Los Santos, Sandy Shores e Paleto Bay (as regiões do ADR 0006), cada um com prefeito individualizado e câmara **agregada** (bancadas por partido, só números).
2. **O jogador é o governador eleito no 1º mandato**, por um mandato do seed **reservado ao jogador** e vinculado no primeiro `player.loaded` (§3.5). Ele pode perder a próxima eleição.
3. **Cargos individualizados são poucos:** vice, 3 prefeitos, 15 deputados (9/3/3) e 4 secretários, **23 NPCs**. Presidência da assembleia é uma **função** de um mandato de deputado, não um mandato. **Sem cumulação:** deputado nomeado secretário se licencia e o suplente assume.
4. **Três partidos fictícios** com uma tabela fechada de preferências (imposto, gasto, áreas). A assembleia fica 5 × 5 × 5 (confirmado pelo usuário): o governo precisa negociar.
5. **Projeto de lei com um ciclo só:** proposta → votação → sanção ou veto. Sem comissão nem emendas no MVP. Três tipos de efeito, todos fiscais.
6. **Uma única função `S(d, b, t)`**, calculada em **inteiros** (milésimos), decide o voto do deputado e o aceite do lobby: partido, relação com o governador (`knownReputation`), base da região e acordos confirmados. **A IA só classifica a fala e explica com faixas; a conta decide.** Carma não entra (REL-27). A nomeação prometida no lobby só vale **depois** que a sessão fecha: o deputado vota antes de se licenciar.
7. **Orçamento com quatro parâmetros**: alíquota de renda, alíquota de consumo, gasto semanal e divisão por 4 áreas. **Imposto nunca vira dívida**: o de renda é retido no salário; o de consumo é **por fora** e incide só sobre o que foi pago.
8. **Só o tesouro do estado** no MVP. Conferências: E1 e E5 do ADR 0008 ampliadas e uma **E6** nova para o tesouro.
9. **Opinião por coorte** (município × faixa de renda), semanal, por regra fiscal. No painel, aparece como **pesquisa agregada**; nada por indivíduo.
10. **Painel `/governo` na ponte** (menus do `ox_lib`), contrato **v0.5** (`gov.action`, `gov.panel`), com portão de versão, `citizenid` vindo do servidor e limite de taxa. Lobby continua pelo celular ou presencial.
11. **Eleições só no esqueleto** (data, voto por coorte, regra E1). O resto é do F5-03.

## 3. Estrutura institucional

### 3.1 Jurisdições, câmaras e distritos

| Código | Executivo | Legislativo |
|---|---|---|
| `san_andreas` (estado) | governador + vice | assembleia estadual: 15 deputados individualizados |
| `los_santos` | prefeito (NPC) | câmara agregada, 9 cadeiras |
| `sandy_shores` | prefeito (NPC) | câmara agregada, 5 cadeiras |
| `paleto_bay` | prefeito (NPC) | câmara agregada, 5 cadeiras |

- O município **é** a região do ADR 0006. `paleto_bay` entra em `regions`, com coortes semeadas pelo caminho do F3-01 (evento demográfico, regra 7 do `docs/MIGRATIONS.md`).
- **Câmara agregada:** `council_seats (region_code, party_code, seats)`, só números, gravados pelo seed. Não há vereador individualizado, voto da câmara nem projeto municipal no MVP. A câmara aparece no painel e elege o prefeito interino (§3.4).
- **Distritos:** `districts (code, region_code, name)`, 3 a 5 por município, só rótulo de lugar e domicílio. Opinião, zona e resultado eleitoral por distrito ficam para depois.

### 3.2 Cargos e mandatos

Códigos de cargo (`offices.code`), lista fechada:

- `state.governor`, `state.vice_governor`, `state.secretary.<area>` (as 4 áreas do §6), `state.deputy.<region>.<n>`;
- `city.<region>.mayor`.

`mandates (id, office_code, holder_citizen_id, reserved_for, party_code, role, status, started_virtual, ends_virtual, ended_virtual, ended_reason, caused_by)`:

- `status`: `pending` (nomeação de secretário à espera do fim de uma sessão, §4.4), `active`, `on_leave` (deputado licenciado, §3.3) ou `ended`. Um **titular em exercício** por cargo: índice único parcial `(office_code) WHERE status = 'active'`; uma secretaria com nomeação `pending` não aceita outra nomeação.
- `role`: nulo ou `assembly_president`, **uma função** do mandato de deputado (no máximo um `active` com essa função). Trocar o presidente não abre nem fecha mandato.
- Fim: `term_end`, `criminal_conviction`, `impeachment`, `death`, `resignation`, `dismissed` (secretário), `replaced` (suplente que devolve a cadeira).
- **Mandato eletivo:** `LW_GOV_TERM_DAYS` dias virtuais (28, confirmado pelo usuário em 03/12/2026, §14). Secretário: sem prazo, nomeado e exonerado pelo governador.
- O NPC com mandato ganha a ocupação correspondente (`Deputado estadual`, `Prefeito`, `Secretário estadual de …`, `Vice-governador`). Assim o `publicRoleOf` do ADR 0010 já o reconhece como `official`.

### 3.3 Cumulação, suplência e a trava `office:`

- **Sem cumulação no MVP:** um cidadão tem no máximo um mandato `active`.
  - Deputado nomeado secretário: na **posse** (que pode esperar o fim de uma sessão, §4.4), o mandato de deputado vai para `on_leave`, e o **suplente** assume a cadeira com um mandato próprio (`active`, mesma `office_code`). Exonerado, ele volta: o mandato do suplente termina (`replaced`) e o dele volta a `active`. Se ele era o presidente, a função passa adiante (regra abaixo) e não volta com ele.
  - O suplente que devolve a cadeira **volta ao topo da lista** do partido na região: fica em primeiro entre os suplentes da `party_lists`, à frente dos que ainda não assumiram.
  - Deputado que sobe a governador pela linha de sucessão: o mandato de deputado termina (`resignation`, causa = a sucessão), e o suplente assume até o fim.
  - Prefeito, vice e governador não podem ser nomeados secretários (`invalid_appointee`).
- **Suplente:** o próximo **apto** (§3.4) da lista do partido na região (`party_lists`, gravada pelo seed). Quem não está apto é pulado e fica na mesma posição. Se a lista acabou, um NPC é promovido da coorte da região e filiado ao partido no mesmo COMMIT, com evento demográfico (um promovido é apto por construção).
- **Presidência da assembleia:** no seed e quando vaga, a função vai para o deputado em exercício do partido com mais cadeiras em exercício. Empate entre partidos: o do governador; depois, a ordem `renova`, `popular`, `mercado`. Dentro do partido, o menor `office_code`.
- **A proteção vem da tabela `mandates`, não do texto da trava.** O rebaixamento do ADR 0006 passa a excluir quem tem mandato `pending`, `active` ou `on_leave`, lendo `mandates`, do mesmo jeito que já exclui quem tem `custody` aberta (ADR 0009 §6.2). A trava `office:` fica só como informação.
- **A trava é recalculada, nunca comparada com um id:** a cada nomeação, posse, licença, volta ou fim de mandato, e também na **soltura da custódia** (ADR 0009), na mesma transação, `recomputeOfficeLock(cidadão)`:
  - se ele tem mandato `pending`, `active` ou `on_leave` → `demotion_locked_reason = 'office:<menor id desses mandatos>'`;
  - se não tem e a trava atual começa com `office:` → limpa;
  - a função só escreve se a coluna está nula ou começa com `office:`. Outra trava (`slice_protagonist`, `custody:`) nunca é sobrescrita;
  - na soltura, o ADR 0009 limpa `custody:` e em seguida chama `recomputeOfficeLock`. Assim, quem recebeu ou manteve mandato durante a custódia volta a ter `office:`. Mesmo sem isso, a leitura de `mandates` no rebaixamento já o protege.

### 3.4 Linha de sucessão

- **Estado:** governador → vice → presidente da assembleia (como o ADR 0009 Emenda 1). Sem vice nem presidente aptos, assume o **deputado apto mais antigo do partido do governador** (mandato `active` com menor `started_virtual`; empate, menor `office_code`); sem nenhum desse partido, o deputado apto mais antigo de **qualquer partido**, pela mesma regra. O cargo nunca fica vago por falta de linha enquanto houver deputado apto.
- **Município:** sem vice-prefeito. Com o prefeito vago, a câmara agregada "elege" um interino do partido com mais cadeiras nela (empate: a ordem dos partidos do §3.3): o NPC desse partido promovido da coorte do município, até o fim do mandato. É padrão do guardião (§14).
- **Apto** (a mesma definição do ADR 0009): vivo, sem custódia ativa e não afastado (sem mandato encerrado por `criminal_conviction` ou `impeachment` neste ciclo).
- A sucessão grava `office_removed` e `office_succession` no mesmo COMMIT, com `caused_by` = o fato (sentença, morte, impeachment), e roda `recomputeOfficeLock` nos dois cidadãos. O sucessor assume **até a data original**. O cargo que ele deixa (vice) fica vago até a eleição.
- **Secretários na troca de governo:**
  - por **sucessão**: continuam; o novo governador pode exonerar;
  - por **eleição**: todos terminam (`term_end`) na posse do novo governador;
  - **governador NPC** (o vice depois de um afastamento, ou o eleito que venceu o jogador) preenche secretaria vaga por regra: o NPC individualizado e apto do partido dele, sem mandato `active`, com menor id; senão, promove um da coorte.

### 3.5 Seed: a eleição fictícia e o mandato do jogador

O seed grava a eleição `seed_election`, encerrada um dia virtual antes do início do jogo:

- **Governador:** 3 chapas. A do `renova` vence por maioria simples em todas as regiões, e o vice é dela. Voto para governador **por região** (tabela fixa do seed; é dele que sai a `base` do §7):

  | Região | `renova` / `popular` / `mercado` |
  |---|---|
  | Los Santos | 40% / 36% / 24% |
  | Sandy Shores | 43% / 33% / 24% |
  | Paleto Bay | 44% / 32% / 24% |

  O total estadual é a soma dos votos regionais (perto de 41% × 35% × 24%, conforme o eleitorado de cada região). O mandato de governador nasce com `holder_citizen_id` nulo e `reserved_for = 'player'`.
- **Vínculo do jogador:** no **primeiro** `player.loaded` com o mandato reservado ainda sem titular, o motor grava o titular (o cidadão `kind = 'player'` daquele `citizenid`) com `UPDATE … WHERE holder_citizen_id IS NULL`, causa = o id do evento, e roda `recomputeOfficeLock`. Isso é idempotente: reprocessar o evento não muda nada.
  - Com `LW_GOV_PLAYER_CITIZENID` configurado, só esse `citizenid` vincula.
  - **2º personagem do Qbox:** não é governador. Vê o `/governo` só de leitura (`not_governor`, §5.2). O mandato fica com o primeiro, até o fim do mandato ou um afastamento.
  - O resultado da eleição aponta para o mandato (`candidate_ref = mandate:<id>`), não para um cidadão que ainda não existe.
- **Assembleia:** distribuição **direta**, documentada e verificada por D'Hondt sobre os votos **legislativos** do seed (separados do voto para governador):

  | Região | Cadeiras | Votos legislativos (`renova`/`popular`/`mercado`) | Cadeiras |
  |---|---|---|---|
  | Los Santos | 9 | 34% / 33% / 33% | 3 / 3 / 3 |
  | Sandy Shores | 3 | 36% / 33% / 31% | 1 / 1 / 1 |
  | Paleto Bay | 3 | 35% / 34% / 31% | 1 / 1 / 1 |

  Total 5 × 5 × 5. O seed grava a lista de cada partido por região (`party_lists`), com os eleitos e os 2 primeiros suplentes (estes ainda não individualizados: só a ordem).
- **Prefeitos:** maioria simples por município. **Câmaras:** as cadeiras do §3.1, por D'Hondt sobre os mesmos votos legislativos do município.
- **Eleitorado:** adultos com 18 anos ou mais. Em cada célula, `floor(size × 7 / 10)` da faixa `15_24` mais as faixas de 25 anos para cima inteiras, mais os individualizados adultos. Votos válidos = `floor(eleitorado × LW_GOV_TURNOUT_BPS / 10000)`, repartidos pelas porcentagens da região (para governador e, à parte, para o legislativo) com o resto pelo maior resto; empate de restos, a ordem `renova`, `popular`, `mercado`. **Critério do F5-01:** em cada região, votos ≤ eleitorado.
- Os eleitos NPC são **promovidos** das coortes pelo caminho do ADR 0006, com evento demográfico e `recomputeOfficeLock` na mesma transação. O seed é idempotente pela chave `seed:gov:<cargo>`.
- O resultado vira fato `public:` sabido por todas as coortes.
- **Os 2 projetos da oposição** (conteúdo fixo, chave `seed:gov:bill:<n>`), em `voting` no início do jogo:

  | `number` | `author_ref` | Título | Efeito |
  |---|---|---|---|
  | 1 | `party:popular` | Mais saúde | `set_budget_shares`: `security` 2.500, `health` 3.000, `education` 2.500, `infrastructure` 2.000 |
  | 2 | `party:mercado` | Alívio no imposto de renda | `set_tax_rate`: `income`, 800 bps |

- O **tesouro nasce com saldo 0**: o seed não lança nada nele (a E6 recusa linha fora das quatro famílias, §6.4). A linha inicial de `fiscal_params` e o gasto semanal inicial estão no §6.2.

## 4. Projeto de lei

### 4.1 Tipos de efeito (lista fechada)

| `effect.kind` | Campos | O que muda ao entrar em vigor |
|---|---|---|
| `set_tax_rate` | `tax` (`income` \| `consumption`), `rate_bps` | a alíquota, na semana fiscal seguinte |
| `set_spending_total` | `weekly_cents` (múltiplo de 100) | o gasto semanal total do estado |
| `set_budget_shares` | `shares_bps` por área (soma 10.000) | a divisão do gasto pelas 4 áreas |

Um projeto tem de 1 a 3 efeitos e um título curto. **Sem comissão, relator ou emendas no MVP**: não há `offer_amendment` nem compromisso `amend` (o R-REL-02 recusa o objeto `amend` com `bill_not_open`, porque nenhum projeto fica em `open_for_amendments`).

### 4.2 Ciclo

```
voting → passed → enacted
      ↘ rejected  ↘ vetoed
```

| Fase | Quem | Prazo (dias virtuais) | Regra |
|---|---|---|---|
| Proposta | o governador (painel); no MVP, também os 2 projetos da oposição no seed | — | número sequencial (`bills.number`, o `bill_ref` do ADR 0010). Entra direto em `voting` (`BillFact.status = 'voting'`) |
| Votação | os 15 deputados em exercício | `LW_GOV_VOTING_DAYS` (2) | o job de sessão fecha no prazo. Aprova se `yes` > `no`. **Empate** (`yes` = `no`, inclusive todos abstendo) = **rejeitado** |
| Sanção ou veto | o governador | `LW_GOV_SANCTION_DAYS` (2) | pelo painel. Prazo vencido = sanção tácita. Governador NPC decide por `B` com o partido dele no lugar do deputado, sem `R` nem acordos, e com `O` do **estado inteiro** (todas as células de todas as regiões): sanciona se `B ≥ 0`, veta se não |
| Vigência | motor | semana fiscal seguinte | grava os novos parâmetros (§6.2), `caused_by = bill:<id>:enacted` |

- Cada transição é uma linha em `bill_events` (só acréscimo), com `caused_by`. O status em `bills` é cache.
- Rejeitado ou vetado vai para `archived`; em vigor, para `closed` (os status do `BillFact`). Derrubada de veto fica para depois.

### 4.3 A função `S` (voto e aceite do lobby)

Para o deputado `d`, o projeto `b` e o instante virtual `t`. **Toda a conta é em inteiros, em milésimos** (1,000 = 1000), como os bps do resto do ADR; nenhum ponto flutuante entra no voto:

```
S(d, b, t) = B(d, b, t) + A(d, b, t) + ε(d, b)

B (base)   = (w_party × P(party_d, b)) / 1000
           + (w_gov × R(d, t) × g(b, t)) / 1000
           + (w_base × O(region_d, b)) / 1000
A (acordo) = Σ sobre os acordos de voto de d em b válidos em t:
               sinal(posição) × (w_deal + valor da contrapartida)

voto = yes se S ≥ θ;  no se S ≤ −θ;  abstain no meio
```

- **Divisão inteira:** toda divisão trunca em direção a zero (`trunc`), igual em SQL e TypeScript. Os termos `P`, `R` e `O` estão em milésimos (−1000..1000); `g` é −1, 0 ou 1.
- **P ∈ [−1000, 1000], partido:** a média (truncada) dos efeitos do projeto vistos pelo partido, pela tabela fechada do §4.5:
  - `set_tax_rate`: `tax_pref × sinal(Δalíquota) × 1000`;
  - `set_spending_total`: `spend_pref × sinal(Δgasto) × 1000`;
  - `set_budget_shares`: para cada área de `preferred_areas`, +1000 se a fatia aumenta, −1000 se diminui, 0 se não muda; o valor do efeito é a média (truncada) sobre a lista. Com uma área só, é o valor dela.
- **R ∈ [−1000, 1000], relação com o governador:** a faixa de `knownReputation(d, governador, t)` (ADR 0010 §7.2, #71): `hated` −1000, `bad` −500, `neutral` 0, `good` 500, `admired` 1000. Lê o par e as memórias, nunca o carma.
- **g(b, t) ∈ {−1, 0, 1}:** a posição pública do governador (+1 no projeto dele, ou a declarada no painel).
- **O ∈ [−1000, 1000], base eleitoral:** o que os eleitores da região querem. É a variação do **termo fiscal** da opinião (§7), em milipontos, se o projeto entrar em vigor, ponderada pelo tamanho das células da região (`Σ size × Δfiscal / Σ size`, truncada), ÷ 10, limitada a ±1000. Não depende de quem governa. Para o governador NPC (§4.2), as células são as do estado inteiro.
- **A, acordos:** um acordo de voto conta enquanto o compromisso `vote` do deputado estiver `open` **e** a contrapartida do jogador, se houver, estiver `open` ou `kept`. Valor da contrapartida: `offer_appointment` = `LW_GOV_OFFER_APPOINT`; sem contrapartida, 0.
- **ε ∈ [−20, 20]:** desempate determinístico, inteiro: `(hash(semente do mundo, d, b) mod 41) − 20`.
- **Pesos** (milésimos; versionados em `gov_rules_versions`; cada voto grava a versão e os termos em `inputs`): `w_party` 400, `w_gov` 300, `w_base` 300, `w_deal` 250, `LW_GOV_OFFER_APPOINT` 250, `θ` 100.

**Aceite do lobby (a mesma função, sem piso à parte):**

- O deputado aceita o pedido de voto (`ask_support` com objeto `vote`, confirmado pelo ADR 0010) quando, no instante `t` do pedido, `S` calculada **com o acordo proposto já incluído** em `A` dá a posição pedida.
- Na prática, com os padrões, um pedido de `yes` sem contrapartida só vira quem tem `B ≥ θ − w_deal − ε` (de −170 a −130); com um cargo oferecido, `B ≥ θ − w_deal − LW_GOV_OFFER_APPOINT − ε` (de −420 a −380). **Lobby sem contrapartida é mais fraco.** Não há piso separado.
- Aceito, a decisão gera dois compromissos:
  - o `vote` do deputado: devedor = deputado, credor = jogador, prazo = fim da votação;
  - se houve `offer_appointment`, o `appoint` do jogador: prazo = **fechamento da sessão de votação + `LW_COMMITMENT_DEFAULT_DEADLINE_H`** (#71; 72 h virtuais por padrão). O prazo conta a partir do fechamento da votação, não do aceite.
- Recusado, só o ato fica registrado.
- **Na sessão, `S` é a mesma conta.** Com os padrões (votação de 48 h e prazo do `appoint` vencendo 72 h **depois** do fechamento), o `appoint` está sempre `open` ou `kept` na sessão, e o acordo conta. Com o mundo igual, quem aceitou vota como prometeu. Uma quebra surge só do que mudou entre o aceite e a sessão:
  - **R, O ou g mudaram** (o jogador ofendeu o deputado, outra lei mudou as alíquotas, o governador retirou o apoio): se `S` sair da posição prometida, o `verifyVote` (ADR 0010) marca o compromisso do deputado como `broken`, com efeito no par e carma −4 dele. Abster-se quando prometeu `yes` também quebra;
  - **a contrapartida do jogador já não vale na sessão** (o `appoint` foi resolvido antes por um caso do ADR 0010, por exemplo o objeto deixou de existir): o acordo deixa de contar, e o compromisso do deputado vira `cancelled`, sem carma para ele. Essa é uma causa nova de `cancelled` no ADR 0010 (§16).
- **Depois da sessão:** o jogador cumpre o `appoint` nomeando o deputado até o prazo. Se o prazo vence sem nomeação, o `appoint` fica `broken` (carma −4 do jogador, efeito no par do lado do deputado). O voto já dado não muda: o `vote` do deputado continua `kept`.
- **Travas:** a sessão trava só o projeto (`bills … FOR UPDATE`), grava os votos e o resultado. O `verifyVote` de cada voto e o cancelamento dos acordos rodam depois do COMMIT, no `RelationshipEventConsumer`, que trava os cidadãos primeiro (ADR 0010 §8.3).
- **A IA explica com faixas:** ao responder sobre um voto, ela recebe só o voto e faixas (`partido: a favor | contra | neutro`, `relação: <faixa>`, `base: a favor | contra | neutra`, `acordo: sim | não`), nunca os números de `inputs` (ADR 0010 §9).

### 4.4 Lobby: fatos do mundo para o ADR 0010

- `bill(ref)` lê `bills` pelo número (status `voting`, `archived` ou `closed`).
- `office(text)` resolve o cargo pelo título ou código; `speaker_can_appoint` é verdadeiro quando o falante é o governador em exercício e o cargo é `state.secretary.*` vago, ou ocupado por alguém que ele pode exonerar.
- **Secretaria ocupada:** nomear alguém para uma secretaria com titular `active` **exonera primeiro o titular** (`dismissed`, evento `office.dismissed`, `recomputeOfficeLock` dele) na **mesma transação** do `office.appoint`, antes de abrir o mandato novo. Assim o índice único `(office_code) WHERE status IN ('active','pending')` nunca vê dois mandatos. Uma secretaria com nomeação `pending` continua recusando outra nomeação (`invalid_appointee`) até a posse ou a exoneração da pendente.
- **A nomeação só passa a valer depois da sessão.** Se o nomeado é deputado com compromisso `vote` `open` em algum projeto em `voting`, o `office.appoint` é aceito, mas o mandato de secretário nasce `pending` (evento `office.appointment_scheduled`). A posse espera o fechamento da **última** dessas sessões. Assim o deputado vota ainda no exercício do mandato, e só depois entra em licença.
  - O COMMIT do fechamento da sessão enfileira o job `gov_appointment:<mandate_id>` (`dedupe_key` igual) para cada nomeação `pending` que não espera mais nenhuma sessão.
  - O job faz a posse numa transação própria, na ordem de travas do §9: cidadão → mandatos. O mandato de deputado vai para `on_leave`, o suplente apto assume (§3.3), o de secretário vira `active`, roda `recomputeOfficeLock` e grava o evento `office.appointed`.
  - **Novo acordo durante a espera:** se o deputado aceita um novo acordo de voto enquanto a nomeação está `pending`, a posse passa a esperar também o fechamento dessa próxima sessão. Isso vale **uma vez só** por nomeação (o mandato guarda `deferrals`, 0 ou 1). Depois desse adiamento, nenhum acordo novo adia de novo: a posse acontece no fechamento já previsto, o deputado entra em `on_leave`, e todo compromisso `vote` dele em sessão que ainda não fechou vira `cancelled` (sem carma para ninguém), porque o devedor deixou a cadeira.
  - `office.dismiss` de uma nomeação `pending` a encerra (`dismissed`) sem posse.
  - Nomeação de quem não tem voto prometido em projeto `voting` toma posse na hora, no COMMIT da ação.
- **Cumprimento do `appoint`:** quem resolve o compromisso `appoint` é um verificador no `RelationshipEventConsumer`, que consome `office.appointed` **depois do COMMIT** (ADR 0010 §6.3), nunca a transação do painel nem a do job. Ele fica `kept` com a posse dentro do prazo.
- **Propina** (`offer_bribe`) continua sempre recusada no MVP, com o carma e o rastro do ADR 0010.

### 4.5 Partidos (tabela fechada)

| `code` | `tax_pref` | `spend_pref` | `preferred_areas` | Leitura |
|---|---|---|---|---|
| `renova` | 0 | 0 | `{infrastructure}` | governo, pragmático; neutro em imposto e no gasto total, prioriza obras |
| `popular` | +1 | +1 | `{health, education}` | aceita imposto maior e mais gasto social |
| `mercado` | −1 | −1 | `{security}` | quer imposto e gasto menores, prioriza segurança |

- `tax_pref` +1 é a favor de subir a alíquota, −1 contra, 0 neutro. `spend_pref` é o mesmo para o gasto total.
- `preferred_areas` é uma lista: `P(set_budget_shares)` é a média sobre ela (§4.3).
- Os valores são padrão do guardião (§14), versionados no seed.

## 5. Painel do governador

### 5.1 Canal e contrato v0.5

- **Painel:** comando `/governo` (e tecla configurável) no `lw_bridge`, com `lib.registerContext` e `lib.inputDialog` do `ox_lib` (dependência que o recurso já tem). Não edita recurso de terceiros.
- **Versão:** o `docs/CONTRACT.md` no `main` está na v0.2. O ADR 0009 reserva a v0.3 (polícia, `player.jail`) e a v0.4 (`npc.transport_prisoner`, `npc.dismount`). O governo entra na **v0.5**, que pressupõe a v0.3 e a v0.4 no CONTRACT. Se o PR da ponte do governo chegar antes da v0.4, o guardião decide no PR se troca a ordem, com nota no ADR 0009.
- **Portão:** o motor só emite `gov.panel` com `LW_BRIDGE_CONTRACT_VERSION` ≥ 0.5 (o mesmo mecanismo do ADR 0009). Com a ponte antiga:
  - o motor não emite nada do painel e grava o alerta `gov.panel_unsupported` uma vez por boot;
  - a ponte antiga não tem `/governo`, então o painel não aparece. Lobby pelo celular, projetos do seed, sessões e impostos seguem normalmente.

| Mensagem | Direção | Payload | Resultado |
|---|---|---|---|
| `gov.action` | evento ponte → motor | `{ citizenid, action, params }` (o `id` do evento é a chave de idempotência) | — (o motor responde com `gov.panel`) |
| `gov.panel` | comando motor → ponte | `{ citizenid, reply_to?, title, sections: [{ title, rows: [{ label, value }] }], options: [{ label, action, params, inputs?: [{ name, label, type, min?, max? }] }], notice? }` | `{ shown: bool }`; `rejected` `player_offline` se o jogador não está em jogo; `failed` `client_timeout` como no `phone.suggest_contact` |

- **A ponte só mostra e repassa.** O `gov.panel` é uma árvore genérica de menu (título, seções com linhas, opções com entradas). O Lua não tem código por visão nem regra de negócio (PLAN.md §5.7).
- **Identidade do lado do servidor:** o menu roda no cliente e dispara um evento de rede ao servidor do `lw_bridge`. O servidor resolve o `citizenid` pelo `source` do jogador no Qbox e **ignora** qualquer `citizenid` vindo do cliente. Só então monta o `gov.action`.
- **Idempotência:** o `id` do evento `gov.action` é gerado **uma vez** pelo servidor da ponte por clique e reaproveitado no retry da fila. O motor grava `gov_actions (event_id PK, …)`: o mesmo id não executa duas vezes e devolve o mesmo `gov.panel`.
- **Limite de taxa:** o servidor da ponte aceita no máximo `lw_gov_action_rate` ações **de mudança** (§5.3) por jogador por janela (padrão 5 a cada 10 s) e descarta o excesso sem enviar ao motor. O motor repete o limite (`rate_limited`) como defesa.
- **Navegação não pesa no limite:** a leitura `panel.view` tem limite próprio e folgado, `lw_gov_view_rate` (padrão 30 a cada 10 s), só contra abuso. Quem só navega no painel nunca esbarra no limite das ações.
- **Celular:** lobby pelo npwd, no fluxo atual. Avisos (resultado de votação, prazo de sanção) chegam por SMS de um número de NPC da Casa Civil (`phone.send_message`).

### 5.2 O que ele vê

| Visão | Conteúdo |
|---|---|
| Resumo | aprovação do governo na **pesquisa** (geral e por município), saldo do tesouro (negativo = dívida), receita e despesa da última semana, data da próxima eleição |
| Fiscal | alíquotas, gasto total e por área, e 8 semanas de receita, despesa e saldo |
| Projetos | projetos em votação, com prazo e orientação das bancadas; depois da sessão, placar e voto nominal |
| Pessoas | assembleia por partido, bancadas das câmaras, prefeitos, secretários e o contato de cada deputado (número de NPC do ADR 0003) |
| Pesquisa | aprovação por município × faixa de renda (a mesma do §7), rotulada como pesquisa encomendada pelo governo |

- Só o que é **público** no mundo ou encomendado pelo governo. Nada por indivíduo: nenhum carma, eixo de par, `knownReputation` nem termo do voto. O voto nominal é público; a conta, não.
- **Quem não é governador** (o jogador afastado, derrotado ou o 2º personagem) vê só Projetos e Pessoas, de leitura, com o aviso `not_governor`. Pesquisa e Fiscal detalhado são do governo em exercício.

### 5.3 O que ele faz

| Ação | Validação (motor) | Efeito |
|---|---|---|
| `panel.view` (leitura) | `params.view` ∈ `summary`, `fiscal`, `bills`, `people`, `poll`; quem não é governador só abre `bills` e `people` (`not_governor` nas outras) | nenhum: só responde com o `gov.panel` da visão. Não grava `gov_actions` nem efeito, não conta no `lw_gov_action_rate` (§5.1) |
| `bill.propose` | governador em exercício; efeitos da lista fechada; alíquota em `LW_GOV_TAX_MIN_BPS`–`LW_GOV_TAX_MAX_BPS`; no máximo `LW_GOV_OPEN_BILLS_MAX` (3) projetos dele em votação | projeto em `voting` |
| `bill.position` | governador em exercício; projeto em votação | grava `g(b)` |
| `bill.sanction` / `bill.veto` | governador em exercício; projeto `passed` e no prazo | `enacted` ou `vetoed` |
| `budget.decree` | governador em exercício; remaneja entre áreas até `LW_GOV_DECREE_SHIFT_BPS` (500) por área em relação à **última lei vigente** (§6.2), sem mudar o total; 1 decreto por semana fiscal | nova linha de `fiscal_params` valendo da semana seguinte, `caused_by = decree:<id>` |
| `budget.freeze` | governador em exercício; congela até `LW_GOV_FREEZE_MAX_BPS` (3000) do gasto semanal de cada área, em bps (0 descongela); 1 contingenciamento por semana fiscal, separado do `budget.decree` | nova linha de `gov_budget_freezes` (0052) valendo da semana seguinte, `caused_by = decree:<id>`; o fechamento gasta a lei menos o congelado (o resto fica no tesouro), a opinião cai a cada semana congelada (modo crise) e a verba de segurança encolhe |
| `office.appoint` / `office.dismiss` | governador em exercício; `state.secretary.*` sem nomeação `pending`; nomeado NPC individualizado e apto, sem outro mandato `active` exceto o de deputado (que vai para `on_leave` na posse, §3.3) | posse na hora, ou mandato `pending` até o fim da sessão quando o nomeado tem voto prometido em projeto `voting` (§4.4); `recomputeOfficeLock`; evento `office.appointed` (ou `office.appointment_scheduled`) / `office.dismissed` |

Recusa volta como `gov.panel` com `notice` e um código da lista fechada: `not_governor`, `out_of_range`, `wrong_phase`, `deadline_passed`, `decree_limit`, `invalid_appointee`, `too_many_bills`, `rate_limited`, mais `unsupported_action` (emenda do F5-02: a ação existe no contrato, mas o motor ainda não a implementa, como as `bill.*` e `office.*` até a parte 2; a quem não é governador ela volta `not_governor`, §5.2). Nenhuma recusa grava efeito.

## 6. Orçamento e impostos

### 6.1 Conta

- `government/treasury` do estado: `ensureOwnerAccount({ owner_kind: 'government', owner_id: <jurisdiction_id> })`. Pode ficar negativa (0004): **saldo negativo é a dívida pública**. Juros ficam para depois.
- Municípios não têm tesouro no MVP.

### 6.2 Parâmetros (versionados)

`fiscal_params (id, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)`, com `id` serial:

- **Cada linha guarda o estado fiscal completo.** Uma lei sancionada ou um decreto grava uma linha nova: copia a linha de maior `id` existente, aplica os efeitos (na ordem do array `effects` do projeto) e vale a partir da semana fiscal seguinte (`valid_from_week`).
- **Linha vigente em W:** a de maior `id` entre as que têm `valid_from_week ≤ W`. Duas linhas para a mesma semana (duas leis, ou lei e decreto) não colidem: vale a ordem do `id`, que é a ordem em que foram gravadas, e a de maior `id` já contém as anteriores, porque copiou delas.
- **Limite do decreto:** o remanejamento de `LW_GOV_DECREE_SHIFT_BPS` por área se mede contra a **última lei vigente**: a linha de maior `id` causada por lei (`bill:`) ou pelo seed, com `valid_from_week` ≤ a semana em que o decreto passa a valer. Decretos anteriores não abrem espaço para outro decreto ir mais longe.
- **Contingenciamento (`budget.freeze`, LRF art. 9):** fica fora de `fiscal_params`, em `gov_budget_freezes` (0052), com a mesma regra de vigência (maior `id` com `valid_from_week` ≤ W). Guarda bps por área, não centavos: o congelado é sempre uma fração do gasto que a lei vigente em W dá à área, então uma lei nova que muda o total ou as fatias não precisa carregar o congelamento nem o deixa passar do limite. Gasto de W = ⌊total × fatia⌋ − ⌊gasto da área × bps / 10000⌋ (em dólar); a conferência E6 e a verba de segurança usam a mesma conta. Como na LRF, o contingenciamento não alcança a folha (despesa obrigatória): no modo crise, a conta a pagar de folha é ⌊gasto da lei × parte da folha⌋ e o congelado sai só da de fornecedor; por isso o limite vai até 40%. Custo político no fechamento em modo crise (o escritor semanal da pesquisa): por semana congelada, cada faixa perde Σ ⌊bps × pref(faixa, área) × 2 / 1000⌋ milipontos (resto passa para a semana seguinte); depois de descongelar, metade do que caiu volta, 1 ponto por semana. Fora do modo crise o contingenciamento não mexe na opinião (não há escritor semanal).
- O seed grava a primeira linha (`seed:gov:fiscal`). O fechamento da semana W usa a linha vigente em W, então reprocessar W usa os mesmos parâmetros.

| Parâmetro | Padrão do seed (§14) | Faixa |
|---|---|---|
| alíquota de renda | 1.000 bps (10%; alíquotas moderadas confirmadas pelo usuário em 03/12/2026) | `LW_GOV_TAX_MIN_BPS`–`LW_GOV_TAX_MAX_BPS` (0–4.000) |
| alíquota de consumo | 800 bps (8%; idem) | mesma |
| gasto semanal | `gasto_seed` (fórmula abaixo) | ≥ 0 |
| áreas | `security` 30%, `health` 25%, `education` 25%, `infrastructure` 20% | soma 10.000 |

- **Gasto semanal inicial:** `gasto_seed = Σ_regiões floor100(base_consumo_seed × 800 / 10000) + floor100(base_renda_seed × 1000 / 10000)`, ou seja, a `cohort_tax` que as coortes do seed pagariam numa semana (§6.3), com as duas bases calculadas pelas mesmas funções sobre as células do seed (o consumo pela tabela do ADR 0008 §8, sem gravar `cohort_consumption`). Os impostos dos domicílios individualizados ficam fora da estimativa, então o tesouro tende a um pequeno superávit no início.
- **Arredondamento:** todo valor de imposto e gasto é `floor` para múltiplo de 100 (o Qbox só aceita dólar inteiro, ADR 0008 §4).

### 6.3 Incidência (sem ambiguidade)

**Semana de atribuição.** Toda chave de lançamento no tesouro traz a **semana fiscal a que ele pertence** logo depois da família: `gov:<família>:<semana>:…`. Um lançamento atrasado conta na **semana de origem**, pela chave, não na semana do relógio em que foi gravado.

**Imposto de renda, retido no salário.** No fechamento da semana W, logo depois de cada `econ:wage:<occupation_id>:<n>` creditado no domicílio e **antes** de qualquer dívida ou despesa:

- `imposto = floor100(salário × income_tax_bps / 10000)`, transferido domicílio → tesouro, chave `gov:tax:income:<semana>:<occupation_id>:<n>`, causa `tick:slow:<N>`. A `<semana>` é a semana de origem do período de salário, e a alíquota é a da linha vigente nessa semana;
- o salário acabou de entrar, então o saldo sempre cobre: nunca há dívida de imposto;
- o salário que vira atraso (`abstract_wage_arrears`, ADR 0008 §3.5) paga o imposto quando for pago, com a chave e a alíquota da **semana de origem**.

**Imposto de consumo, por fora e só sobre o que foi pago.** Para cada categoria de despesa da semana (aluguel, comida, transporte, combustível), na ordem do ADR 0008 §4:

- com preço `p` e disponível `a`, o domicílio paga `x` = o maior múltiplo de 100 com `x ≤ p` e `x + floor100(x × r) ≤ a`, com `r = consumption_tax_bps / 10000`;
- `x` vai ao `sinkToWorld` (`econ:expense:…`, como hoje) e `floor100(x × r)` ao tesouro (`gov:tax:consumption:<semana>:<household_id>:<categoria>`);
- o que faltou (`p − x`) vira dívida **da despesa**, como no ADR 0008 §6. **Não há dívida de imposto**, e a quitação posterior da dívida (`econ:debt:`) não paga imposto no MVP;
- como o imposto é por fora, a mesma despesa custa `p × (1 + r)`: subir a alíquota pesa de fato no domicílio, e isso justifica o termo da faixa `low` na opinião (§7).

**Job do tesouro: `gov_treasury`.** A receita das coortes e o gasto são lançados por um job próprio, não pelo fechamento do domicílio:

- o tick lento (handler `gov.enqueue`) insere o job `gov_treasury` com `dedupe_key = gov_treasury:san_andreas` (um pendente, coalescido, como o `economy:<household_id>` do ADR 0008 §5.1) quando há semana W devida **e** todos os `economy_cohorts:<região>` já fecharam W;
- o worker fecha as semanas devidas **em ordem**, uma transação por semana; a semana W exige a W−1 fechada (marcador `gov_treasury_weeks (week PK)`);
- passos de cada semana, nesta ordem, todos com causa `tick:slow:<N>`:
  1. `gov:cohort_tax:<semana>:<region>`, por região em ordem de `region_code`, gravando `gov_cohort_tax_bases`;
  2. `gov:spend:<semana>:<area>`, por área na ordem `security`, `health`, `education`, `infrastructure`;
  3. o marcador da semana.

**Receita das coortes (a única emissão nova).** As coortes estão fora do ledger (ADR 0008 §8), então a receita delas nasce como emissão `sys:world` → tesouro, chave `gov:cohort_tax:<semana>:<region>`:

- **Base de consumo:** Σ `cohort_consumption.amount_cents` da região e semana (ADR 0008 §8).
- **Base de renda (definição nova, determinística):** Σ sobre as células `employed` da região, no fim da semana, de `size × LW_GOV_COHORT_WAGE[income_band]`, com uma tabela semanal por faixa de renda (`low`, `mid`, `high`) em centavos, múltiplos de 100.
- **Valor (antes do teto):** `floor100(base_consumo × consumption_tax_bps / 10000) + floor100(base_renda × income_tax_bps / 10000)`, com os `fiscal_params` de W.
- **Teto por constantes próprias** (como o `LW_ECON_WAGE_CAP_PER_WORKER_WEEK` do ADR 0008 §3.5), independentes de `LW_GOV_COHORT_WAGE` e da tabela de consumo que geram a base, calculado com as **alíquotas de W** e com **um teto para cada parte**:

  ```
  parte_consumo = floor100(base_consumo × consumption_tax_bps_W / 10000)
  parte_renda   = floor100(base_renda   × income_tax_bps_W      / 10000)

  teto_consumo  = floor100(Σ_células  size × LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA × consumption_tax_bps_W / 10000)
  teto_renda    = floor100(Σ_employed size × LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER        × income_tax_bps_W      / 10000)

  valor emitido = min(parte_consumo, teto_consumo) + min(parte_renda, teto_renda)
  ```

  - `LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA` (padrão 100000 centavos por pessoa e semana): acima da **soma** por pessoa e semana de todas as categorias de consumo das coortes, com o aluguel no pior tamanho médio de domicílio. O PR de implementação confere o padrão contra os preços de `LW_ECON_PRICES`;
  - `LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER` (padrão 150000 centavos por trabalhador e semana): acima do maior valor de `LW_GOV_COHORT_WAGE` (120000).
  - Como as duas partes usam a mesma alíquota da base e do teto, a comparação é, na prática, base por pessoa contra constante por pessoa. Uma parte nunca empresta folga à outra.
  - Com a configuração coerente, nenhuma parte passa do seu teto. Se passar (por exemplo, `LW_GOV_COHORT_WAGE` aumentado acima de `LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER` sem mexer no teto), aquela parte emite só até o teto dela e grava o alerta `gov.cohort_tax_cap_exceeded` (com a parte: `consumption` ou `income`); o excedente não é emitido nem guardado. Mudar a tabela que gera a base **não** mexe no teto.
- As duas bases, as alíquotas, os dois tetos e o valor ficam em `gov_cohort_tax_bases (region_code, week, consumption_cents, income_cents, consumption_tax_bps, income_tax_bps, cap_consumption_cents, cap_income_cents, amount_cents)`, para a conferência recalcular.
- `lw_world_tick_issue_key_allowed` passa a aceitar `^gov:cohort_tax:\S`. Nenhuma outra família `gov:` emite: `gov:spend:` com causa `tick:` como chave de emissão é recusado no COMMIT.

**Gasto por área:** tesouro → `sinkToWorld`, chave `gov:spend:<semana>:<area>`, valor `floor100(spending_weekly_cents × share / 10000)`, com os `fiscal_params` de W.

Projetos e decretos **nunca** lançam dinheiro: só mudam `fiscal_params`. Quem lança é o fechamento semanal do domicílio (impostos) e o `gov_treasury` (receita das coortes e gasto), com chave por semana, e reprocessar não duplica.

### 6.4 Conferências (ampliam o ADR 0008 §9)

- **E1 (ampliada):** toda emissão com causa `tick:` da semana tem chave `econ:wage:`, `econ:endow:` **ou `gov:cohort_tax:`**.
- **E5 (ampliada), sobre as contas de NPC:** ΔM_ativo = emitido + entrada líquida do jogador − absorvido (`sinkToWorld` da economia) **− impostos pagos ao governo (Σ `gov:tax:income:` + Σ `gov:tax:consumption:`)** − Δcongelado.
  - O termo de impostos soma **só os lançamentos de contas ativas** no fim de W. O imposto pago por uma conta que congela em W já está refletido em Δcongelado e não entra duas vezes.
  - A `gov:cohort_tax:` e o `gov:spend:` **não entram**, porque não tocam conta de NPC. A faixa per capita da E5 usa o mesmo ΔM_ativo.
- **E6 (nova), tesouro, exata, por semana de atribuição:**
  - **Quando roda:** como a E2, só depois que **todas** as unidades fecharam ou congelaram W (todos os domicílios, todos os `economy_cohorts:<região>` e o `gov_treasury`). Um lançamento atrasado atribuído a uma W já conferida (imposto de um salário em atraso) faz o fechamento que o grava enfileirar de novo a E6 de W.
  - **Famílias fechadas:** **toda** linha da conta do tesouro pertence a uma das quatro famílias (`gov:cohort_tax:`, `gov:tax:income:`, `gov:tax:consumption:`, `gov:spend:`) e traz uma semana válida na chave. Qualquer outra linha (`admin:`, seed, transferência manual) quebra a E6.
  - **Saldo por atribuição:** com as famílias fechadas, o saldo do tesouro é a soma das parcelas de todas as semanas, qualquer que seja a ordem real em que as unidades fecharam. A força da E6 não está nessa soma, e sim nas famílias fechadas e no recálculo de **cada** lançamento a partir da sua fonte:
  - **Recálculo, família por família:**
    - `gov:cohort_tax:` de cada região em W = `min(parte, teto)` de cada parte, recalculado de `gov_cohort_tax_bases` com o `fiscal_params` de W;
    - `gov:spend:` de cada área em W = `floor100(spending_weekly_cents × share / 10000)` da linha vigente em W, e há exatamente um por área;
    - `gov:tax:income:` = `floor100(salário × income_tax_bps / 10000)` do `econ:wage:` correspondente, com a alíquota da semana de origem, e há exatamente um para cada `econ:wage:` com imposto maior que 0;
    - `gov:tax:consumption:` = `floor100(x × consumption_tax_bps / 10000)` sobre o `econ:expense:` correspondente (mesmo domicílio, categoria e semana), com a alíquota de W, e há exatamente um para cada `econ:expense:` com imposto maior que 0.
  - Um imposto sem a linha de origem, uma linha de origem sem o imposto devido, ou um valor diferente do recalculado quebra a E6.
  - Divergência grava `economy_checks` com `ok = false` e `system_alerts`.
- **Gasto de área consumido por serviço do governo (nota de 04/12/2026, F5-18, revisão do #90):** um serviço pago pela verba de uma área (ex.: a comitiva de escolta do governador, paga pela segurança) **não lança nada no ledger**. O dinheiro da área já sai inteiro do tesouro no fechamento da semana (`gov:spend:<W>:<área>`); um lançamento a mais gastaria a verba duas vezes, quebraria a E5 (sumidouro sem contrapartida em conta de NPC) e a E6 (chave fora das quatro famílias). A verba só decide **quanto** do serviço sai (na escolta, de 0 a 2 carros), lida com a mesma conta do fechamento (`spendFor` da lei vigente em W): vale a lei, e só a semana inicial do tesouro já fechada sem receita dá 0; enquanto a semana inicial está aberta, a receita ainda não existe e vale a lei (`domain/government/security-budget.ts`). Se um serviço um dia precisar de custo próprio, ele entra como família nova na E5 e na E6, com o `gov:spend:` da área reduzido do que já foi cobrado.

## 7. Opinião das coortes (pesquisa)

Semanal, por município × faixa de renda (`low`, `mid`, `high`), em `opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version)`. **Toda a conta é em inteiros**; divisões truncam em direção a zero:

```
approval = clamp( base(região) + fiscal(faixa, W) / 1000 + fatos_publicos(região), −100, 100 )

fiscal (milipontos) = − Σ_imposto (Δbps_imposto × k_tax × peso(faixa, imposto)) / 100
                      + Σ_área   (k_spend × r_área × pref(faixa, área)) / 1000

Δbps_imposto = alíquota_W − alíquota_seed                                    (bps)
r_área       = (gasto_área_W × pop_seed × 1000) / (gasto_área_seed × pop_W) − 1000   (milésimos)
```

- **base(região):** a aprovação no seed, derivada do voto para governador na região (§3.5), igual para as três faixas. O governador recém-eleito começa **levemente positivo** onde venceu:

  ```
  venceu na região (gov_bps ≥ maior adversário):  base = clamp( 5 + (gov_bps − segundo_bps) / 100,  5,  15)
  perdeu na região:                               base = clamp(−5 − (vencedor_bps − gov_bps) / 100, −10, −5)
  ```

  - `gov_bps` é a fatia da chapa do governador (o `renova` no seed); `segundo_bps`, a maior fatia entre os adversários; `vencedor_bps`, a fatia de quem venceu a região.
  - Com o seed: Los Santos **+9** (margem 4), Sandy Shores **+15** (margem 10) e Paleto Bay **+15** (margem 12, cortada no teto).
  - A base de região perdida é simétrica e nunca passa de −10, longe do gatilho de protesto do ADR 0012 (`LW_AMBIENT_PROTEST_APPROVAL` = −20). O seed não tem região perdida, mas a fórmula cobre o caso.
  - Padrão do guardião (§14). `inputs` grava `gov_bps`, `segundo_bps` ou `vencedor_bps`, a margem e a `base`.
- **gasto_área:** o `gov:spend` da área na semana (o de W e o da linha do seed); `pop` é a população do estado (coortes + individualizados vivos) no fim da semana, e `pop_seed` fica gravado no seed. O gasto é estadual, então `r_área` é o mesmo em todas as regiões.
- **Constantes do seed** (em `gov_rules_versions`): `k_tax` = 2 (pontos por ponto percentual de alíquota, com peso 1000); `k_spend` = 20 (pontos por 100% a mais de gasto per capita, com `pref` somando 1000).

  | Faixa | `peso` renda | `peso` consumo | `pref` segurança / saúde / educação / infraestrutura |
  |---|---|---|---|
  | `low` | 300 | 1000 | 200 / 350 / 300 / 150 |
  | `mid` | 700 | 600 | 250 / 250 / 250 / 250 |
  | `high` | 1000 | 300 | 350 / 150 / 200 / 300 |

  Exemplo: +1 ponto percentual no consumo (Δbps = 100) tira 2 pontos da faixa `low`, 1 da `mid` e 0 da `high` (−600 milipontos, que truncam para 0).
- **fatos_publicos:** fatos `public:` que chegaram à região pelo caminho de notícias (ADR 0010 §7.2), com `moral_weight × LW_REP_MEMORY_SCALE`. No MVP vale 0: o único fato é o resultado da eleição, já embutido na `base`; notícias e escândalos entram com o ADR de imprensa.
- **Arredondamento:** `approval` é inteiro de −100 a 100; `fiscal / 1000` trunca em direção a zero, e o `clamp` vem por último. `inputs` grava `base`, `fiscal` em milipontos e cada parcela.
- **Carma nunca entra** (REL-27). Nada por indivíduo no MVP.
- A mesma função dá o termo `O` do §4.3 (a variação do `fiscal` com os parâmetros do projeto, em milipontos).
- Efeito defasado por curva e indicadores macro ficam para depois.

## 8. Eleições (esqueleto; a implementação é do F5-03)

- `elections (id, kind, election_virtual, offices, status)`. A próxima eleição geral nasce na posse, com data = fim do mandato.
- **Voto por coorte:** cada célula adulta (região × faixa etária × renda) distribui os votos entre as chapas, partindo da aprovação da célula (§7) para a chapa da situação e de uma afinidade fixa partido × faixa para as outras. Determinístico, sem sorteio por eleitor. Empate de votos: a chapa da situação.
- **O jogador pode perder:** é candidato do `renova` e disputa pela mesma conta.
- **Regra E1 (ADR 0009 Emenda 1):** a candidatura do jogador nunca é bloqueada por condenação, custódia aberta (`serving`), ficha, impeachment ou carma. Inelegibilidade de NPC fica para o F5-03.
- **Fora do MVP:** campanha, debates, pesquisas eleitorais, 2º turno, voto individual, troca de partido, coligações.

## 9. Causalidade, idempotência, travas e privacidade

- Causas: `seed:gov:`, `event:<id>` (vínculo no `player.loaded`, ação do painel), `bill:<id>:<fase>`, `decree:<id>`, `job:bill_session:<id>`, `job:gov_appointment:<mandate_id>` (posse adiada, §4.4), `tick:slow:<N>` (impostos e `gov_treasury`), `sentence:<id>`.
- Ação do painel: idempotente pelo `id` do evento (`panel.view` não grava nada). Sessão: pelo par `(bill, fase)`. Posse adiada: pelo `mandate_id`. Lançamentos: chave com a semana de atribuição.
- **Ordem de travas:** cidadãos → pares → compromissos → mandatos e projetos (por id) → contas do ledger. Posse, licença, sucessão e nomeação travam o cidadão e depois o mandato. A sessão trava só o projeto. O `gov_treasury` só toca contas do ledger.
- **`/metrics`:** só contagens globais, sem pessoa nem tipo de ação: `gov_bills_total{status}`, `gov_votes_total{vote}`, `gov_actions_total{result}` (`ok` | `rejected`; só ações de mudança), `gov_cohort_tax_cap_exceeded_total`. Nada de votos nominais, pesquisa por célula ou dinheiro de domicílio.
- **IA:** recebe só faixas (§4.3), nunca `inputs` nem carma.

## 10. Configuração

| Env | Padrão | Uso |
|---|---|---|
| `LW_GOV_ENABLED` | `false` | liga sessões, impostos, opinião e painel; o seed do governo só roda com a flag ligada ou com `npm run seed -- --gov` (Emenda 1) |
| `LW_GOV_PLAYER_CITIZENID` | vazio | se dado, só esse `citizenid` vincula o mandato reservado |
| `LW_GOV_TERM_DAYS` | `28` | mandato eletivo, dias virtuais (confirmado pelo usuário em 03/12/2026) |
| `LW_GOV_TURNOUT_BPS` | `7000` | comparecimento |
| `LW_GOV_VOTING_DAYS` / `_SANCTION_DAYS` | `2` / `2` | prazos do §4.2 |
| `LW_GOV_VOTE_WEIGHTS` | `{"party":400,"gov":300,"base":300,"deal":250,"theta":100,"epsilon":20}` (milésimos, inteiros) | §4.3 (versionado) |
| `LW_GOV_OFFER_APPOINT` | `250` (milésimos) | valor da contrapartida `offer_appointment` |
| `LW_GOV_TAX_MIN_BPS` / `_MAX_BPS` | `0` / `4000` | faixa das alíquotas e base do teto |
| `LW_GOV_DECREE_SHIFT_BPS` | `500` | remanejamento por decreto, contra a última lei vigente |
| `LW_GOV_FREEZE_MAX_BPS` | `3000` | contingenciamento (`budget.freeze`): parte do gasto semanal de cada área que o governador pode congelar por decreto; até 4000 (cabe na parte de fornecedor), 0 desliga a ação |
| `LW_GOV_OPEN_BILLS_MAX` | `3` | projetos do governador em votação ao mesmo tempo |
| `LW_GOV_COHORT_WAGE` | `{"low":30000,"mid":60000,"high":120000}` (centavos por semana, ilustrativo) | base de renda das coortes |
| `LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER` | `150000` (centavos por trabalhador e semana; acima do maior valor de `LW_GOV_COHORT_WAGE`) | teto da `cohort_tax`, parte de renda (§6.3) |
| `LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA` | `100000` (centavos por pessoa e semana; acima da soma por pessoa de todas as categorias de consumo das coortes, aluguel no pior tamanho médio; conferido contra `LW_ECON_PRICES` no PR de implementação) | teto da `cohort_tax`, parte de consumo (§6.3) |
| `lw_gov_action_rate` (convar da ponte) | `5/10s` | limite das ações de mudança do `gov.action` |
| `lw_gov_view_rate` (convar da ponte) | `30/10s` | limite do `panel.view` (só leitura) |

`LW_COMMITMENT_DEFAULT_DEADLINE_H` (#71, 72 h) é lido daqui para o prazo do `appoint`, contado do fechamento da votação (§4.3).

## 11. O que fica para depois

- Comissão, relator, emendas (`offer_amendment`, compromisso `amend`), derrubada de veto, urgência, projetos de deputados NPC fora do seed, projeto simbólico.
- Vereadores individualizados, voto da câmara, orçamento e tesouros municipais, transferências, vice-prefeito.
- Aprovação por indivíduo no painel; opinião e zona eleitoral por distrito; erro amostral da pesquisa.
- Indicadores macro (PIB, desemprego, inflação, crime, saúde, educação), curvas de efeito defasado, crises aleatórias, juros da dívida, servidores pagos pelo tesouro.
- Sindicatos e grupos de pressão; troca de partido; coligações; propina aceita com risco de descoberta; processo de impeachment.
- Tablet NUI; campanha e votação (F5-03).

## 12. Esquema proposto (sem número de migração)

```sql
INSERT INTO regions (code, name) VALUES ('paleto_bay', 'Paleto Bay');   -- coortes pelo caminho do F3-01

districts     (code text PK, region_code text REFERENCES regions, name text)
parties       (code text PK, name text, tax_pref smallint CHECK (tax_pref BETWEEN -1 AND 1),
               spend_pref smallint CHECK (spend_pref BETWEEN -1 AND 1),
               preferred_areas text[] NOT NULL CHECK (cardinality(preferred_areas) >= 1))   -- tabela do §4.5
party_affiliations (citizen_id uuid, party_code text, valid_from timestamptz, valid_to timestamptz NULL,
                    caused_by text CHECK (lw_caused_by_ok(caused_by)))       -- 1 vigente por cidadão
party_lists   (region_code text, party_code text, rank smallint, citizen_id uuid NULL, legislative_votes int,
               PRIMARY KEY (region_code, party_code, rank))                  -- eleitos e suplentes; quem devolve a cadeira volta ao topo dos suplentes
council_seats (region_code text, party_code text, seats smallint, PRIMARY KEY (region_code, party_code))
offices       (code text PK, kind text, elected boolean)
mandates      (id uuid PK, office_code text, holder_citizen_id uuid NULL, reserved_for text NULL
                 CHECK (reserved_for IN ('player')),
               party_code text NULL, role text NULL CHECK (role IN ('assembly_president')),
               status text CHECK (status IN ('pending','active','on_leave','ended')),
               started_virtual timestamptz NULL, ends_virtual timestamptz NULL, ended_virtual timestamptz NULL,
               ended_reason text NULL CHECK (ended_reason IN ('term_end','criminal_conviction','impeachment',
                 'death','resignation','dismissed','replaced')),
               deferrals smallint NOT NULL DEFAULT 0 CHECK (deferrals BETWEEN 0 AND 1),   -- adiamento da posse pending (§4.4)
               caused_by text,
               CHECK (holder_citizen_id IS NOT NULL OR reserved_for IS NOT NULL))
  -- únicos parciais: (office_code) WHERE status IN ('active','pending');
  --                  (holder_citizen_id) WHERE status = 'active'; (holder_citizen_id) WHERE status = 'pending';
  --                  (role) WHERE role IS NOT NULL AND status = 'active'
  -- o rebaixamento (ADR 0006) exclui holder_citizen_id com status IN ('pending','active','on_leave')
bills         (id uuid PK, number int UNIQUE, author_ref text, title text, effects jsonb, status text,
               governor_position smallint NULL, phase_deadline_virtual timestamptz NULL)  -- cache
bill_events   (seq bigserial, bill_id uuid, status text, caused_by text, virtual_time timestamptz,
               UNIQUE (bill_id, status))                                     -- só acréscimo
bill_votes    (bill_id uuid, deputy_citizen_id uuid, vote text CHECK (vote IN ('yes','no','abstain')),
               inputs jsonb, rules_version smallint, virtual_time timestamptz,
               PRIMARY KEY (bill_id, deputy_citizen_id))                      -- só acréscimo; inputs em milésimos
gov_rules_versions (version smallint PK, config_hash text UNIQUE, config jsonb)   -- pesos, k_tax, k_spend, peso, pref
fiscal_params (id bigserial PK, valid_from_week text NOT NULL, income_tax_bps int, consumption_tax_bps int,
               spending_weekly_cents bigint, shares_bps jsonb, caused_by text)
  -- estado completo por linha; vigente em W = maior id com valid_from_week <= W
gov_treasury_weeks (week text PK, closed_virtual timestamptz, caused_by text)   -- marcador do job gov_treasury
gov_cohort_tax_bases (region_code text, week text, consumption_cents bigint, income_cents bigint,
                      consumption_tax_bps int, income_tax_bps int, cap_consumption_cents bigint, cap_income_cents bigint,
                      amount_cents bigint,
                      PRIMARY KEY (region_code, week))
gov_actions   (event_id uuid PK, citizen_id uuid, action text, params jsonb, result text,
               reason_code text NULL, panel jsonb, created_virtual timestamptz)   -- só ações de mudança
opinion_snapshots (region_code text, income_band text, week text, approval smallint, inputs jsonb,
                   rules_version smallint, PRIMARY KEY (region_code, income_band, week))
elections     (id uuid PK, kind text, election_virtual timestamptz, offices text[],
               status text CHECK (status IN ('scheduled','closed')))
election_results (election_id uuid, office_code text, region_code text, candidate_ref text,
                  party_code text, votes int CHECK (votes >= 0))              -- candidate_ref: mandate:<id> | citizen:<id>
-- ledger: lw_world_tick_issue_key_allowed aceita também '^gov:cohort_tax:\S' (ADR 0008 §2.1)
-- chaves do tesouro: gov:<família>:<semana>:… (§6.3)
-- world_events: office_removed, office_succession, office.appointment_scheduled, office.appointed,
--               office.dismissed, bill.*, gov.action
```

A migração do esquema **não** insere NPC. O seed promove os eleitos pelo caminho do ADR 0006, com evento demográfico.

## 13. Testes de aceitação

Nos testes de voto, os números estão em milésimos (§4.3), com os pesos padrão.

| Id | Dado | Quando | Então |
|---|---|---|---|
| GOV-01 | banco novo | roda o seed, depois o primeiro `player.loaded` | antes do login: o mandato de governador existe com `reserved_for = 'player'` e sem titular; vice, 3 prefeitos, 15 deputados (5 × 5 × 5) e 4 secretários são NPCs com trava `office:`; câmaras só em `council_seats`; votos ≤ eleitorado em cada região, para governador e para o legislativo; os 2 projetos da oposição em `voting`; o tesouro com saldo 0 e a primeira linha de `fiscal_params` com `gasto_seed`; a pesquisa da semana 0 é ≥ 5 em todas as regiões e faixas (Los Santos +9, Sandy Shores +15, Paleto Bay +15, §7). Depois do login: o jogador é o titular, com trava `office:`. Rodar o seed de novo ou reprocessar o evento não muda nada |
| GOV-02 | o mandato já vinculado | `player.loaded` de um 2º personagem do Qbox | nada muda; o 2º personagem recebe o painel só de leitura com `not_governor`. Com `LW_GOV_PLAYER_CITIZENID`, só aquele `citizenid` vincula |
| GOV-03 | os votos legislativos do seed | D'Hondt por região | 3/3/3, 1/1/1 e 1/1/1, iguais à tabela do §3.5 |
| GOV-04 | deputado com a função de presidente | é nomeado secretário; depois exonerado | o mandato de deputado vai para `on_leave` e o suplente apto assume; a presidência passa pela regra do §3.3 e não volta; a trava dele continua começando com `office:` o tempo todo (o teste confere **só o prefixo**, não o id); a do suplente some quando ele devolve a cadeira (`replaced`), e ele volta ao topo dos suplentes da `party_lists`; outra trava (`custody:`) nunca é sobrescrita |
| GOV-05 | o governador condenado com trânsito em julgado (ADR 0009) | sucessão | o vice assume até a data original; sem vice apto, o presidente da assembleia, cuja cadeira vai ao suplente apto; sem vice nem presidente aptos, o deputado apto mais antigo do partido do governador, e sem ele o de qualquer partido; os secretários continuam; o governador NPC sanciona ou veta pela regra do §4.2, com `O` do estado inteiro |
| GOV-06 | o jogador afastado (GOV-05) | `gov.action bill.sanction` | recusado com `not_governor`, nada gravado; o painel dele fica só de leitura |
| GOV-07 | um projeto em votação e os mesmos insumos | a sessão roda em dois bancos novos, e a conta roda em SQL e em TypeScript | votos, `inputs` (inteiros) e resultado idênticos; empate é rejeitado; a IA desligada não muda nada |
| GOV-08 | deputado com `B = −300` (`P = −750` → −300; `R = good`, `g = +1` → +150; `O = −500` → −150), sem acordo | o jogador pede o voto `yes` sem contrapartida; depois oferece a secretaria de saúde; nomeia o deputado durante a votação | o pedido sozinho é recusado (`S = −300 + 250 + ε` ∈ [−70, −30]: não dá `yes`); com o cargo, aceito (`S = −300 + 500 + ε` ∈ [180, 220] ≥ 100). O `appoint` do jogador tem prazo = fechamento da votação + 72 h. A nomeação feita durante a votação fica `pending`: o deputado continua votando. Na sessão (48 h), `S` é a mesma e ele vota `yes`; o `verifyVote` marca `kept`. Depois do fechamento, o `gov_appointment` dá posse: o mandato de deputado vai para `on_leave`, o suplente apto assume e o `appoint` vira `kept` |
| GOV-09 | o acordo do GOV-08, e o jogador **não** nomeia | sessão (48 h); depois, fechamento + 72 h | na sessão, o `appoint` ainda está `open` (prazo depois do fechamento), o acordo conta, o deputado vota `yes` e o `vote` dele fica `kept`. Vencidas as 72 h depois do fechamento, o `appoint` fica `broken` (carma −4 do jogador, efeito no par do lado do deputado); o `vote` do deputado continua `kept` |
| GOV-10 | o acordo do GOV-08, e o jogador ameaça o deputado até `knownReputation` = `hated` antes da sessão (`g` = +1) | sessão | o termo de `R` passa de +150 a −300, `B = −750`, `S = −750 + 500 + ε` ∈ [−270, −230] ≤ −100 → `no`, longe da fronteira; o compromisso do deputado fica `broken`, com efeito no par e carma −4 dele |
| GOV-11 | `gov.action bill.propose` com o mesmo `id` reentregue pela fila; e um evento com `citizenid` diferente do `source` | o motor processa | um projeto só, mesmo `gov.panel`; o `citizenid` gravado é o do servidor da ponte (teste busted: o do cliente é ignorado); a 6ª ação de mudança em 10 s não chega ao motor, mas 10 `panel.view` seguidos chegam e não gravam `gov_actions`; alíquota fora da faixa → `out_of_range`, nada gravado |
| GOV-12 | ponte com `LW_BRIDGE_CONTRACT_VERSION` = 0.4 | o jogador entra | nenhum `gov.panel` emitido, alerta `gov.panel_unsupported`; sessões e impostos seguem. Com a v0.5 e o jogador offline, `gov.panel` termina em `rejected player_offline` |
| GOV-13 | lei sancionada que sobe o imposto de consumo; um domicílio sem saldo para tudo | fechamento da semana seguinte | o domicílio paga `x` + `floor100(x × r)`, o que faltou vira dívida **da despesa** e nenhuma dívida de imposto; o imposto de renda sai logo depois do salário; reprocessar a semana não duplica |
| GOV-14 | uma semana W com impostos e `gov:cohort_tax:`; um salário de W pago em atraso na semana W+2 | conferência | E1 aceita `gov:cohort_tax:`; E5 fecha exata com o termo de impostos pagos ao governo (só contas ativas) e sem a `cohort_tax`; a E6 de W só roda depois que todas as unidades e o `gov_treasury` fecharam W, e fecha exata; o imposto do salário atrasado tem chave e alíquota de W, conta em W e reabre a E6 de W, que fecha de novo; a `cohort_tax` de cada região é igual à recalculada e ≤ o teto. Uma semana recuperada atrasada dá o mesmo resultado. Uma linha `admin:` no tesouro faz a E6 falhar |
| GOV-15 | `issueFromWorld` com causa `tick:` e chave `gov:spend:x`; e `LW_GOV_COHORT_WAGE` aumentado acima de `LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER`, sem mexer no teto | COMMIT; fechamento | a primeira é recusada por `lw_ledger_check_restricted`; na segunda, com uma região de uma única célula `employed` `high` de `size` 100, `LW_GOV_COHORT_WAGE.high` = 160000 e renda a 1.000 bps: `parte_renda = floor100(100 × 160000 × 1000 / 10000)` = 1.600.000 e `teto_renda = floor100(100 × 150000 × 1000 / 10000)` = 1.500.000; o `gov_treasury` emite 1.500.000 na parte de renda, grava `gov.cohort_tax_cap_exceeded` (parte `income`), e a parte de consumo não é afetada. Com a renda a 2.000 bps, parte e teto dobram (3.200.000 contra 3.000.000) e o alerta dispara do mesmo jeito: a alíquota não abre folga |
| GOV-16 | os mesmos parâmetros | a opinião é calculada duas vezes | valores e `inputs` idênticos; +100 bps no imposto de consumo dá −2 na faixa `low`, −1 na `mid` e 0 na `high` (§7), e baixa o termo `O` dos deputados da região |
| GOV-17 | o código deste ADR | teste de arquitetura | nenhum módulo de voto, opinião, pesquisa ou eleição importa o leitor de `karma_entries` (REL-27) |
| GOV-18 | o jogador condenado, com custódia `serving`, e outro cenário com impeachment | registra a candidatura | aceita nos dois (regra E1), como o teste 36 do ADR 0009 |
| GOV-19 | uma sessão com votos e ações do painel | `/metrics` | só as contagens do §9, sem id, nome, voto nominal, ação por tipo nem valor |
| GOV-20 | um suplente da lista em custódia; e um deputado preso que recebe mandato e depois é solto | a cadeira vaga; a soltura | o suplente em custódia é pulado e fica na mesma posição; na soltura, `custody:` sai e `recomputeOfficeLock` grava `office:`; com a trava nula à força, o rebaixamento ainda recusa o titular, porque lê `mandates` |
| GOV-21 | duas leis sancionadas e um decreto na mesma semana | fechamento da semana seguinte | três linhas de `fiscal_params` com a mesma `valid_from_week`; vale a de maior `id`, que contém os efeitos das três na ordem do `id`; um decreto que passa de 500 bps em relação à última lei vigente é recusado com `decree_limit` |
| GOV-22 | a secretaria de saúde com titular; e um deputado com nomeação `pending` | o governador nomeia outro para a saúde; o deputado aceita um 2º e um 3º acordo de voto em sessões seguintes | o titular é exonerado (`dismissed`) e o novo toma posse na mesma transação, sem violar o índice único; o 2º acordo adia a posse até a próxima sessão fechar (`deferrals` = 1); o 3º não adia: a posse acontece no fechamento previsto e o `vote` do 3º acordo vira `cancelled`, sem carma |

## 14. Padrões do guardião, revisáveis pelo usuário

Mesma convenção da Emenda 1 do ADR 0009: o guardião fixou estes valores para o MVP andar; o usuário pode mudar qualquer um sem reabrir o resto do desenho. Até a resposta do usuário, valem os padrões.

**Confirmados pelo usuário em 03/12/2026:** o mandato de 28 dias virtuais, a assembleia 5 × 5 × 5 e as alíquotas moderadas do seed (renda 10%, consumo 8%). Os demais itens continuam padrões do guardião.

| Item | Padrão | Situação | Alternativas |
|---|---|---|---|
| Duração do mandato | 28 dias virtuais (com `LW_TIME_SCALE=1`, uma eleição por mês real) | **confirmado pelo usuário em 03/12/2026** | mais curto para testar eleições, mais longo para governar |
| Assembleia | 15 deputados, 9/3/3, **5 × 5 × 5** sem maioria | **confirmado pelo usuário em 03/12/2026** | 6 × 5 × 4 (governo mais forte) |
| Alíquotas do seed | moderadas: renda 10%, consumo 8% | **confirmado pelo usuário em 03/12/2026** | — |
| Áreas do seed | segurança 30%, saúde 25%, educação 25%, infraestrutura 20% | padrão do guardião | — |
| Partidos | 3, pela tabela fechada do §4.5: `renova` (neutro em imposto e no gasto total, infraestrutura), `popular` (imposto maior, mais gasto, saúde e educação), `mercado` (imposto e gasto menores, segurança) | padrão do guardião | outros nomes ou ênfases |
| Secretarias | 4 (as áreas acima) | padrão do guardião | mais pastas depois |
| Painel | menus do `ox_lib` (`/governo`) | padrão do guardião | tablet NUI (depois) |
| Câmaras | agregadas, só bancadas | padrão do guardião | vereadores individualizados (depois) |
| Sucessão municipal | interino do maior partido da câmara | padrão do guardião | vice-prefeito |
| Aprovação inicial (`base` do §7) | `clamp(5 + margem, 5, 15)` onde o governador venceu; `clamp(−5 − margem, −10, −5)` onde perdeu (margem em pontos percentuais). Seed: +9, +15, +15 | padrão do guardião | `5 + margem / 2` (+7, +10, +11), para diferenciar o interior |
| Constantes da opinião e do voto | §4.3 e §7 | padrão do guardião (calibração) | ajuste no PR de implementação |

## 15. Riscos

- **Calibração:** pesos do voto, elasticidades da opinião, tabela de renda das coortes e gasto do seed são de partida. O primeiro PR de implementação mede o tesouro e a pesquisa em 8 semanas simuladas antes de ligar `LW_GOV_ENABLED`.
- **Assembleia travada:** com 5 × 5 × 5, o governo depende de lobby. Se travar demais na prática, o usuário muda o padrão (§14).
- **Painel por menus:** funcional, mas sem gráficos; o histórico mostra números.
- **Dependência do #71:** sem ele no `main`, o lobby e o `verifyVote` não existem.

## 16. Consequências

- O ADR 0010 ganha os fatos que faltavam (`bill`, `office`) e o verificador de `appoint`, e passa a verificar `vote` de verdade. Ganha também:
  - o prazo do `appoint` que é contrapartida de voto, contado do **fechamento da votação** (mais `LW_COMMITMENT_DEFAULT_DEADLINE_H`), e não do aceite;
  - uma **causa nova de `cancelled`** para o `vote`: a contrapartida do credor já não vale na sessão (além de "as partes desistiram" e "o objeto deixou de existir").
- O ADR 0008 ganha a família de emissão `gov:cohort_tax:`, os impostos como transferências no fechamento, o job `gov_treasury`, a semana de atribuição nas chaves do tesouro, as conferências E1/E5 ampliadas e a E6.
- O ADR 0009 Emenda 1 ganha a linha de sucessão completa do estado, e a soltura da custódia passa a chamar `recomputeOfficeLock`. O contrato ganha a v0.5.
- O ADR 0006 passa a excluir do rebaixamento quem tem mandato `pending`, `active` ou `on_leave`, lendo `mandates`.
- A pendência do #44 (trava `office:`) é resolvida com o recálculo do §3.3; a trava fica só como informação.

## Emenda 1 (03/12/2026): decisões do guardião na revisão do #80 (parte 1 da implementação)

**Seed condicionado à flag (D1, muda o §10).** O seed do governo só roda com `LW_GOV_ENABLED=true` ou com a opção explícita `npm run seed -- --gov`. Com a flag desligada e sem a opção, `npm run seed` deixa o mundo idêntico ao de antes do governo: sem Paleto Bay, sem eleitos promovidos das coortes, sem mandatos nem `fiscal_params`. Com o governo, o seed do governo roda antes do gerador de individualizados, para os eleitos contarem na meta de individualizados de cada região. Paleto Bay entra integrada: está na lista de regiões do motor, tem residências e ponto de chegada, aluguel próprio na tabela de preços (mais barato que Los Santos) e teto de densidade física próprio. Tudo isso só vale quando a região existe, ou seja, depois do seed do governo.

**Início do tesouro (B1, complementa o §6.2 e o §6.3).** A primeira linha de `fiscal_params` vale da semana seguinte à do seed, como o consumo das coortes, que pula a semana parcial. A semana do seed não tem `gov:cohort_tax:` nem `gov:spend:`. Além disso, uma semana sem receita (soma da `cohort_tax` de W igual a 0) não lança `gov:spend:`, e a E6 espera gasto 0 nela. O governo não nasce endividado.

**Desvios aceitos da implementação:**

1. **Worker próprio.** O job `gov_treasury` roda num worker próprio (`GovTreasuryWorker`), como o `EconomyWorker` do ADR 0008, só com `LW_GOV_ENABLED` e `LW_ECON_ENABLED`. Ele não é enfileirado pelo tick lento, e a causa dos lançamentos é `tick:gov:<semana>` em vez de `tick:slow:<N>`, o que a torna determinística na recuperação, como `tick:econ:<semana>`.
2. **Tabela própria para a E6.** A E6 grava em `gov_treasury_checks (week, seq)`, e não em `economy_checks`, e alerta com `gov.treasury_check_failed`. O `seq` permite rodar de novo a E6 de uma semana reaberta por um lançamento atrasado. A E6 recalcula a `cohort_tax` com as constantes de teto gravadas na semana em `gov_cohort_tax_bases`, e não com a configuração atual.
3. **Prefeitos pelo voto executivo.** No seed, o prefeito de cada município é eleito pela maioria simples do voto executivo do município (a tabela de voto do governador do §3.5). As câmaras saem por D'Hondt sobre o voto legislativo.

## Emenda 2 (03/12/2026): desvios da parte 2 da implementação (F5-14, migração 0036), propostos no PR para o guardião decidir

Projetos de lei, votação, lobby, nomeações e sucessão do estado. O painel, o contrato v0.5 (§5) e o decreto (`budget.decree`) são do #86 (F5-02, migração 0039). As ações `bill.*` e `office.*` da parte 2 ficam em `LAW_ACTIONS` (`lawActions.ts`), funções de domínio com as recusas da lista fechada, para o despacho do painel registrar por nome; a vigência das leis usa a mesma trava consultiva do decreto (`gov:fiscal_params`).

1. **Worker do legislativo, não jobs enfileirados.** As sessões vencidas, as sanções pendentes (governador NPC e sanção tácita) e as posses adiadas rodam numa passada periódica de um worker próprio (`GovLegislatureWorker`, só com `LW_GOV_ENABLED`), como o `GovTreasuryWorker` da Emenda 1. Cada item tem a sua transação e confere o status sob trava antes de mudar, então reprocessar não muda nada. As causas são as do §9 (`job:bill_session:<id>`, `job:gov_appointment:<mandate_id>`). Uma falha grava o alerta `gov.legislature_failed` e não trava os outros itens.
2. **Posição do governador com histórico.** `g(b, t)` é lido de `bill_positions` (só acréscimo): vale a última posição até `t`. O aceite do lobby e a sessão leem a mesma. `bills.governor_position` é só cache. O projeto proposto pelo governador nasce com +1.
3. **Espera da posse em tabela.** `appointment_waits (mandate_id, bill_id, reason)` guarda as sessões que uma nomeação `pending` espera: `vote` (voto prometido na nomeação) ou `deferral` (o adiamento único do §4.4). A posse acontece quando nenhum desses projetos está mais em votação, no instante do fechamento do último.
4. **ε pelo cargo.** `ε = (primeiros 32 bits do md5(semente:office_code:número do projeto) mod (2·ε_max + 1)) − ε_max`, com a semente `LW_GOV_WORLD_SEED` (padrão `livingworld`). A chave do deputado é o `office_code`, não o id do cidadão: dois bancos novos dão o mesmo ε (GOV-07).
5. **Referência das variações.** `P` e `O` comparam o projeto com a linha de maior `id` de `fiscal_params` no instante da conta, a mesma de que a vigência copia (§6.2).
6. **Governador NPC decide no fechamento.** Com governador NPC, o projeto aprovado é sancionado ou vetado no instante do fechamento da votação (sem esperar o prazo de sanção). A sanção tácita do governador jogador tem a causa `bill:<id>:tacit`.
7. **Prazo do `vote` e a sessão.** O job de prazo do ADR 0010 não resolve um `vote` de projeto ainda em votação nem um `vote` cujo devedor já votou: quem resolve é o verificador do voto da sessão.
8. **Presidência na volta do licenciado.** Se o suplente que devolve a cadeira tinha a presidência, ela passa adiante antes de o titular voltar ao exercício, e ele não é candidato nessa troca (a função não volta com ele, §3.3).
9. **Cargo citado na fala.** O fato `office(text)` só reconhece as secretarias do estado, pela área citada (`saúde`, `educação`, `segurança`, `infraestrutura`/`obras`) ou pelo código.

**Fica para depois (não entra na parte 2):** o painel e o contrato v0.5; a explicação do voto pela IA com faixas (a função existe, sem chamada na resposta); o prefeito interino; o governador NPC preencher secretaria vaga; ligar a sucessão à sentença, ao impeachment e à morte; a retenção dos impostos no domicílio; a opinião semanal; as eleições.

## Emenda 3 (05/12/2026): interesses dos personagens no voto e medidas do governo nas relações (etapa 3 da frente de IA, migração 0053)

Até aqui o deputado votava pelo partido (`P`), pela relação com o governador (`R × g`), pela base eleitoral (`O`) e pelos acordos (`A`). Nada era dele. Esta emenda dá a cada personagem político um conjunto de interesses próprios, que entra no voto como o termo `I` e faz as medidas do governo mexerem nas relações (fonte `politics` do ADR 0010 §4.4). É a base do diretor político (etapa 5), que lê os mesmos interesses para decidir o que cada um faz.

**1. Interesses (`npc_interests`).** Uma linha por pessoa e setor: `sector` (as 4 áreas do orçamento ou `taxes`), `stance` (+1 quer mais, −1 quer menos), `weight` (milésimos, 1..1000), `ambition` (0..1000, até onde a pessoa vai pela pauta; não entra no voto, é do diretor político) e `region_code` (a base de deputados e prefeitos). Têm interesses os deputados, secretários, vice e prefeitos NPC; o governador não (é quem as medidas atingem). O motor semeia os interesses de quem ainda não tem e revê os de quem mudou de cargo (`ensureNpcInterests`): um deputado nomeado secretário ganha a área da pasta, e o suplente que assume a cadeira ganha os de deputado. A linha guarda o cargo de origem no fim do `caused_by` (`seed:gov:interests:<cargo>` no seed, `gov:interests:<cargo>` na revisão); quem continua no mesmo cargo não muda. Isso roda só nos caminhos que gravam: o seed, a posse, a sucessão, o fechamento da sessão, o fim da passada do legislativo e a fila das medidas. O cálculo do voto só lê. Derivação (padrão do guardião, revisável; num setor citado por duas fontes vale o maior peso):

| Fonte | Setor | Sentido | Peso |
|---|---|---|---|
| Secretário | a área da pasta | +1 | 900 |
| Partido | cada área de `preferred_areas` | +1 | 600 |
| Partido, `tax_pref ≠ 0` | `taxes` | `tax_pref` | 500 |
| Deputado e prefeito | a necessidade da região: Los Santos `security`, Sandy Shores `infrastructure`, Paleto Bay `health` | +1 | 400 |
| Partido, `spend_pref ≠ 0` | as áreas que sobraram | `spend_pref` | 200 |

A ambição-base é determinística, `300 + (md5(semente:ambition:cidadão) mod 501)`; a pauta da pasta e a da região ganham +100 (até 1000).

**2. O termo I (muda o §4.3).** Para o deputado `d` e o projeto `b`, contra a linha de referência de `fiscal_params` (a mesma de `P` e `O`, Emenda 2 item 5):

```
I(d, b) = trunc( Σ peso_i × sentido_i × direção_i / Σ peso_i )     ∈ [−1000, 1000]; sem interesses, 0
"depois" = os efeitos do projeto aplicados na ordem do array
rel(a, b) = trunc((b − a) × 10000 / a), limitada a ±10000 (bps; a = 0: 0 se b = 0, 10000 se b > 0)
d_taxes  = rel(renda + consumo antes, renda + consumo depois)
d_área   = rel(gasto_total × fatia antes, gasto_total × fatia depois) + d_taxes, limitada a ±10000
direção  = 0 se |d| < 200 (2%: piso de irrelevância)
           taxes: trunc(d × 1000 / 5000)                limitada a ±1000 (linear, satura em 50%)
           área:  trunc(d × |d| × 1000 / 5000²)         limitada a ±1000 (quadrática, satura em 50%)

B (base) = (w_party × P) / 1000 + (w_gov × R × g) / 1000 + (w_base × O) / 1000 + (w_interest × I) / 1000
```

- **Escala (revisão do PR 120, B2).** A direção mede o tamanho da mudança, não só o sinal: um corte de $1 no gasto semanal não conta, e um de metade satura. O imposto é linear (cada ponto da alíquota pesa no bolso). A área é quadrática: a pasta absorve um corte moderado (10% vale 40, ou −10 no voto) e sente muito um corte fundo (30% vale 360; 50% satura). Com isso, um corte moderado do governador passa com reputação boa e o partido alinhado, e um corte grande só com o governador admirado (teste da tabela dos 15 deputados).
- **A receita pesa nas áreas (B1).** A mudança das alíquotas somadas entra na de cada área, na mesma proporção: um corte de imposto tira a receita que sustenta a pasta, mesmo com o gasto nominal igual. Assim, no estado quebrado, o "Alívio no imposto de renda" (14% → 8%, as alíquotas somadas caem 23%) dá −212 à secretária de Infraestrutura, e todos os secretários, o vice, os prefeitos e os deputados da Renova sentem a perda. A receita projetada anda na proporção das alíquotas: a curva da crise (a receita que não acompanha a alíquota) não entra no `I`.
- **O `I` repete o `P` no imposto, de propósito (R7).** O `tax_pref` do partido entra no `P` e também no interesse `taxes` de quem é do partido. A sobreposição é intencional: o `P` é a orientação da bancada e o `I` é o que a pessoa sente. Um deputado do Mercado sem cargo segue a bancada nos dois; um secretário do Mercado pesa também a pasta e a receita dela.
- Peso novo `w_interest` = **250** (milésimos; em `LW_GOV_VOTE_WEIGHTS` e versionado em `gov_rules_versions` com os outros). Com o peso 0, a conta é a do §4.3 original.
- A mesma conta em SQL: `lw_gov_interest_term(efeitos, renda, consumo, gasto, fatias, interesses)` e a `lw_gov_vote_score` de 8 argumentos (com `p_interest`; a de 7 argumentos da 0036 continua igual). A sessão confere `I` e `S` dos dois lados a cada voto (GOV-07), e `bill_votes.inputs` grava `I`.
- O aceite do lobby usa a mesma `S`: um deputado cuja pauta o projeto atende aceita mais fácil, e o que perde com ele pede mais.
- A explicação por faixas (§4.3) ganha `interesse: a favor | contra | neutro`.
- O governador NPC (§4.2) segue sem `I`.

**3. Medidas do governo nas relações (fonte `politics`, ADR 0010 §4.4).** Depois do COMMIT, o `RelationshipEventConsumer` (com a porta do governo, só com `LW_GOV_ENABLED`) lê as medidas que ainda não têm linha em `gov_policy_reactions` e, para cada personagem político com interesses (NPC individualizado e vivo), calcula o impacto `I` entre o antes e o depois:

| Medida | Causa | Instante | Antes → depois | Impacto |
|---|---|---|---|---|
| Lei em vigor, decreto ou outra mudança fiscal | `fiscal:<id>` (linha de `fiscal_params` que não é do seed; `measure` = `law`, `decree` ou `fiscal` pela causa da linha) | segunda-feira 00:00 da `valid_from_week`: a pessoa sente quando a medida passa a valer | a linha anterior → a linha nova | `I` |
| Contingenciamento (`budget.freeze`) e descongelamento | `freeze:<id>` (linha de `gov_budget_freezes`, 0052; `measure` = `decree`) | segunda-feira 00:00 da `valid_from_week` | a lei vigente nessa semana → a mesma lei com a mudança do congelamento, medida contra o gasto da lei (congelar 30% é −30%; descongelar os mesmos 30% é +30%; os impostos não mudam) | `I`; o positivo só até compensar o dano (abaixo) |
| Veto | `bill:<id>:vetoed` | o evento do veto | a linha vigente no veto → o projeto aplicado | `−I` (quem ganharia perde) |

- Votação e rejeição na Assembleia não entram: ali quem decide são os próprios deputados.
- O objeto é o governador em exercício no instante da medida (a coluna Instante acima), não o de quando o consumidor passa: uma sucessão entre a medida e o consumidor não muda a quem ela é atribuída. Uma medida cujo antes e depois não se reconstrói (sem linha fiscal anterior) é registrada com impacto 0 (`none`) e não volta à fila. `|I| ≥ 100`: `policy_benefit` (`trust` +6, `affection` +4) ou `policy_harm` (`trust` −5, `anger` +10, com o rancor saindo da raiva pelo temperamento), em pontos para `|I| = 1000` e proporcionais abaixo disso. `|I| < 100`, sem governador, ou medida mais velha que 7 dias virtuais (ADR 0010 §4.5): nada no par.
- `gov_policy_reactions` (só acréscimo) guarda o que cada um sentiu, inclusive nada (`effect` = `benefit`, `harm`, `none`, `no_object` ou `stale`), com o impacto e a causa: é a fila reconstruível do consumidor e o rastro que o diretor político lê. A entrada do par usa a causa da medida e a chave `<causa>:eff:<sujeito>:<objeto>`, então reprocessar não grava de novo.
- `relationship_entries.source` ganha `politics` (CHECK reescrito com a lista inteira).

- Descongelar só compensa (revisão do PR 120). O impacto positivo de um contingenciamento não passa do dano em confiança que os contingenciamentos do mesmo governador ainda deixam na pessoa:
  - (5 × |I| de cada `harm` − 6 × I de cada `benefit`) ÷ 6, para baixo, cada termo esfriado pela meia-vida da confiança (90 dias por padrão, `LW_REL_TRUST_HALFLIFE_D`) desde quando foi gravado;
  - só conta o que o consumidor grava como `harm` ou `benefit`: |I| no mínimo, com governador, e não mais velho que 7 dias (um congelamento `stale` no mesmo lote não paga o descongelamento; R11).
- Exemplo: congelar 30% da saúde dá −216 ao secretário dela (confiança −1,08, raiva +2,16). Descongelar uma semana depois daria +216, mas fica em 170 (confiança +1,02, o que ainda faltava do corte já esfriado); 13 semanas depois, fica em 89. Congelar em passos abaixo do mínimo (cada um sem efeito no par) e descongelar de uma vez não dá nada.
- O ciclo fecha com a confiança no repouso ou abaixo e a raiva do corte ainda lá (ela esfria em horas). O afeto não fecha: o `policy_harm` não tira afeto e o `policy_benefit` dá +4 por |I| = 1000, então cada ciclo completo deixa afeto positivo (+0,68 com o descongelamento de 170; R13). Fica assim de propósito: é pouco, o afeto esfria, e cada ciclo custa opinião semanal (0052) e a raiva do corte.

**Fica para depois:**
- Interesses de vereadores e de NPCs fora de cargo (empresários, sindicatos).
- Interesses regionais em medidas regionais. Hoje toda medida fiscal é do estado inteiro, e a região só registra a base.
- A curva de Laffer e o comportamento em crise não estão modelados no I. A receita projetada anda na proporção das alíquotas somadas: um aumento de imposto sempre "dá" receita às pastas, mesmo quando, no estado quebrado, a arrecadação de verdade cairia.
- Leis só de imposto ainda não geram reação própria do setor de cada secretário. O secretário sente a lei de imposto só pela receita que ela dá ou tira da pasta (o repasse do B1), não por um interesse em imposto da própria pasta.
- O diretor político (etapa 5), que usa `ambition` e `gov_policy_reactions`.
