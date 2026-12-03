# ADR 0011 — Estrutura institucional e governo jogável no MVP (F5-01, F5-02, esqueleto do F5-03)

- Status: **proposto**. Só documentação; a implementação vem em PRs separados.
- Data: 2026-12-03 (revisado pela revisão do #73: cumulação e trava `office:`, conferências do ledger, incidência dos impostos, sem emendas, mesma conta no aceite e no voto, contrato v0.5, vínculo do jogador, privacidade, padrões do guardião; escopo reduzido pelo guardião)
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
4. **Três partidos fictícios** com 2 preferências cada. A assembleia fica 5 × 5 × 5: o governo precisa negociar.
5. **Projeto de lei com um ciclo só:** proposta → votação → sanção ou veto. Sem comissão nem emendas no MVP. Três tipos de efeito, todos fiscais.
6. **Uma única função `S(d, b, t)`** decide o voto do deputado e o aceite do lobby: partido, relação com o governador (`knownReputation`), base da região e acordos confirmados. **A IA só classifica a fala e explica com faixas; a conta decide.** Carma não entra (REL-27).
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

- `status`: `active`, `on_leave` (deputado licenciado, §3.3) ou `ended`. Um **titular em exercício** por cargo: índice único parcial `(office_code) WHERE status = 'active'`.
- `role`: nulo ou `assembly_president`, **uma função** do mandato de deputado (no máximo um `active` com essa função). Trocar o presidente não abre nem fecha mandato.
- Fim: `term_end`, `criminal_conviction`, `impeachment`, `death`, `resignation`, `dismissed` (secretário), `replaced` (suplente que devolve a cadeira).
- **Mandato eletivo:** `LW_GOV_TERM_DAYS` dias virtuais (padrão do guardião, §14). Secretário: sem prazo, nomeado e exonerado pelo governador.
- O NPC com mandato ganha a ocupação correspondente (`Deputado estadual`, `Prefeito`, `Secretário estadual de …`, `Vice-governador`). Assim o `publicRoleOf` do ADR 0010 já o reconhece como `official`.

### 3.3 Cumulação, suplência e a trava `office:`

- **Sem cumulação no MVP:** um cidadão tem no máximo um mandato `active`.
  - Deputado nomeado secretário: o mandato de deputado vai para `on_leave`, e o **suplente** assume a cadeira com um mandato próprio (`active`, mesma `office_code`). Exonerado, ele volta: o mandato do suplente termina (`replaced`) e o dele volta a `active`. Se ele era o presidente, a função passa adiante (regra abaixo) e não volta com ele.
  - Deputado que sobe a governador pela linha de sucessão: o mandato de deputado termina (`resignation`, causa = a sucessão), e o suplente assume até o fim.
  - Prefeito, vice e governador não podem ser nomeados secretários (`invalid_appointee`).
- **Suplente:** o próximo da lista do partido na região (`party_lists`, gravada pelo seed). Se a lista acabou, um NPC é promovido da coorte da região e filiado ao partido no mesmo COMMIT, com evento demográfico.
- **Presidência da assembleia:** no seed e quando vaga, a função vai para o deputado em exercício do partido com mais cadeiras em exercício. Empate entre partidos: o do governador; depois, a ordem `renova`, `popular`, `mercado`. Dentro do partido, o menor `office_code`.
- **A trava é recalculada, nunca comparada com um id:** a cada posse, licença, volta ou fim de mandato, na mesma transação, `recomputeOfficeLock(cidadão)`:
  - se ele tem mandato `active` ou `on_leave` → `demotion_locked_reason = 'office:<menor id desses mandatos>'`;
  - se não tem e a trava atual começa com `office:` → limpa;
  - a função só escreve se a coluna está nula ou começa com `office:`. Outra trava (`slice_protagonist`, `custody:`) nunca é sobrescrita. A custódia continua garantida pela tabela `custody` (ADR 0009 §6.2), não pelo texto.

### 3.4 Linha de sucessão

- **Estado:** governador → vice → presidente da assembleia (como o ADR 0009 Emenda 1).
- **Município:** sem vice-prefeito. Com o prefeito vago, a câmara agregada "elege" um interino do partido com mais cadeiras nela (empate: a ordem dos partidos do §3.3): o NPC desse partido promovido da coorte do município, até o fim do mandato. É padrão do guardião (§14).
- **Apto** (a mesma definição do ADR 0009): vivo, sem custódia ativa e não afastado (sem mandato encerrado por `criminal_conviction` ou `impeachment` neste ciclo).
- A sucessão grava `office_removed` e `office_succession` no mesmo COMMIT, com `caused_by` = o fato (sentença, morte, impeachment), e roda `recomputeOfficeLock` nos dois cidadãos. O sucessor assume **até a data original**. O cargo que ele deixa (vice) fica vago até a eleição.
- **Secretários na troca de governo:**
  - por **sucessão**: continuam; o novo governador pode exonerar;
  - por **eleição**: todos terminam (`term_end`) na posse do novo governador;
  - **governador NPC** (o vice depois de um afastamento, ou o eleito que venceu o jogador) preenche secretaria vaga por regra: o NPC individualizado e apto do partido dele, sem mandato `active`, com menor id; senão, promove um da coorte.

### 3.5 Seed: a eleição fictícia e o mandato do jogador

O seed grava a eleição `seed_election`, encerrada um dia virtual antes do início do jogo:

- **Governador:** 3 chapas. A do `renova` vence por maioria simples (41% × 35% × 24%), e o vice é dela. O mandato de governador nasce com `holder_citizen_id` nulo e `reserved_for = 'player'`.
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
- **Eleitorado:** adultos com 18 anos ou mais. Em cada célula, `floor(size × 7 / 10)` da faixa `15_24` mais as faixas de 25 anos para cima inteiras, mais os individualizados adultos. Votos válidos = `floor(eleitorado × LW_GOV_TURNOUT_BPS / 10000)`, repartidos pelas porcentagens com o resto pelo maior resto. **Critério do F5-01:** em cada região, votos ≤ eleitorado.
- Os eleitos NPC são **promovidos** das coortes pelo caminho do ADR 0006, com evento demográfico e `recomputeOfficeLock` na mesma transação. O seed é idempotente pela chave `seed:gov:<cargo>`.
- O resultado vira fato `public:` sabido por todas as coortes.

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
| Sanção ou veto | o governador | `LW_GOV_SANCTION_DAYS` (2) | pelo painel. Prazo vencido = sanção tácita. Governador NPC decide por `B` com o partido dele no lugar do deputado (sem `R` nem acordos): sanciona se `B ≥ 0`, veta se não |
| Vigência | motor | semana fiscal seguinte | grava os novos parâmetros (§6.2), `caused_by = bill:<id>:enacted` |

- Cada transição é uma linha em `bill_events` (só acréscimo), com `caused_by`. O status em `bills` é cache.
- Rejeitado ou vetado vai para `archived`; em vigor, para `closed` (os status do `BillFact`). Derrubada de veto fica para depois.

### 4.3 A função `S` (voto e aceite do lobby)

Para o deputado `d`, o projeto `b` e o instante virtual `t`:

```
S(d, b, t) = B(d, b, t) + A(d, b, t) + ε(d, b)

B (base)   = w_party × P(party_d, b) + w_gov × R(d, t) × g(b, t) + w_base × O(region_d, b)
A (acordo) = Σ sobre os acordos de voto de d em b válidos em t:
               sinal(posição) × (w_deal + valor da contrapartida)

voto = yes se S ≥ θ;  no se S ≤ −θ;  abstain no meio
```

- **P ∈ [−1, 1], partido:** a média dos efeitos vistos pelo partido. `set_tax_rate` vale `tax_pref × sinal(Δalíquota)` (`tax_pref` = −1 para quem quer imposto menor); `set_budget_shares`, +1 se aumenta a área preferida e −1 se diminui; `set_spending_total`, `spend_pref × sinal(Δgasto)`.
- **R ∈ [−1, 1], relação com o governador:** a faixa de `knownReputation(d, governador, t)` (ADR 0010 §7.2, #71): `hated` −1, `bad` −0,5, `neutral` 0, `good` 0,5, `admired` 1. Lê o par e as memórias, nunca o carma.
- **g(b, t) ∈ {−1, 0, 1}:** a posição pública do governador (+1 no projeto dele, ou a declarada no painel).
- **O ∈ [−1, 1], base eleitoral:** o que os eleitores da região querem. É a variação do **termo fiscal** da opinião (§7) nas células da região se o projeto entrar em vigor, ponderada pelo tamanho das células, ÷ 10, limitada a ±1. Não depende de quem governa.
- **A, acordos:** um acordo de voto conta enquanto o compromisso `vote` do deputado estiver `open` **e** a contrapartida do jogador, se houver, estiver `open` ou `kept`. Valor da contrapartida: `offer_appointment` = `LW_GOV_OFFER_APPOINT`; sem contrapartida, 0.
- **ε:** desempate determinístico em ±0,02, por hash de `(semente do mundo, d, b)`.
- **Pesos** (versionados em `gov_rules_versions`; cada voto grava a versão e os termos em `inputs`): `w_party` 0,4, `w_gov` 0,3, `w_base` 0,3, `w_deal` 0,25, `LW_GOV_OFFER_APPOINT` 0,25, `θ` 0,1.

**Aceite do lobby (a mesma função):**

- O deputado aceita o pedido de voto (`ask_support` com objeto `vote`, confirmado pelo ADR 0010) quando, no instante `t` do pedido:
  1. `S` calculada **com o acordo proposto já incluído** em `A` dá a posição pedida; **e**
  2. `B + valor da contrapartida ≥ −LW_GOV_DEAL_FLOOR` (0,2), no sentido da posição pedida. Esse é o piso: sem contrapartida, só vira quem já está perto (`B ≥ −0,2`); com um cargo, até `B ≥ −0,45`. **Lobby sem contrapartida é mais fraco.**
- Aceito, a decisão gera o compromisso `vote` do deputado (devedor = deputado, credor = jogador, prazo = fim da votação), e a promessa do jogador gera o compromisso `appoint` dele (prazo `LW_COMMITMENT_DEFAULT_DEADLINE_H`, #71). Recusado, só o ato fica registrado.
- **Na sessão, `S` é a mesma conta.** Com o mundo igual, quem aceitou vota como prometeu. Uma quebra surge só do que mudou entre o aceite e a sessão:
  - **a contrapartida do jogador quebrou** (`appoint` vencido sem nomeação): o acordo deixa de contar, o compromisso do deputado vira `cancelled` (sem carma para ele) e o do jogador fica `broken` (carma −4 dele);
  - **R, O ou g mudaram** (o jogador ofendeu o deputado, outra lei mudou as alíquotas, o governador retirou o apoio): se `S` sair da posição prometida, o `verifyVote` (ADR 0010) marca o compromisso do deputado como `broken`, com efeito no par e carma −4 dele. Abster-se quando prometeu `yes` também quebra.
- **Travas:** a sessão trava só o projeto (`bills … FOR UPDATE`), grava os votos e o resultado. O `verifyVote` de cada voto e o cancelamento dos acordos rodam depois do COMMIT, no `RelationshipEventConsumer`, que trava os cidadãos primeiro (ADR 0010 §8.3).
- **A IA explica com faixas:** ao responder sobre um voto, ela recebe só o voto e faixas (`partido: a favor | contra | neutro`, `relação: <faixa>`, `base: a favor | contra | neutra`, `acordo: sim | não`), nunca os números de `inputs` (ADR 0010 §9).

### 4.4 Lobby: fatos do mundo para o ADR 0010

- `bill(ref)` lê `bills` pelo número (status `voting`, `archived` ou `closed`).
- `office(text)` resolve o cargo pelo título ou código; `speaker_can_appoint` é verdadeiro quando o falante é o governador em exercício e o cargo é `state.secretary.*` vago, ou ocupado por alguém que ele pode exonerar.
- **Cumprimento do `appoint`:** a nomeação pelo painel (§5.3) grava o mandato e o evento `office.appointed`. Quem resolve o compromisso `appoint` é um verificador no `RelationshipEventConsumer`, **depois do COMMIT** (ADR 0010 §6.3), nunca a transação do painel.
- **Propina** (`offer_bribe`) continua sempre recusada no MVP, com o carma e o rastro do ADR 0010.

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
- **Limite de taxa:** o servidor da ponte aceita no máximo `lw_gov_action_rate` ações por jogador por janela (padrão 5 a cada 10 s) e descarta o excesso sem enviar ao motor. O motor repete o limite (`rate_limited`) como defesa.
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
| `bill.propose` | governador em exercício; efeitos da lista fechada; alíquota em `LW_GOV_TAX_MIN_BPS`–`LW_GOV_TAX_MAX_BPS`; no máximo `LW_GOV_OPEN_BILLS_MAX` (3) projetos dele em votação | projeto em `voting` |
| `bill.position` | governador em exercício; projeto em votação | grava `g(b)` |
| `bill.sanction` / `bill.veto` | governador em exercício; projeto `passed` e no prazo | `enacted` ou `vetoed` |
| `budget.decree` | governador em exercício; remaneja entre áreas até `LW_GOV_DECREE_SHIFT_BPS` (500) por área em relação à última lei, sem mudar o total; 1 decreto por semana fiscal | novos `shares_bps` na semana seguinte, `caused_by = decree:<id>` |
| `office.appoint` / `office.dismiss` | governador em exercício; `state.secretary.*`; nomeado NPC individualizado e apto, sem outro mandato `active` exceto o de deputado (que vai para `on_leave`, §3.3) | mandato aberto ou fechado, `recomputeOfficeLock`, evento `office.appointed`/`office.dismissed` |

Recusa volta como `gov.panel` com `notice` e um código da lista fechada: `not_governor`, `out_of_range`, `wrong_phase`, `deadline_passed`, `decree_limit`, `invalid_appointee`, `too_many_bills`, `rate_limited`. Nenhuma recusa grava efeito.

## 6. Orçamento e impostos

### 6.1 Conta

- `government/treasury` do estado: `ensureOwnerAccount({ owner_kind: 'government', owner_id: <jurisdiction_id> })`. Pode ficar negativa (0004): **saldo negativo é a dívida pública**. Juros ficam para depois.
- Municípios não têm tesouro no MVP.

### 6.2 Parâmetros (versionados)

`fiscal_params (valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps, caused_by)`: uma linha por lei ou decreto, valendo da semana fiscal seguinte. O seed grava a primeira (`seed:gov:fiscal`). O fechamento da semana W usa a linha vigente em W, então reprocessar W usa os mesmos parâmetros.

| Parâmetro | Padrão do seed (padrão do guardião, §14) | Faixa |
|---|---|---|
| alíquota de renda | 1.000 bps (10%) | `LW_GOV_TAX_MIN_BPS`–`LW_GOV_TAX_MAX_BPS` (0–4.000) |
| alíquota de consumo | 800 bps (8%) | mesma |
| gasto semanal | receita estimada do seed, arredondada para 100 | ≥ 0 |
| áreas | `security` 30%, `health` 25%, `education` 25%, `infrastructure` 20% | soma 10.000 |

Arredondamento: todo valor de imposto e gasto é `floor` para múltiplo de 100 (o Qbox só aceita dólar inteiro, ADR 0008 §4).

### 6.3 Incidência (sem ambiguidade)

**Imposto de renda, retido no salário.** No fechamento da semana W, logo depois de cada `econ:wage:<occupation_id>:<n>` creditado no domicílio e **antes** de qualquer dívida ou despesa:

- `imposto = floor100(salário × income_tax_bps / 10000)`, transferido domicílio → tesouro, chave `gov:tax:income:<occupation_id>:<n>`, causa `tick:slow:<N>`;
- o salário acabou de entrar, então o saldo sempre cobre: nunca há dívida de imposto;
- o salário que vira atraso (`abstract_wage_arrears`, ADR 0008 §3.5) paga o imposto quando for pago, com a mesma chave do período.

**Imposto de consumo, por fora e só sobre o que foi pago.** Para cada categoria de despesa da semana (aluguel, comida, transporte, combustível), na ordem do ADR 0008 §4:

- com preço `p` e disponível `a`, o domicílio paga `x` = o maior múltiplo de 100 com `x ≤ p` e `x + floor100(x × r) ≤ a`, com `r = consumption_tax_bps / 10000`;
- `x` vai ao `sinkToWorld` (`econ:expense:…`, como hoje) e `floor100(x × r)` ao tesouro (`gov:tax:consumption:<household_id>:<categoria>:<semana>`);
- o que faltou (`p − x`) vira dívida **da despesa**, como no ADR 0008 §6. **Não há dívida de imposto**, e a quitação posterior da dívida (`econ:debt:`) não paga imposto no MVP;
- como o imposto é por fora, a mesma despesa custa `p × (1 + r)`: subir a alíquota pesa de fato no domicílio, e isso justifica o termo da faixa `low` na opinião (§7).

**Receita das coortes (a única emissão nova).** As coortes estão fora do ledger (ADR 0008 §8), então a receita delas nasce como emissão `sys:world` → tesouro, chave `gov:cohort_tax:<region>:<semana>`, causa `tick:slow:<N>`:

- **Base de consumo:** Σ `cohort_consumption.amount_cents` da região e semana (ADR 0008 §8).
- **Base de renda (definição nova, determinística):** Σ sobre as células `employed` da região, no fim da semana, de `size × LW_GOV_COHORT_WAGE[income_band]`, com uma tabela semanal por faixa de renda (`low`, `mid`, `high`) em centavos, múltiplos de 100.
- **Valor:** `floor100(base_consumo × consumption_tax_bps / 10000) + floor100(base_renda × income_tax_bps / 10000)`, com os `fiscal_params` de W.
- **Teto derivado, não calibrado:** `teto(região, W) = floor100(Σ_células size × consumo_per_capita_máximo × LW_GOV_TAX_MAX_BPS / 10000) + floor100(Σ_employed size × max(LW_GOV_COHORT_WAGE) × LW_GOV_TAX_MAX_BPS / 10000)`, onde `consumo_per_capita_máximo` é o maior valor da tabela de consumo das coortes do ADR 0008. Com as tabelas coerentes, o valor nunca passa do teto. Se passar (configuração errada), emite só até o teto e grava o alerta `gov.cohort_tax_cap_exceeded`; o excedente não é emitido nem guardado.
- As duas bases, as alíquotas, o teto e o valor ficam em `gov_cohort_tax_bases (region_code, week, consumption_cents, income_cents, consumption_tax_bps, income_tax_bps, cap_cents, amount_cents)`, para a conferência recalcular.
- `lw_world_tick_issue_key_allowed` passa a aceitar `^gov:cohort_tax:\S`. Nenhuma outra família `gov:` emite: `gov:spend:` com causa `tick:` como chave de emissão é recusado no COMMIT.

**Gasto por área:** tesouro → `sinkToWorld`, chave `gov:spend:<area>:<semana>`, valor `floor100(spending_weekly_cents × share / 10000)`.

Projetos e decretos **nunca** lançam dinheiro: só mudam `fiscal_params`. Quem lança é o fechamento semanal, com chave por semana, e reprocessar não duplica.

### 6.4 Conferências (ampliam o ADR 0008 §9)

- **E1 (ampliada):** toda emissão com causa `tick:` da semana tem chave `econ:wage:`, `econ:endow:` **ou `gov:cohort_tax:`**.
- **E5 (ampliada), sobre as contas de NPC:** ΔM_ativo = emitido + entrada líquida do jogador − absorvido (`sinkToWorld` da economia) **− impostos pagos ao governo (Σ `gov:tax:income:` + Σ `gov:tax:consumption:`)** − Δcongelado. A `gov:cohort_tax:` e o `gov:spend:` **não entram**, porque não tocam conta de NPC. A faixa per capita da E5 usa o mesmo ΔM_ativo.
- **E6 (nova), tesouro, exata:** Δsaldo do tesouro na semana = Σ `gov:cohort_tax:` + Σ `gov:tax:income:` + Σ `gov:tax:consumption:` − Σ `gov:spend:`. Além disso, para cada região, a `gov:cohort_tax:` da semana é igual ao valor recalculado de `gov_cohort_tax_bases` com o `fiscal_params` de W e ≤ o teto. Divergência grava `economy_checks` com `ok = false` e `system_alerts`.

## 7. Opinião das coortes (pesquisa)

Semanal, por município × faixa de renda (`low`, `mid`, `high`), em `opinion_snapshots (region_code, income_band, week, approval, inputs, rules_version)`:

```
approval = clamp( base(região, faixa)
                + fiscal(região, faixa, W)
                + fatos_publicos(região),
           −100, 100)

fiscal = − k_tax × Σ_imposto (alíquota_W − alíquota_seed) / 100 × peso(faixa, imposto)
         + k_spend × Σ_área (gasto_per_capita_área_W / gasto_per_capita_área_seed − 1) × pref(faixa, área)
```

- **base:** a aprovação no seed, derivada do voto para governador na região (a fatia do `renova` reescalada para −100..100), igual para as três faixas.
- **Pesos:** o imposto de renda pesa mais para `mid` e `high`; o de consumo, para `low`. A preferência por área é uma tabela fixa por faixa. Tudo em `gov_rules_versions`.
- **fatos_publicos:** fatos `public:` que chegaram à região pelo caminho de notícias (ADR 0010 §7.2), com `moral_weight × LW_REP_MEMORY_SCALE`. No MVP, o único é o resultado da eleição, já embutido na `base`; notícias e escândalos entram com o ADR de imprensa.
- **Carma nunca entra** (REL-27). Nada por indivíduo no MVP.
- A mesma função dá o termo `O` do §4.3 (a variação do `fiscal` com os parâmetros do projeto).
- Efeito defasado por curva e indicadores macro ficam para depois.

## 8. Eleições (esqueleto; a implementação é do F5-03)

- `elections (id, kind, election_virtual, offices, status)`. A próxima eleição geral nasce na posse, com data = fim do mandato.
- **Voto por coorte:** cada célula adulta (região × faixa etária × renda) distribui os votos entre as chapas, partindo da aprovação da célula (§7) para a chapa da situação e de uma afinidade fixa partido × faixa para as outras. Determinístico, sem sorteio por eleitor. Empate de votos: a chapa da situação.
- **O jogador pode perder:** é candidato do `renova` e disputa pela mesma conta.
- **Regra E1 (ADR 0009 Emenda 1):** a candidatura do jogador nunca é bloqueada por condenação, custódia aberta (`serving`), ficha, impeachment ou carma. Inelegibilidade de NPC fica para o F5-03.
- **Fora do MVP:** campanha, debates, pesquisas eleitorais, 2º turno, voto individual, troca de partido, coligações.

## 9. Causalidade, idempotência, travas e privacidade

- Causas: `seed:gov:`, `event:<id>` (vínculo no `player.loaded`, ação do painel), `bill:<id>:<fase>`, `decree:<id>`, `job:bill_session:<id>`, `sentence:<id>`.
- Ação do painel: idempotente pelo `id` do evento. Sessão: pelo par `(bill, fase)`. Lançamentos: chave por semana.
- **Ordem de travas:** cidadãos → pares → compromissos → mandatos e projetos (por id) → contas do ledger. Posse, licença, sucessão e nomeação travam o cidadão e depois o mandato. A sessão trava só o projeto.
- **`/metrics`:** só contagens globais, sem pessoa nem tipo de ação: `gov_bills_total{status}`, `gov_votes_total{vote}`, `gov_actions_total{result}` (`ok` | `rejected`), `gov_cohort_tax_cap_exceeded_total`. Nada de votos nominais, pesquisa por célula ou dinheiro de domicílio.
- **IA:** recebe só faixas (§4.3), nunca `inputs` nem carma.

## 10. Configuração

| Env | Padrão | Uso |
|---|---|---|
| `LW_GOV_ENABLED` | `false` | liga sessões, impostos, opinião e painel (o seed roda do mesmo jeito) |
| `LW_GOV_PLAYER_CITIZENID` | vazio | se dado, só esse `citizenid` vincula o mandato reservado |
| `LW_GOV_TERM_DAYS` | `28` | mandato eletivo, dias virtuais (padrão do guardião) |
| `LW_GOV_TURNOUT_BPS` | `7000` | comparecimento |
| `LW_GOV_VOTING_DAYS` / `_SANCTION_DAYS` | `2` / `2` | prazos do §4.2 |
| `LW_GOV_VOTE_WEIGHTS` | `{"party":0.4,"gov":0.3,"base":0.3,"deal":0.25,"theta":0.1}` | §4.3 (versionado) |
| `LW_GOV_OFFER_APPOINT` / `LW_GOV_DEAL_FLOOR` | `0.25` / `0.2` | contrapartida e piso do aceite |
| `LW_GOV_TAX_MIN_BPS` / `_MAX_BPS` | `0` / `4000` | faixa das alíquotas e base do teto |
| `LW_GOV_DECREE_SHIFT_BPS` | `500` | remanejamento por decreto |
| `LW_GOV_OPEN_BILLS_MAX` | `3` | projetos do governador em votação ao mesmo tempo |
| `LW_GOV_COHORT_WAGE` | `{"low":30000,"mid":60000,"high":120000}` (centavos por semana, ilustrativo) | base de renda das coortes |
| `lw_gov_action_rate` (convar da ponte) | `5/10s` | limite de taxa do `gov.action` |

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
               spend_pref smallint CHECK (spend_pref BETWEEN -1 AND 1), preferred_area text)
party_affiliations (citizen_id uuid, party_code text, valid_from timestamptz, valid_to timestamptz NULL,
                    caused_by text CHECK (lw_caused_by_ok(caused_by)))       -- 1 vigente por cidadão
party_lists   (region_code text, party_code text, rank smallint, citizen_id uuid NULL, legislative_votes int,
               PRIMARY KEY (region_code, party_code, rank))                  -- eleitos e suplentes do seed
council_seats (region_code text, party_code text, seats smallint, PRIMARY KEY (region_code, party_code))
offices       (code text PK, kind text, elected boolean)
mandates      (id uuid PK, office_code text, holder_citizen_id uuid NULL, reserved_for text NULL
                 CHECK (reserved_for IN ('player')),
               party_code text NULL, role text NULL CHECK (role IN ('assembly_president')),
               status text CHECK (status IN ('active','on_leave','ended')),
               started_virtual timestamptz, ends_virtual timestamptz NULL, ended_virtual timestamptz NULL,
               ended_reason text NULL CHECK (ended_reason IN ('term_end','criminal_conviction','impeachment',
                 'death','resignation','dismissed','replaced')),
               caused_by text,
               CHECK (holder_citizen_id IS NOT NULL OR reserved_for IS NOT NULL))
  -- únicos parciais: (office_code) WHERE status = 'active'; (holder_citizen_id) WHERE status = 'active';
  --                  (role) WHERE role IS NOT NULL AND status = 'active'
bills         (id uuid PK, number int UNIQUE, author_ref text, title text, effects jsonb, status text,
               governor_position smallint NULL, phase_deadline_virtual timestamptz NULL)  -- cache
bill_events   (seq bigserial, bill_id uuid, status text, caused_by text, virtual_time timestamptz,
               UNIQUE (bill_id, status))                                     -- só acréscimo
bill_votes    (bill_id uuid, deputy_citizen_id uuid, vote text CHECK (vote IN ('yes','no','abstain')),
               inputs jsonb, rules_version smallint, virtual_time timestamptz,
               PRIMARY KEY (bill_id, deputy_citizen_id))                      -- só acréscimo
gov_rules_versions (version smallint PK, config_hash text UNIQUE, config jsonb)
fiscal_params (valid_from_week text PK, income_tax_bps int, consumption_tax_bps int,
               spending_weekly_cents bigint, shares_bps jsonb, caused_by text)
gov_cohort_tax_bases (region_code text, week text, consumption_cents bigint, income_cents bigint,
                      consumption_tax_bps int, income_tax_bps int, cap_cents bigint, amount_cents bigint,
                      PRIMARY KEY (region_code, week))
gov_actions   (event_id uuid PK, citizen_id uuid, action text, params jsonb, result text,
               reason_code text NULL, panel jsonb, created_virtual timestamptz)
opinion_snapshots (region_code text, income_band text, week text, approval smallint, inputs jsonb,
                   rules_version smallint, PRIMARY KEY (region_code, income_band, week))
elections     (id uuid PK, kind text, election_virtual timestamptz, offices text[],
               status text CHECK (status IN ('scheduled','closed')))
election_results (election_id uuid, office_code text, region_code text, candidate_ref text,
                  party_code text, votes int CHECK (votes >= 0))              -- candidate_ref: mandate:<id> | citizen:<id>
-- ledger: lw_world_tick_issue_key_allowed aceita também '^gov:cohort_tax:\S' (ADR 0008 §2.1)
-- world_events: office_removed, office_succession, office.appointed, office.dismissed, bill.*, gov.action
```

A migração do esquema **não** insere NPC. O seed promove os eleitos pelo caminho do ADR 0006, com evento demográfico.

## 13. Testes de aceitação

| Id | Dado | Quando | Então |
|---|---|---|---|
| GOV-01 | banco novo | roda o seed, depois o primeiro `player.loaded` | antes do login: o mandato de governador existe com `reserved_for = 'player'` e sem titular; vice, 3 prefeitos, 15 deputados (5 × 5 × 5) e 4 secretários são NPCs com `office:<mandate_id>`; câmaras só em `council_seats`; votos ≤ eleitorado em cada região. Depois do login: o jogador é o titular, com trava `office:`. Rodar o seed de novo ou reprocessar o evento não muda nada |
| GOV-02 | o mandato já vinculado | `player.loaded` de um 2º personagem do Qbox | nada muda; o 2º personagem recebe o painel só de leitura com `not_governor`. Com `LW_GOV_PLAYER_CITIZENID`, só aquele `citizenid` vincula |
| GOV-03 | os votos legislativos do seed | D'Hondt por região | 3/3/3, 1/1/1 e 1/1/1, iguais à tabela do §3.5 |
| GOV-04 | deputado com a função de presidente | é nomeado secretário; depois exonerado | o mandato de deputado vai para `on_leave` e o suplente assume; a presidência passa pela regra do §3.3 e não volta; a trava dele continua `office:` (secretário, depois deputado); a do suplente some quando ele devolve a cadeira (`replaced`); outra trava (`custody:`) nunca é sobrescrita |
| GOV-05 | o governador condenado com trânsito em julgado (ADR 0009) | sucessão | o vice assume até a data original; sem vice apto, o presidente da assembleia, cuja cadeira vai ao suplente; os secretários continuam; o vice NPC sanciona ou veta pela regra do §4.2 |
| GOV-06 | o jogador afastado (GOV-05) | `gov.action bill.sanction` | recusado com `not_governor`, nada gravado; o painel dele fica só de leitura |
| GOV-07 | um projeto em votação e os mesmos insumos | a sessão roda em dois bancos novos | votos, `inputs` e resultado idênticos; empate é rejeitado; a IA desligada não muda nada |
| GOV-08 | deputado com `B = −0,3`, sem acordo | o jogador pede o voto sem contrapartida; depois oferece a secretaria de saúde | o pedido sozinho é recusado (piso: −0,3 < −0,2); com o cargo, aceito (`S = −0,3 + 0,25 + 0,25 = 0,2 ≥ θ`; piso −0,05 ≥ −0,2). Sem mudança no mundo, na sessão `S` é a mesma e ele vota `yes`; o `verifyVote` marca `kept` |
| GOV-09 | o acordo do GOV-08, e a nomeação não acontece no prazo | sessão | o `appoint` do jogador fica `broken` (carma −4 dele), o compromisso do deputado vira `cancelled` (sem carma), e o voto dele sai de `B` (`no`) |
| GOV-10 | o acordo do GOV-08, e o jogador ameaça o deputado até `knownReputation` = `hated` antes da sessão (`g` = +1) | sessão | `S = −0,3 − 0,3 + 0,5 = −0,1` → `abstain`; o compromisso do deputado fica `broken`, com efeito no par e carma −4 dele |
| GOV-11 | `gov.action bill.propose` com o mesmo `id` reentregue pela fila; e um evento com `citizenid` diferente do `source` | o motor processa | um projeto só, mesmo `gov.panel`; o `citizenid` gravado é o do servidor da ponte (teste busted: o do cliente é ignorado); a 6ª ação em 10 s não chega ao motor; alíquota fora da faixa → `out_of_range`, nada gravado |
| GOV-12 | ponte com `LW_BRIDGE_CONTRACT_VERSION` = 0.4 | o jogador entra | nenhum `gov.panel` emitido, alerta `gov.panel_unsupported`; sessões e impostos seguem. Com a v0.5 e o jogador offline, `gov.panel` termina em `rejected player_offline` |
| GOV-13 | lei sancionada que sobe o imposto de consumo; um domicílio sem saldo para tudo | fechamento da semana seguinte | o domicílio paga `x` + `floor100(x × r)`, o que faltou vira dívida **da despesa** e nenhuma dívida de imposto; o imposto de renda sai logo depois do salário; reprocessar a semana não duplica |
| GOV-14 | uma semana com impostos e `gov:cohort_tax:` | conferência | E1 aceita `gov:cohort_tax:`; E5 fecha exata com o termo de impostos pagos ao governo e sem a `cohort_tax`; E6 fecha exata, e a `cohort_tax` de cada região é igual à recalculada de `gov_cohort_tax_bases` e ≤ o teto. Uma semana recuperada atrasada dá o mesmo resultado |
| GOV-15 | `issueFromWorld` com causa `tick:` e chave `gov:spend:x`; e uma `LW_GOV_COHORT_WAGE` acima da tabela que gerou o teto | COMMIT; fechamento | a primeira é recusada por `lw_ledger_check_restricted`; na segunda, emite só até o teto e grava `gov.cohort_tax_cap_exceeded` |
| GOV-16 | os mesmos parâmetros | a opinião é calculada duas vezes | valores e `inputs` idênticos; uma lei que sobe o imposto de consumo baixa a pesquisa da faixa `low` e o termo `O` dos deputados da região |
| GOV-17 | o código deste ADR | teste de arquitetura | nenhum módulo de voto, opinião, pesquisa ou eleição importa o leitor de `karma_entries` (REL-27) |
| GOV-18 | o jogador condenado, com custódia `serving`, e outro cenário com impeachment | registra a candidatura | aceita nos dois (regra E1), como o teste 36 do ADR 0009 |
| GOV-19 | uma sessão com votos e ações do painel | `/metrics` | só as contagens do §9, sem id, nome, voto nominal, ação por tipo nem valor |

## 14. Padrões do guardião, revisáveis pelo usuário

Mesma convenção da Emenda 1 do ADR 0009: o guardião fixou estes valores para o MVP andar; o usuário pode mudar qualquer um sem reabrir o resto do desenho. Até a resposta do usuário, valem os padrões.

| Item | Padrão | Alternativas |
|---|---|---|
| Duração do mandato | 28 dias virtuais (com `LW_TIME_SCALE=1`, uma eleição por mês real) | mais curto para testar eleições, mais longo para governar |
| Assembleia | 15 deputados, 9/3/3, **5 × 5 × 5** sem maioria | 6 × 5 × 4 (governo mais forte) |
| Partidos | 3: `renova` (governo, neutro em imposto, infraestrutura), `popular` (aceita imposto maior, saúde e educação), `mercado` (imposto menor, segurança) | outros nomes ou ênfases |
| Alíquotas e áreas do seed | renda 10%, consumo 8%; segurança 30%, saúde 25%, educação 25%, infraestrutura 20% | — |
| Secretarias | 4 (as áreas acima) | mais pastas depois |
| Painel | menus do `ox_lib` (`/governo`) | tablet NUI (depois) |
| Câmaras | agregadas, só bancadas | vereadores individualizados (depois) |
| Sucessão municipal | interino do maior partido da câmara | vice-prefeito |

## 15. Riscos

- **Calibração:** pesos do voto, elasticidades da opinião, tabela de renda das coortes e gasto do seed são de partida. O primeiro PR de implementação mede o tesouro e a pesquisa em 8 semanas simuladas antes de ligar `LW_GOV_ENABLED`.
- **Assembleia travada:** com 5 × 5 × 5, o governo depende de lobby. Se travar demais na prática, o usuário muda o padrão (§14).
- **Painel por menus:** funcional, mas sem gráficos; o histórico mostra números.
- **Dependência do #71:** sem ele no `main`, o lobby e o `verifyVote` não existem.

## 16. Consequências

- O ADR 0010 ganha os fatos que faltavam (`bill`, `office`) e o verificador de `appoint`, e passa a verificar `vote` de verdade.
- O ADR 0008 ganha a família de emissão `gov:cohort_tax:`, os impostos como transferências no fechamento, as conferências E1/E5 ampliadas e a E6.
- O ADR 0009 Emenda 1 ganha a linha de sucessão completa do estado. O contrato ganha a v0.5.
- A pendência do #44 (trava `office:`) é resolvida com o recálculo do §3.3.
