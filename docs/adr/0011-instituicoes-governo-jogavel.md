# ADR 0011 — Estrutura institucional e governo jogável no MVP (F5-01, F5-02, esqueleto do F5-03)

- Status: **proposto**. Só documentação; a implementação vem em PRs separados, com migração reservada na hora.
- Data: 2026-12-03
- Migração da implementação: **nenhum número reservado**. O §12 traz só o esquema proposto; a próxima livre hoje é a 0033.
- Origem: `docs/BACKLOG.md`, "Decisões de produto registradas" (um único jogador; o jogador começa como governador eleito no 1º mandato e pode perder; estado, municípios, distritos e assembleia; referência de design de simuladores de governo; governo jogável; governador condenado). Pedido do usuário: **simplificar, sem fazer um monstro**.
- Contexto no plano: PLAN.md §3 (IA propõe, regras validam; causalidade; ledger; tempo virtual); documento §9 (governo e economia), §10 (política).
- Encaixa em: ADR 0006 (regiões, coortes, promoção e trava `office:`); ADR 0008 (ledger da economia, fechamento semanal, `cohort_consumption`, lista fechada de emissões); ADR 0009 com a Emenda 1 (afastamento do governador condenado, posse do vice, regra E1 de elegibilidade); ADR 0010 partes 1 e 2 (atos `ask_support`, `offer_appointment`, `offer_amendment`, `promise`; objetos `vote`, `appoint`, `amend`; compromissos e `verifyVote`; `knownReputation`; REL-27).

## 1. Contexto

### 1.1 O que já existe

| Peça | Onde | Uso aqui |
|---|---|---|
| Regiões `los_santos`, `sandy_shores`; coortes por região, faixa etária, sexo, renda e situação de trabalho | 0017 (ADR 0006) | Municípios e eleitorado. `paleto_bay` ainda não existe. |
| Trava `demotion_locked_reason = office:<mandate_id>` | ADR 0006, pendência do #44 | Titular de cargo não é rebaixado. |
| Ledger de dupla entrada; contas `owner_kind = 'government'` já permitidas e livres para ficar negativas | 0001, 0004 | Tesouro do estado e dos municípios; saldo negativo = dívida pública. |
| Fechamento semanal do domicílio (salário `econ:wage:`, despesas `econ:expense:`), `cohort_consumption`, lista fechada de emissões `tick:` | ADR 0008, 0023 | Base dos impostos. |
| Atos políticos, R-REL-02 com `BillFact`/`office()`, compromissos `vote`/`appoint`/`amend`, `verifyVote`, `knownReputation` | ADR 0010, #68, #71 | Lobby e voto dos deputados. Hoje `bill()` e `office()` devolvem sempre `null`. |
| Afastamento por condenação, posse do vice, presidente da assembleia como 3º na linha, regra E1 | ADR 0009 Emenda 1 | Linha de sucessão do §3.4. |

### 1.2 O que falta

Cargos e mandatos, partidos, projetos de lei, orçamento e impostos ligados ao ledger, opinião das coortes, o painel do governador e o esqueleto das eleições. Este ADR define o **mínimo jogável** de cada um e lista o que fica para depois (§11).

## 2. Decisões em uma frase cada

1. **Um estado, três municípios, distritos:** `san_andreas` com governador e vice; Los Santos, Sandy Shores e Paleto Bay (as regiões do ADR 0006) com prefeito e câmara; distritos dentro de cada município, só como rótulo no MVP.
2. **O jogador é o governador eleito no 1º mandato**, pelo seed de uma eleição fictícia já ocorrida, com votos e histórico, e não por um cargo fixo. Ele pode perder a próxima eleição.
3. **Todos os outros cargos são NPCs individualizados** com mandato e trava `office:`. Assembleia de 15 deputados por região (9, 3, 3), câmaras de 9, 5 e 5 vereadores, e 4 secretários nomeados pelo governador.
4. **Três partidos fictícios**, cada um com 3 números de preferência (imposto e duas áreas de gasto). Nenhum tem maioria sozinho: o governador precisa negociar.
5. **Projeto de lei com um ciclo só:** proposta → comissão (opcional) → votação → sanção ou veto. Só três tipos de efeito, todos fiscais e tipados.
6. **O voto do deputado NPC é uma conta determinística** com partido, relação com o governador (`knownReputation`, ADR 0010), opinião das coortes da região dele e o compromisso de voto confirmado por lobby. **A IA só propõe e explica; a conta decide.** Carma não entra (REL-27).
7. **Orçamento e impostos com quatro parâmetros:** alíquota de renda, alíquota de consumo, gasto semanal total e a divisão por 4 áreas. Toda receita e despesa passa pelo ledger do ADR 0008.
8. **Opinião por coorte** (região × faixa de renda), semanal, por regra fiscal. Alimenta o voto dos deputados e, depois, a eleição.
9. **Painel do governador na ponte** (`/governo`, menus do `ox_lib` no `lw_bridge`), com o evento `gov.action` e o comando `gov.panel`. Lobby continua pelo celular (npwd) ou presencial, pelo turno do agente.
10. **Eleições só no esqueleto:** data, cargos em disputa e a regra do voto por coorte. A campanha e a apuração ficam no F5-03.

## 3. Estrutura institucional

### 3.1 Jurisdições e distritos

| Código | Tipo | Executivo | Legislativo |
|---|---|---|---|
| `san_andreas` | estado | governador + vice | assembleia estadual (15 deputados) |
| `los_santos` | município | prefeito | câmara (9 vereadores) |
| `sandy_shores` | município | prefeito | câmara (5 vereadores) |
| `paleto_bay` | município | prefeito | câmara (5 vereadores) |

- O município **é** a região do ADR 0006 (`jurisdictions.region_code`). `paleto_bay` entra em `regions`, com coortes semeadas pelo mesmo caminho do F3-01 (evento demográfico, regra 7 do MIGRATIONS.md).
- **Distritos:** `districts (code, region_code, name, population_share)`, 3 a 5 por município. No MVP servem de rótulo (lugar, domicílio, resultado eleitoral por distrito no seed). Opinião e zona eleitoral por distrito ficam para depois (§11).

### 3.2 Cargos e mandatos

Códigos de cargo (`offices.code`), lista fechada:

- Estado: `state.governor`, `state.vice_governor`, `state.secretary.<area>` (as 4 áreas do §6), `state.deputy.<region>.<n>`, `state.assembly_president` (função de um deputado, eleito pelos pares no seed).
- Município: `city.<region>.mayor`, `city.<region>.councilor.<n>`, `city.<region>.council_president`.

`mandates (id, office_code, holder_citizen_id, party_code, started_virtual, ends_virtual, ended_virtual, ended_reason, caused_by)`:

- Um titular vigente por cargo (índice único parcial `WHERE ended_virtual IS NULL`).
- Cargo eletivo: termina em `ends_virtual` (fim do mandato) ou antes, por `criminal_conviction`, `impeachment`, `death` ou `resignation`. Secretário: nomeado e exonerado pelo governador, sem prazo.
- **Posse:** grava `demotion_locked_reason = office:<mandate_id>` no titular NPC. **Fim:** limpa a trava, se ela ainda for dele. Essa é a pendência do #44.
- **Mandato:** `LW_GOV_TERM_DAYS` dias virtuais (padrão 28). Com `LW_TIME_SCALE=1`, são quatro semanas reais por mandato. Esse padrão é para calibrar com o usuário.
- O NPC com mandato ganha a ocupação correspondente (`Governador`, `Deputado estadual`, `Prefeito`, `Vereador`, `Secretário estadual de …`). Assim o `publicRoleOf` do ADR 0010 já o reconhece como `official`.

### 3.3 Partidos

Três partidos fictícios, sem nome, sigla ou símbolo de partido real:

| Código | Nome | `tax_pref` | Gasto preferido | Papel no seed |
|---|---|---|---|---|
| `renova` | Renova San Andreas | 0 (neutro) | infraestrutura | partido do governador |
| `popular` | Frente Popular | +1 (aceita imposto maior) | saúde, educação | oposição |
| `mercado` | Liga do Livre Mercado | −1 (quer imposto menor) | segurança | oposição |

- `party_affiliations (citizen_id, party_code, valid_from, valid_to, caused_by)`: um partido vigente por pessoa. Trocar de partido fica fora do MVP.
- **Orientação da bancada** em cada projeto: a conta do §4.3 com só o termo do partido, gravada no projeto quando ele vai a voto.

### 3.4 Linha de sucessão

- **Estado:** governador → vice → presidente da assembleia. Isso fecha o "detalhe para o F5" do ADR 0009 Emenda 1.
- **Município:** prefeito → presidente da câmara (não há vice-prefeito no MVP).
- A sucessão grava `office_removed` e `office_succession` no mesmo COMMIT, com `caused_by` = o fato que causou (sentença, morte, impeachment). O sucessor assume **até a data original** do mandato. A cadeira que ele deixa (vice ou presidente da assembleia) fica vaga até a eleição.
- "Apto" = vivo, sem custódia ativa e sem mandato encerrado por condenação. O ADR 0009 já usa essa definição.

### 3.5 Seed: a eleição fictícia já ocorrida

O seed grava uma eleição `seed_election` encerrada um dia virtual antes do início do jogo, com resultado por município e distrito:

- **Governador:** 3 candidatos, um por partido. O do `renova` (o jogador) vence por maioria simples, por exemplo 41% × 35% × 24%. O vice é da chapa dele.
- **Assembleia:** cadeiras por região pelo método D'Hondt sobre os votos de cada partido na região. O seed é escolhido para dar **5 × 5 × 5**, então o governo não tem maioria (8 votos).
- **Prefeitos e câmaras:** maioria simples e D'Hondt por município.
- **Eleitorado:** adultos com 18 anos ou mais. Em cada célula, conta a faixa `15_24` × 7/10 e as faixas de 25 anos para cima inteiras, mais os individualizados adultos. Comparecimento `LW_GOV_TURNOUT` (padrão 0,7). **Critério do F5-01:** em cada região e distrito, votos ≤ eleitorado.
- Os eleitos NPC são **promovidos** das coortes pelo caminho do ADR 0006, com evento demográfico na mesma transação. O seed é idempotente pela chave `seed:gov:<cargo>`.
- O histórico (votos por candidato, região e distrito) fica em `election_results` e vira fato `public:` sabido por todas as coortes.

## 4. Projeto de lei

### 4.1 Tipos de efeito (lista fechada no MVP)

| `effect.kind` | Campos | O que muda ao entrar em vigor |
|---|---|---|
| `set_tax_rate` | `tax` (`income` \| `consumption`), `rate_bps` | a alíquota, na semana fiscal seguinte |
| `set_spending_total` | `weekly_cents` | o gasto semanal total do estado |
| `set_budget_shares` | `shares_bps` por área (soma 10.000) | a divisão do gasto pelas 4 áreas |

Um projeto tem de 1 a 3 efeitos e um título curto. Projeto sem efeito fiscal ("simbólico") fica para depois.

### 4.2 Ciclo

```
draft → [committee] → voting → passed → enacted
                           ↘ rejected  ↘ vetoed
```

| Fase | Quem | Prazo (dias virtuais) | Regra |
|---|---|---|---|
| Proposta | o governador (painel) ou um deputado NPC (só os 2 projetos do seed no MVP) | — | número sequencial (`bills.number`, o `bill_ref` do ADR 0010) |
| Comissão (opcional) | o relator: um deputado sorteado pela semente do projeto | `LW_GOV_COMMITTEE_DAYS` (2) | o parecer é a conta do §4.3 para o relator; só informa, não decide. Emendas (`offer_amendment`) só aqui. `BillFact.status = 'open_for_amendments'` |
| Votação | os 15 deputados | `LW_GOV_VOTING_DAYS` (1) | um job abre e fecha a sessão. Aprova com maioria simples dos votos `yes` contra `no`; abstenção não conta. `BillFact.status = 'voting'` |
| Sanção ou veto | o governador | `LW_GOV_SANCTION_DAYS` (2) | pelo painel. Prazo vencido = sanção tácita. Se o governador for NPC (o vice depois de um afastamento), decide pela conta do §4.3 com o partido dele |
| Vigência | motor | semana fiscal seguinte | grava os novos parâmetros (§6.2) com `caused_by = bill:<id>:enacted` |

- Cada transição é uma linha em `bill_events` (só acréscimo), com `caused_by`. O status em `bills` é cache dessas linhas.
- Projeto rejeitado ou vetado vai para `archived`; projeto em vigor, para `closed` (os status do `BillFact`). **Derrubada de veto fica fora do MVP.**

### 4.3 Voto do deputado NPC (regra, sem IA)

Para o deputado `d` e o projeto `b`, no instante virtual `t` da sessão:

```
S(d, b) = w_party × P(party_d, b)
        + w_gov   × R(d, t) × g(b)
        + w_base  × O(region_d, b)
        + w_deal  × C(d, b)
        + ε(d, b)

voto = yes se S ≥ θ;  no se S ≤ −θ;  abstain no meio
```

- **P ∈ [−1, 1], partido:** a média dos efeitos do projeto vistos pelo partido. `set_tax_rate` vale `tax_pref × sinal(Δalíquota)`. `set_budget_shares` vale +1 quando aumenta a área preferida e −1 quando a diminui. `set_spending_total` vale `+tax_pref × sinal(Δgasto)`.
- **R ∈ [−1, 1], relação com o governador:** a faixa de `knownReputation(d, governador, t)` do ADR 0010 §7.2: `hated` −1, `bad` −0,5, `neutral` 0, `good` 0,5, `admired` 1. Ela lê só o par e as memórias, nunca o carma.
- **g(b) ∈ {−1, 0, 1}:** a posição pública do governador sobre o projeto. É +1 no projeto dele, ou na posição que ele declarou no painel; 0 se ele não declarou nada.
- **O ∈ [−1, 1], base eleitoral:** o que os eleitores da região do deputado querem. É a variação prevista do **termo fiscal** da opinião (§7, sem a `base` de partido) nas coortes da região se o projeto entrar em vigor, ponderada pelo tamanho das células, dividida por 10 e limitada a ±1. Ela não depende de quem governa: um imposto que a região rejeita pesa contra o projeto para o deputado do governo e para o da oposição.
- **C ∈ {−1, 0, 1}, lobby:** +1 se o deputado tem compromisso `vote` aberto (ADR 0010 §6), como devedor, com posição `yes` neste projeto; −1 com posição `no`; 0 sem compromisso.
- **ε:** desempate determinístico em ±0,05, por hash de `(semente do mundo, d, b)`. Não é sorteio por execução.
- Padrões: `w_party` 0,4, `w_gov` 0,25, `w_base` 0,25, `w_deal` 0,5, `θ` 0,1. Os pesos entram em `gov_rules_versions` (como o `rel_rules_versions` do ADR 0010), e cada voto grava a versão e os termos (`inputs`).
- **Promessa quebrada é consequência, não exceção:** o compromisso pesa `w_deal`, mas não obriga. Se o resto da conta for forte o bastante, o deputado vota contra o prometido. O `verifyVote` do ADR 0010 então marca o compromisso como `broken`, com efeito no par e carma do devedor.
- **Travas:** a sessão trava só o projeto (`bills … FOR UPDATE`) e grava os 15 votos e o resultado. O `verifyVote` de cada voto roda depois do COMMIT, no `RelationshipEventConsumer`, que trava os cidadãos primeiro (ordem do ADR 0010 §8.3). Assim nenhuma transação trava projeto e depois cidadão.

### 4.4 Lobby e acordos (ADR 0010, sem regra nova de fala)

Lobby é uma conversa do jogador com um deputado NPC pelo celular ou presencial. O turno do agente usa os atos e a confirmação determinística do ADR 0010. Este ADR só liga os fatos do mundo:

- **R-REL-02 passa a ter fatos:**
  - `bill(ref)` lê `bills` pelo número;
  - `office(text)` resolve o cargo pelo título ou código, e `speaker_can_appoint` é verdadeiro quando o falante tem o mandato de governador e o cargo é `state.secretary.*`.
- **Aceite do pedido de voto** (`ask_support` com objeto `vote`, sozinho ou com contrapartida):
  - o NPC aceita quando `S(d, b)` recalculado com `C = +1` e a contrapartida dá `yes`;
  - a contrapartida soma ao S: cargo oferecido (`offer_appointment`) + `LW_GOV_OFFER_APPOINT` (0,3); emenda que aumenta a área preferida do partido (`offer_amendment`) + `LW_GOV_OFFER_AMEND` (0,2);
  - aceito, a decisão do NPC gera o compromisso `vote` (devedor = deputado, credor = jogador), e a promessa do jogador gera o compromisso dele (`appoint` ou `amend`, devedor = jogador). Os dois vencem no fim da sessão de votação ou, para o `appoint`, em `LW_COMMITMENT_DEFAULT_DEADLINE_H`;
  - recusado, nada é gravado além do ato.
- **Propina** (`offer_bribe`) continua sempre recusada no MVP, com o carma e o rastro do ADR 0010. A aceitação com risco de descoberta fica para depois.
- A IA classifica a fala e escreve a resposta com o tom; **ela nunca decide o aceite nem o voto**.

## 5. Painel do governador

### 5.1 Canal

- **Painel:** comando `/governo` (e tecla configurável) no `lw_bridge`, com menus e diálogos do `ox_lib` (`lib.registerContext`, `lib.inputDialog`). Não usa NUI própria nem app novo no npwd, porque não editamos recursos de terceiros. Um tablet NUI fica para depois.
- **Contrato v0.4 (proposta; entra em `docs/CONTRACT.md` no PR da ponte):**

| Mensagem | Direção | Payload | Resultado |
|---|---|---|---|
| `gov.action` | evento ponte → motor | `{ citizenid, request_id, action, params }` | — (o motor responde com `gov.panel`) |
| `gov.panel` | comando motor → ponte | `{ citizenid, request_id?, view, data, notice? }` | `{ shown: bool }` |

- A ponte **só mostra e repassa**: não valida nem calcula nada (PLAN.md §5.7). O `request_id` é gerado uma vez pela ponte e serve de chave de idempotência (`gov:<request_id>`).
- **Celular:** lobby e negociação pelo npwd, no fluxo atual. Avisos (resultado de votação, prazo de sanção) chegam por SMS de um número de NPC da Casa Civil (`phone.send_message`).

### 5.2 O que ele vê (`view`)

| Visão | Conteúdo |
|---|---|
| `summary` | aprovação do governo (geral e por município), saldo do tesouro (negativo = dívida), receita e despesa da última semana, próxima eleição |
| `fiscal` | alíquotas vigentes, gasto total e por área, e o histórico de 8 semanas de receita, despesa e saldo |
| `bills` | projetos em tramitação, com fase, prazo, orientação das bancadas e, depois da sessão, o placar e o voto nominal |
| `people` | assembleia por partido; secretários; um contato por deputado (o número de NPC do ADR 0003) |
| `opinion` | aprovação por município × faixa de renda |

- O painel mostra o que é **público** no mundo. Não mostra carma, os eixos do par nem os termos do voto de cada deputado: o voto nominal é público, a conta não.

### 5.3 O que ele faz (`action`)

| Ação | Validação (motor) | Efeito |
|---|---|---|
| `bill.propose` | é o governador vigente; efeitos da lista fechada; alíquota entre `LW_GOV_TAX_MIN_BPS` e `LW_GOV_TAX_MAX_BPS` | projeto `draft` → comissão ou votação |
| `bill.position` | é o governador vigente; projeto em comissão ou votação | grava `g(b)` |
| `bill.sanction` / `bill.veto` | é o governador vigente; projeto `passed` e no prazo | `enacted` ou `vetoed` |
| `budget.decree` | é o governador vigente; remaneja entre áreas até `LW_GOV_DECREE_SHIFT_BPS` (500 = 5 pontos percentuais) por área desde a última lei, sem mudar o total; no máximo 1 decreto por semana fiscal | novos `shares_bps` na semana seguinte, `caused_by = decree:<id>` |
| `office.appoint` / `office.dismiss` | é o governador vigente; cargo `state.secretary.*`; nomeado NPC individualizado, vivo e sem custódia | mandato aberto ou fechado; cumpre o compromisso `appoint` se houver |

Qualquer recusa volta como `gov.panel` com `notice` e um `ReasonCode` da lista fechada (`not_governor`, `out_of_range`, `wrong_phase`, `deadline_passed`, `decree_limit`, `invalid_appointee`). Nenhuma recusa grava efeito.

## 6. Orçamento e impostos

### 6.1 Contas

- `government/treasury` do estado e de cada município: `ensureOwnerAccount({ owner_kind: 'government', owner_id: <jurisdiction_id> })`. Conta de governo pode ficar negativa (0004), e **saldo negativo é a dívida pública**. Juros ficam para depois.
- **Municípios no MVP:** recebem do estado, toda semana, uma transferência per capita (`gov:transfer:<region>:<semana>`, `LW_GOV_CITY_TRANSFER_BPS` da receita) e gastam tudo por regra fixa. Prefeito e câmara não decidem orçamento no MVP.

### 6.2 Parâmetros (versionados)

`fiscal_params (jurisdiction, valid_from_week, income_tax_bps, consumption_tax_bps, spending_weekly_cents, shares_bps jsonb, caused_by)`: uma linha nova por lei ou decreto, valendo da semana fiscal seguinte. O seed grava a primeira com `seed:gov:fiscal`.

| Parâmetro | Padrão do seed | Faixa |
|---|---|---|
| alíquota de renda | 1.000 bps (10%) | `LW_GOV_TAX_MIN_BPS`–`LW_GOV_TAX_MAX_BPS` (0–4.000) |
| alíquota de consumo | 800 bps (8%) | mesma |
| gasto semanal total | calibrado para fechar perto de zero no seed | ≥ 0 |
| áreas | `security` 30%, `health` 25%, `education` 25%, `infrastructure` 20% | soma 10.000 bps |

### 6.3 Lançamentos (todos no fechamento semanal do ADR 0008, sem IA)

| Fluxo | De → para | Chave | Causa |
|---|---|---|---|
| Imposto de renda sobre salário abstrato | domicílio → tesouro do estado | `gov:tax:income:<occupation_id>:<n>` (o mesmo período do `econ:wage:`) | `tick:slow:<N>` |
| Imposto de consumo sobre despesa | domicílio → tesouro do estado (a parte do imposto); o resto continua `sinkToWorld` | `gov:tax:consumption:<household_id>:<categoria>:<semana>` | `tick:slow:<N>` |
| Receita das coortes (renda e consumo agregados) | **emissão** para o tesouro do estado | `gov:cohort_tax:<region>:<semana>` | `tick:slow:<N>` |
| Gasto por área | tesouro do estado → `sinkToWorld` | `gov:spend:<area>:<semana>` | `tick:slow:<N>` |
| Transferência aos municípios | tesouro do estado → tesouro do município | `gov:transfer:<region>:<semana>` | `tick:slow:<N>` |

- O imposto do domicílio é **transferência**, não emissão: o dinheiro já existe na conta dele. Entra na ordem de pagamento do ADR 0008 §4 **logo depois das dívidas**. O que não der para pagar vira dívida com o tesouro (a mesma tabela de dívidas).
- **Única emissão nova:** `gov:cohort_tax:`. O dinheiro das coortes não está no ledger (ADR 0008 §8), então a receita delas nasce como emissão, calculada de `cohort_consumption` × alíquota de consumo e da renda agregada das células empregadas × alíquota de renda. Ela entra na **lista fechada** do ADR 0008 §2.1 (`lw_world_tick_issue_key_allowed` passa a aceitar `^gov:cohort_tax:\S`), com teto por região e semana, e na conferência E1/E5.
- Projetos e decretos **nunca** lançam dinheiro: só mudam `fiscal_params`. Quem lança é o fechamento semanal, com chave por semana, e reprocessar não duplica nada.

## 7. Opinião das coortes (aprovação do governo)

Semanal, por município × faixa de renda (`low`, `mid`, `high`), gravada em `opinion_snapshots (region, income_band, week, approval, inputs, rules_version)`:

```
approval = clamp( base(partido da faixa, região)
                − k_tax × Σ_imposto (alíquota − alíquota_ref) × peso(faixa, imposto)
                + k_spend × Σ_área (gasto_per_capita_área / ref_área − 1) × pref(faixa, área)
                + fatos_publicos(região),
           −100, 100)
```

- **Pesos:** o imposto de renda pesa mais para `mid` e `high`, e o de consumo para `low`. A preferência por área sai de uma tabela fixa por faixa. Os valores de referência são os do seed, então a aprovação do seed é a `base`.
- **`fatos_publicos`** são os fatos `public:` que chegaram à região pelo caminho de notícias (ADR 0010 §7.2), com `moral_weight` × `LW_REP_MEMORY_SCALE`. No MVP, o único fato público é o resultado da eleição. Notícias e escândalos entram com o ADR de imprensa.
- **Carma nunca entra** (REL-27). O teste de arquitetura do ADR 0010 passa a cobrir os módulos deste ADR.
- **Individualizados:** usam o valor da célula deles, deslocado pela faixa de `knownReputation(cidadão, governador)`. No MVP isso só aparece no painel; o voto individual é do F5-03.
- **Efeito defasado:** a opinião reage aos parâmetros vigentes na semana. A defasagem por curva (lei aprovada → efeito em N semanas) e os indicadores macro (PIB, desemprego, inflação, crime, saúde, educação) ficam para depois.

## 8. Eleições (esqueleto; a implementação é do F5-03)

- `elections (id, kind, jurisdiction, election_virtual, offices, status)`. A próxima eleição geral é criada na posse, com data = fim do mandato.
- **Voto por coorte:** cada célula (região × faixa etária adulta × renda) distribui os votos dela entre os candidatos. A conta parte da aprovação do governo na célula (§7) para o candidato da situação e da afinidade fixa partido × faixa para os outros. As células são agregadas, então a votação é determinística, sem sorteio por eleitor.
- **O jogador pode perder:** ele é candidato do `renova` e disputa com a mesma conta. Nada garante a vitória.
- **Regra E1 (ADR 0009 Emenda 1):** a candidatura do jogador nunca é bloqueada (condenação, custódia, ficha, impeachment, carma). Inelegibilidade de NPC fica para o F5-03.
- **Fora do MVP:** campanha, debates, propaganda, pesquisas, 2º turno, voto individual dos individualizados, troca de partido e coligações.

## 9. Causalidade, idempotência e travas

- Toda mudança institucional é um evento com `caused_by`, com estes prefixos: `seed:gov:`, `gov:<request_id>` (ação do painel), `bill:<id>:<fase>`, `decree:<id>`, `job:bill_session:<id>`, `sentence:<id>` (afastamento).
- A ação do painel é idempotente por `request_id`. O job de sessão, pelo par `(bill, fase)`.
- **Ordem de travas:** cidadãos → pares → compromissos → **mandatos e projetos** (por id) → contas do ledger (o ADR 0010 §8.3 com um passo novo antes das contas). A sessão de votação não trava cidadão (§4.3). A posse e a sucessão travam o cidadão e depois o mandato.
- **Privacidade:** `/metrics` só com contagens globais (`gov_bills_total{status}`, `gov_votes_total{vote}`, `gov_actions_total{action,result}`). Nada de pessoas, votos nominais, aprovação por célula ou dinheiro de domicílio. O voto nominal é público no jogo (painel), não na telemetria.

## 10. Configuração

| Env | Padrão | Uso |
|---|---|---|
| `LW_GOV_ENABLED` | `false` | liga cargos, projetos, impostos e painel (o seed roda do mesmo jeito) |
| `LW_GOV_TERM_DAYS` | `28` | duração do mandato eletivo, em dias virtuais |
| `LW_GOV_TURNOUT` | `0.7` | comparecimento no seed e no F5-03 |
| `LW_GOV_COMMITTEE_DAYS` / `_VOTING_DAYS` / `_SANCTION_DAYS` | `2` / `1` / `2` | prazos do §4.2 |
| `LW_GOV_VOTE_WEIGHTS` | `{"party":0.4,"gov":0.25,"base":0.25,"deal":0.5,"theta":0.1}` | §4.3 (versionado) |
| `LW_GOV_OFFER_APPOINT` / `_OFFER_AMEND` | `0.3` / `0.2` | contrapartidas do lobby (§4.4) |
| `LW_GOV_TAX_MIN_BPS` / `_MAX_BPS` | `0` / `4000` | faixa das alíquotas |
| `LW_GOV_DECREE_SHIFT_BPS` | `500` | remanejamento por decreto, por área |
| `LW_GOV_CITY_TRANSFER_BPS` | `2000` | parte da receita do estado repassada aos municípios |
| `LW_GOV_COHORT_TAX_CAP_CENTS` | calibrado no PR | teto da emissão `gov:cohort_tax:` por região e semana |

## 11. O que fica para depois

- Indicadores macro (PIB, desemprego, inflação, crime, saúde, educação), curvas de efeito defasado e crises aleatórias.
- Orçamento e leis municipais; prefeito e câmara decidindo; vice-prefeito.
- Projetos propostos por deputados NPC fora do seed; projeto simbólico; derrubada de veto; emendas com efeito próprio; regime de urgência.
- Sindicatos e grupos de pressão; troca de partido; coligações; propina aceita com risco de descoberta.
- Impeachment e cassação (a sucessão do §3.4 já os comporta).
- Opinião e zona eleitoral por distrito; voto individual; campanha (F5-03).
- Tablet NUI do governador; juros da dívida pública; servidores públicos com salário pelo tesouro.

## 12. Esquema proposto (sem número de migração)

```sql
INSERT INTO regions (code, name) VALUES ('paleto_bay', 'Paleto Bay');  -- coortes pelo caminho do F3-01

jurisdictions (id uuid PK, code text UNIQUE, kind text CHECK (kind IN ('state','city')),
               region_code text NULL REFERENCES regions, parent_id uuid NULL)
districts     (code text PK, region_code text REFERENCES regions, name text, population_share_bps int)
parties       (code text PK, name text, tax_pref smallint CHECK (tax_pref BETWEEN -1 AND 1),
               preferred_areas text[])
party_affiliations (citizen_id uuid, party_code text, valid_from timestamptz, valid_to timestamptz NULL,
                    caused_by text CHECK (lw_caused_by_ok(caused_by)))   -- 1 vigente por cidadão
offices       (code text PK, jurisdiction_id uuid, kind text, elected boolean, seats_group text NULL)
mandates      (id uuid PK, office_code text, holder_citizen_id uuid, party_code text NULL,
               started_virtual timestamptz, ends_virtual timestamptz NULL, ended_virtual timestamptz NULL,
               ended_reason text NULL CHECK (ended_reason IN ('term_end','criminal_conviction','impeachment',
                                                               'death','resignation','dismissed')),
               caused_by text)                     -- único vigente por cargo; posse grava office:<id>
bills         (id uuid PK, number int UNIQUE, author_citizen_id uuid, title text, effects jsonb,
               status text, rapporteur_citizen_id uuid NULL, governor_position smallint NULL,
               phase_deadline_virtual timestamptz NULL)            -- cache de bill_events
bill_events   (seq bigserial, bill_id uuid, status text, caused_by text, virtual_time timestamptz,
               UNIQUE (bill_id, status))                           -- só acréscimo
bill_votes    (bill_id uuid, deputy_citizen_id uuid, vote text CHECK (vote IN ('yes','no','abstain')),
               inputs jsonb, rules_version smallint, virtual_time timestamptz,
               PRIMARY KEY (bill_id, deputy_citizen_id))           -- só acréscimo
gov_rules_versions (version smallint PK, config_hash text UNIQUE, config jsonb)
fiscal_params (jurisdiction_id uuid, valid_from_week text, income_tax_bps int, consumption_tax_bps int,
               spending_weekly_cents bigint, shares_bps jsonb, caused_by text,
               PRIMARY KEY (jurisdiction_id, valid_from_week))
gov_actions   (request_id uuid PK, citizen_id uuid, action text, params jsonb, result text,
               reason_code text NULL, created_virtual timestamptz)  -- idempotência do painel
opinion_snapshots (region_code text, income_band text, week text, approval smallint,
                   inputs jsonb, rules_version smallint, PRIMARY KEY (region_code, income_band, week))
elections     (id uuid PK, kind text, jurisdiction_id uuid, election_virtual timestamptz,
               offices text[], status text CHECK (status IN ('scheduled','closed')))
election_results (election_id uuid, office_code text, region_code text, district_code text NULL,
                  candidate_citizen_id uuid, party_code text, votes int CHECK (votes >= 0))
-- ledger: lw_world_tick_issue_key_allowed aceita também '^gov:cohort_tax:\S' (ADR 0008 §2.1)
-- world_events: office_removed, office_succession, bill.* , gov.action (ponte)
```

- Regra 7 do MIGRATIONS.md: a migração do esquema **não** insere NPC. O seed dos eleitos promove pelo caminho do ADR 0006, com evento demográfico.
- `admin_actions` ganha só o que o painel admin precisar quando houver tela (fora do MVP).

## 13. Testes de aceitação

| Id | Dado | Quando | Então |
|---|---|---|---|
| GOV-01 | banco novo | roda o seed | 1 governador (o jogador), 1 vice, 3 prefeitos, 15 deputados (9/3/3, 5 por partido), 19 vereadores e 4 secretários; todo titular NPC com `office:<mandate_id>`; em cada região e distrito, votos ≤ eleitorado; rodar de novo não muda nada |
| GOV-02 | o seed | lê o histórico | a eleição fictícia está `closed`, com votos por candidato, região e distrito, e o jogador venceu por maioria simples |
| GOV-03 | o governador condenado com trânsito em julgado (ADR 0009) | sucessão | o vice assume até a data original; sem vice apto, o presidente da assembleia; a trava `office:` do antigo vice vai para o novo mandato |
| GOV-04 | o jogador propõe `set_tax_rate income 1.500` pelo painel | `gov.action` reentregue com o mesmo `request_id` | um projeto só; alíquota fora da faixa é recusada com `out_of_range` e nada é gravado |
| GOV-05 | um projeto em votação e os mesmos insumos | a sessão roda duas vezes em bancos novos | os 15 votos, os `inputs` e o resultado são idênticos; a IA desligada não muda nada |
| GOV-06 | um deputado do `mercado` com `S = −0,05` sem acordo | o jogador pede o voto e oferece a secretaria de segurança (`ask_support` + `offer_appointment`, confirmados) | o deputado aceita; nascem os compromissos `vote` (dele) e `appoint` (do jogador); na sessão ele vota `yes`; o `verifyVote` marca `kept` |
| GOV-07 | um deputado com acordo de voto `yes`, mas com partido e base contra o projeto (P = −1, O = −1, R = 0; S = −0,65 + 0,5 = −0,15) | sessão | ele vota `no`; o compromisso dele fica `broken`, com efeito no par e carma −4 dele (ADR 0010) |
| GOV-08 | lei aprovada e sancionada que sobe o imposto de consumo | o fechamento da semana seguinte | o domicílio paga `gov:tax:consumption:` ao tesouro e o resto ao `sinkToWorld`; reprocessar a semana não duplica; E1/E5 fecham com a família `gov:cohort_tax:` |
| GOV-09 | prazo de sanção vencido sem ação | job | sanção tácita (`enacted`), com `caused_by` do job |
| GOV-10 | um decreto que tira 6 pontos de uma área | `budget.decree` | recusado com `decree_limit`; com 5 pontos, aceito, e o total não muda |
| GOV-11 | o código deste ADR | teste de arquitetura | nenhum módulo de voto, opinião ou eleição importa o leitor de `karma_entries` (REL-27) |
| GOV-12 | o jogador condenado (ADR 0009) | registra a candidatura para a próxima eleição | aceita (regra E1) |

## 14. Riscos

- **Calibração:** pesos do voto, elasticidades da opinião, alíquotas e gasto do seed são de partida. O primeiro PR de implementação mede o tesouro e a aprovação em 8 semanas simuladas antes de ligar `LW_GOV_ENABLED`.
- **Assembleia empatada 5 × 5 × 5:** de propósito, para o lobby importar. Se ficar travado demais na prática, o seed muda para 6 × 5 × 4.
- **Painel por menus do `ox_lib`:** é funcional, mas pobre para gráficos; o histórico mostra números, não curvas. O tablet NUI vem depois.
- **Mandato de 28 dias virtuais** com `LW_TIME_SCALE=1` dá uma eleição por mês real. Confirmar com o usuário.

## 15. Consequências

- O ADR 0010 ganha os fatos que faltavam (`bill`, `office`) e passa a verificar `vote` e `appoint` de verdade.
- O ADR 0008 ganha a primeira família de emissão nova (`gov:cohort_tax:`) e os impostos como transferências no fechamento semanal.
- O ADR 0009 Emenda 1 ganha a linha de sucessão completa do estado.
- A pendência do #44 (trava `office:` na posse e no fim do mandato) é resolvida pela implementação deste ADR.
