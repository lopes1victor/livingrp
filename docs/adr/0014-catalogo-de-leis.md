# ADR 0014 — Catálogo de leis, normas de conduta e funções de decisão

- Status: **proposto**. Só documentação; a implementação vem em PRs separados, por leva (§9).
- Data: 2026-12-03.
- Migração da implementação: **0038 reservada para a Leva 1** (`docs/MIGRATIONS.md`). As levas seguintes usam a próxima livre na hora.
- Depende de:
  - **#88** (F5-14, migração 0036: projetos de lei, votação, lobby, sanção e veto). Todo o catálogo usa o ciclo de lei dele. A Leva 1 só começa depois dele no `main`.
  - **#86** (F5-02, migração 0039: painel `/governo`, contrato v0.5). Sem ele, as leis novas só podem ser propostas pelo seed e pelos testes.
  - **#87** (F4-01: renda mínima e consumo discricionário). A Leva 2a usa a renda mínima dele.
- Origem: pedido do usuário (dono do produto), 03/12/2026. Ele quer um motor de simulação política "vivo", no estilo de simuladores geopolíticos de governo, com muito mais possibilidades do que as três leis de orçamento de hoje (ADR 0011 §4.1). Ele também quer que o projeto **não vire um monstro**: o mínimo vem antes, e o resto entra em levas. Dois pedidos dele, feitos durante a escrita deste ADR, entram como requisitos:
  1. **As leis mudam o comportamento dos NPCs no mundo**, não só números. Exemplo dele: "lei que proíbe andar de carro depois das 22h: não pode ter carro na rua nesse horário, e se tiver a polícia vai atrás" (§6).
  2. **Vida real simulada:** "reduzir criminalidade, tudo isso eu quero uma simulação de comportamento". Nenhuma lei mexe direto num indicador; o indicador é a soma das decisões das pessoas (§2).
- Referência de design: o *estilo* de simuladores de governo (BACKLOG, "Decisões de produto registradas"). Nenhum nome, texto, número ou conteúdo de jogo existente entra aqui; o catálogo, as fórmulas e os nomes são nossos.
- Encaixa em: ADR 0006 (coortes e taxas com resto), ADR 0007 (camadas de atividade), ADR 0008 (economia e ledger), ADR 0009 (justiça, captura e custódia), ADR 0010 (temperamento, relações e carma), ADR 0011 (governo, função `S`, opinião), ADR 0012 (efeitos visíveis), ADR 0013 (agressão autônoma).

## 1. Contexto

### 1.1 O que o motor já tem e uma lei poderia mexer

Levantamento no `main` (e nos PRs #87 e #88), em `engine/src/config.ts` e `engine/src/domain/**`:

| Área | Parâmetro ou regra | Onde | Hoje |
|---|---|---|---|
| Impostos e gasto | alíquotas de renda e de consumo, gasto semanal, divisão por 4 áreas | `fiscal_params` (0033), `domain/government/treasury.ts` | já mexidos por lei (`set_tax_rate`, `set_spending_total`, `set_budget_shares`) |
| Opinião | `approval` por município × faixa de renda, termo fiscal | `domain/government/math.ts`, `options.ts` (`OPINION_RULES`) | fórmula fiscal direta (ADR 0011 §7) |
| Economia | preços (aluguel por região e tamanho, comida, transporte, combustível, "outros" das coortes) | `domain/economy/prices.ts` (`LW_ECON_PRICES`) | configuração do boot |
| Economia | renda mínima por região, consumo discricionário (60% da sobra) | `prices.ts` no #87 (`minIncome`, `discretionaryBps`) | configuração; a renda mínima é emissão do mundo (`econ:wage:floor:`) |
| Economia | semanas até o despejo, semanas até o aperto, teto de salário por trabalhador | `domain/economy/close.ts` (`LW_ECON_EVICTION_WEEKS`, `LW_ECON_HARDSHIP_WEEKS`, `LW_ECON_WAGE_CAP_PER_WORKER_WEEK`) | configuração |
| Justiça | faixa da pena por crime, crimes com prisão preventiva, horas de triagem, validade do mandado, janela do flagrante | `domain/justice/rules.ts` (`sentenceDays`, `remandCrimes`, `LW_CUSTODY_BOOKING_HOURS`, `LW_WARRANT_TTL_DAYS`, `LW_JUSTICE_FLAGRANTE_WINDOW_MIN`) | configuração, versionada em `justice_rules` (0026) |
| Polícia | policiais por operação, tentativas antes de pausar, chance de achar por policial, fuga por policial | `domain/justice/rules.ts` (`LW_POLICE_MAX_PHYSICAL_OFFICERS`, `LW_CAPTURE_MAX_ATTEMPTS`, `findPerOfficer`, `escapePerOfficer`) | configuração |
| Agressão | chance do degrau de arma de fogo, chance de briga sem freio, contenção por polícia e por custódia | `domain/aggression/config.ts` (`LW_AGR_FIREARM_P`, `LW_AGR_LETHAL_P`, `AGR_FORMULA`) | configuração, versionada em `agr_rules_versions` (0035) |
| População | taxas de imigração e emigração por faixa etária, fator de emigração do desempregado, migração interna | `domain/population/migration-rates.ts` (`LW_POP_MIGRATION_RATES`), `migration-flows.ts` (`drawWithCarry`) | configuração |
| Rotina | modo de deslocamento (`car` ou `walk`), alvo da agenda | `domain/routine/plan.ts`, `handler.ts` (`usableCarHere`) | regra pura |
| Agente | validação do pedido do jogador (R01–R17) | `domain/agent/validate/Validator.ts` | regra pura |
| Temperamento | `temper`, `grudge`, `loyalty`, `warmth`, `trust_baseline` (0–100) | `domain/relations/temperament.ts` | função pura do `citizen_id` |

### 1.2 O problema

- Só as leis fiscais existem. Todo o resto é configuração do boot (`LW_*`), igual para o mundo inteiro e para sempre.
- A opinião do ADR 0011 §7 reage ao imposto e ao gasto por uma fórmula direta. Isso serviu ao MVP do governo, mas não escala: se cada lei nova ganhar uma fórmula direta no indicador ("pena maior tira 5% do crime"), o motor vira uma planilha de efeitos, sem pessoas por trás.
- O usuário quer o contrário: a lei muda as condições, as pessoas decidem, e o mundo mostra o resultado.

## 2. Princípio: lei → alavanca → decisão → indicador

Toda lei segue a mesma cadeia, sem atalho:

```
lei  →  alavancas (incentivos e normas)  →  decisão de cada pessoa e de cada célula de coorte  →  indicadores (soma)
        preço, renda, punição,               a mesma função, com temperamento, renda,            crime, emprego, consumo,
        fiscalização, oferta de serviço,     emprego, família, relações; inteiros e semente      aprovação, trânsito, migração
        regra de conduta
```

Regras do princípio:

1. **Nenhuma lei escreve num indicador.** Uma lei só muda parâmetros versionados (alavancas) ou cria normas. Crime, desemprego, consumo, trânsito e migração são **medidos** como soma de decisões.
2. **Uma função de decisão por comportamento** (§5): trabalhar, consumir, cometer crime, obedecer norma, migrar, protestar, apoiar o governo (e agredir, que já existe no ADR 0013). A mesma função serve ao NPC individualizado (sorteio por pessoa) e à célula de coorte (taxa × tamanho, com resto acumulado, como nos fluxos do ADR 0006).
3. **Inteiros e semente.** Entradas e saídas em bps (1/10.000) ou milésimos; toda divisão trunca em direção a zero; sorteio por hash da semente do mundo e de uma chave estável. Reprocessar dá o mesmo resultado.
4. **A IA nunca decide.** Ela pode explicar uma lei, um voto ou uma recusa com faixas, como no ADR 0011 §4.3. Os números são das regras.
5. **Nenhuma lei sem custo.** Todo benefício tem um custo que alguém sente: o tesouro paga pelo ledger, uma faixa de renda perde, um partido se opõe, ou surge um efeito colateral mensurável (celas lotadas, comércio noturno menor). Lei que dá benefício sem custo nenhum não entra no catálogo.
6. **Afinidade é entrada, não atalho.** Uma pessoa pode gostar ou não de uma lei pelo que ela é (valores). Isso entra como **um termo** da função "apoiar" (§5.7), com peso pequeno e limitado. O peso maior, a partir da Leva 3, vem do que a pessoa vive: renda, crime que sofreu, emprego.

Esse princípio entra também no `PLAN.md` §3 (princípios técnicos), neste mesmo PR.

**Sobre o que já existe:** a opinião fiscal do ADR 0011 §7 passa a ser lida como a **versão 0 da função "apoiar"** por célula (ela já é por célula e recebe alavancas fiscais). A agressão do ADR 0013 já é uma função de decisão individual (impulso contra contenção); ela continua em ponto flutuante até a próxima revisão dela, e as leis só mexem nas entradas dela.

## 3. Decisões em uma frase cada

1. **Um tipo de efeito genérico, `set_policy_param`**, com um **catálogo fechado em código** (chave, unidade, faixa, valor do seed, posição dos partidos, afinidade por faixa). Os efeitos fiscais do ADR 0011 continuam como estão.
2. **Parâmetros versionados por semana**, numa tabela nova `policy_params`, no mesmo modelo de `fiscal_params`: cada lei grava uma linha, vale da semana fiscal seguinte, e o valor vigente é lido pela regra no instante virtual da decisão. A configuração `LW_*` passa a ser só o valor do seed.
3. **Normas de conduta** (quem, o quê, onde, quando) são um segundo tipo de saída da lei. A primeira é o **toque de recolher para veículo particular**.
4. **Funções de decisão** com uma forma comum (§5.1). A primeira de obediência e a primeira de crime (furto) entram juntas na Leva 2b.
5. **Votos dos deputados e do governador NPC** usam a mesma função `S` do ADR 0011. Para os efeitos novos, `P` vem da tabela de posição dos partidos no catálogo e `O` vem da variação do termo de afinidade (mais o fiscal, quando houver).
6. **Levas:** Leva 1 só mexe no que o motor já tem; Leva 2a traz impostos detalhados e transferências pelo tesouro; Leva 2b traz as funções de decisão, as normas e o toque de recolher; Leva 3+ traz os sistemas grandes.

## 4. Mecanismo comum de lei (Leva 1)

### 4.1 Efeito `set_policy_param`

| `effect.kind` | Campos | O que muda ao entrar em vigor |
|---|---|---|
| `set_policy_param` | `param` (chave do catálogo), `scope` (`state` ou um `region_code`, conforme o catálogo permite), `value` (inteiro) | o parâmetro, a partir da semana fiscal seguinte |

- O projeto continua com 1 a 3 efeitos (ADR 0011 §4.1), e pode misturar efeitos fiscais e de política.
- **Validação no motor** (recusa `out_of_range`, sem gravar nada): `param` está no catálogo, `scope` é permitido para ele, `value` é inteiro dentro da faixa e múltiplo do passo.
- **Validação no banco:** `lw_gov_effect_ok` aceita o tipo novo só com a forma certa (chave no padrão `^[a-z]+(\.[a-z_]+)+$`, `scope` texto, `value` inteiro). A faixa fica no motor, como a das alíquotas.

### 4.2 Catálogo em código

`engine/src/domain/government/lawCatalog.ts`, lista fechada. Cada entrada:

```ts
interface PolicyParamSpec {
  key: string;                    // ex.: 'justice.sentence_scale_bps'
  unit: 'bps' | 'days' | 'hours' | 'weeks' | 'count' | 'level' | 'cents';
  min: number; max: number; step: number;
  scopes: ('state' | 'region')[];
  seedValue: (cfg) => number;     // o valor da configuração LW_* de hoje
  party: Record<PartyCode, -1 | 0 | 1>;      // a favor de SUBIR o valor
  affinity: Record<PollBand, number>;        // milipontos de aprovação no extremo da faixa (sinal = subir)
  leva: 1 | 2 | 3;
}
```

- O catálogo entra no `config` de `gov_rules_versions`: mudar uma entrada é versão nova, e cada voto grava a versão (ADR 0011 §4.3).
- Uma chave nunca é reaproveitada para outro significado. Chave removida fica marcada como retirada.

### 4.3 Tabela `policy_params` e leitura

```sql
policy_params (id bigserial PK, param text NOT NULL, scope text NOT NULL, value bigint NOT NULL,
               valid_from_week text NOT NULL, caused_by text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
               created_virtual timestamptz NOT NULL)          -- só acréscimo
-- vigente em W para (param, scope) = maior id com valid_from_week <= W;
-- sem linha regional, vale a linha 'state'; sem nenhuma, o valor do seed (a configuração LW_*)
```

- **Uma linha por parâmetro mudado**, e não o estado completo como em `fiscal_params`: o catálogo cresce e a maioria das leis mexe em um ou dois parâmetros.
- **Vigência:** a mesma do ADR 0011 §6.2 (semana fiscal seguinte à sanção), com `caused_by = bill:<id>:enacted`. O `bills.enacted_fiscal_id` do #88 passa a ser obrigatório só quando o projeto tem efeito fiscal; com só efeitos de política, `enacted` exige pelo menos uma linha de `policy_params` com aquela causa.
- **Leitura:** `policyAt(client, param, scope, virtualAt)` com cache por semana em memória (o valor só muda na virada de semana). As regras que já são versionadas (`justice_rules`, `agr_rules_versions`, o marcador da semana da economia) passam a incluir os valores vigentes no `config` que vira o hash. Assim, uma lei nova gera uma versão nova das regras, e o replay de uma decisão antiga usa os valores que valiam nela.
- **Decreto:** o `budget.decree` do ADR 0011 continua só fiscal. Parâmetros de política só mudam por lei.

### 4.4 Voto: `P` e `O` para os efeitos novos

- **`P` (partido):** `P(set_policy_param) = party[partido] × sinal(valor novo − valor vigente) × 1000`. O resto da conta de `P` (média dos efeitos, truncada) é a do ADR 0011 §4.3.
- **`O` (eleitores da região):** a variação, se a lei entrar em vigor, de `fiscal + afinidade` de cada célula da região, ponderada pelo tamanho, ÷ 10, limitada a ±1000 (a mesma conta do ADR 0011 §4.3). Para efeito de política, a parte fiscal é 0.
- **`O` não simula o futuro.** Ele usa só o que se calcula sem rodar o mundo (o termo fiscal e a afinidade). Os efeitos vividos (crime, emprego) chegam ao voto mais tarde, pela pesquisa que os deputados leem na Leva 3.
- **Governador NPC** decide a sanção com o mesmo `B`, como no ADR 0011 §4.2.

### 4.5 Termo de afinidade na opinião

A conta do ADR 0011 §7 ganha um termo, em milipontos:

```
approval = clamp( base + (fiscal + afinidade) / 1000 + fatos_publicos, −100, 100 )

afinidade(faixa) = clamp( Σ_param  affinity[faixa][param] × (vigente − seed) / (max − min),  −AFF_CAP, AFF_CAP )
```

- `AFF_CAP` = 5000 (5 pontos): nenhuma combinação de leis mexe mais de 5 pontos de aprovação só por afinidade. Padrão do guardião (§13).
- Para parâmetro regional, a célula usa o valor da região dela.
- `inputs` grava a afinidade de cada parâmetro. Carma nunca entra (REL-27).

### 4.6 Painel

O painel do #86 ganha, na visão Projetos, a opção "propor lei por área": escolhe a área, o parâmetro do catálogo e o valor dentro da faixa (entrada numérica do `ox_lib`). O painel mostra a faixa, o valor vigente e o do seed. A ponte continua só mostrando o que o motor manda (`gov.panel`): o catálogo vive no motor.

## 5. Funções de decisão

### 5.1 Forma comum

Toda função de decisão tem a mesma forma, em inteiros:

```
p_bps = clamp( base_bps + Σ_i (w_i × x_i) / 1000,  p_min_bps,  p_max_bps )

indivíduo:  age  ⇔  H(semente, tipo, citizen_id, chave_do_período) mod 10000 < p_bps
coorte:     atos = drawWithCarry(size × p_bps / 10000, carry[tipo])     (resto acumulado por célula, como no F3-03)
```

- `x_i` são as entradas em milésimos ou bps; `w_i` são pesos inteiros versionados.
- `H` são os primeiros 32 bits do md5 da chave, como o `ε` do ADR 0011 (Emenda 2, item 4).
- **A mesma função** serve ao indivíduo e à célula. Na célula, as entradas individuais viram as da célula (faixa de renda, situação de trabalho, região). O temperamento da célula é o neutro (50).
- **Registro:** o ato individual vira um evento com causa (`decision:<tipo>:<chave>`). A soma por célula e por região vai para `behavior_tallies (kind, region_code, income_band, period, population, acts, rules_version, inputs)`. O indicador é lido dessa tabela.
- **Tetos:** cada função tem `p_max_bps` baixo, para nenhuma alavanca levar o mundo a um extremo.

### 5.2 Catálogo das funções

| Comportamento | Período | Entradas que as leis mexem | Saída | Leva |
|---|---|---|---|---|
| **Consumir** | semana | preço com imposto, renda disponível (salário − IR + transferências), norma (saída noturna) | despesas e consumo discricionário | já existe (ADR 0008 + #87); Leva 2a e 2b mexem nas entradas |
| **Obedecer norma** | dia, por norma | necessidade (o bloco da agenda exige), temperamento, fiscalização da região, multa relativa à renda, reincidência | obedece ou desobedece | **Leva 2b** (§6) |
| **Cometer crime (furto)** | semana | necessidade (aperto, dívida, desemprego), temperamento, risco de captura (polícia), pena esperada, oportunidade (gente na rua) | furta ou não | **Leva 2b** (§5.3) |
| **Agredir** | encontro | polícia por perto, custódia recente, arma disponível (porte) | degrau da escada | já existe (ADR 0013); Leva 1 mexe no porte |
| **Migrar** | dia | desemprego (já), renda e aprovação da região, política de imigração | emigra, imigra, muda de região | já existe como taxa (F3-04); Leva 1 mexe na imigração; Leva 3 lê renda e crime |
| **Trabalhar** | semana | salário mínimo, imposto da empresa, renda mínima (desincentivo) | aceita, mantém, perde emprego | Leva 3 (emprego dinâmico) |
| **Protestar** | semana | aprovação da célula, norma, repressão (polícia) | protesta (tamanho) | Leva 3 (substitui o gatilho fixo do ADR 0012) |
| **Apoiar o governo** | semana | fiscal, afinidade (Leva 1), vivido (crime sofrido, renda, emprego; Leva 3) | aprovação da célula | versão 0 no ADR 0011; Leva 1 e Leva 3 |

### 5.3 Cometer crime, versão 1: furto (Leva 2b)

A primeira função de crime. Escolhemos o furto porque ele já existe na justiça (`theft` no ADR 0009) e porque a ligação com renda e polícia é direta.

```
p_furto_bps (por pessoa e semana) = clamp( 5
    + 40 × aperto            (1 se o domicílio está em aperto, ADR 0008 §6.2)
    + 20 × desempregado
    + 10 × min(semanas_com_dívida_aberta, 4)
    + (temper − 50) / 2  −  (warmth − 50) / 4
    − dissuasão
    + oportunidade,
  0, 150 )

dissuasão   = (risco_bps × pena_dias) / DISS_REF          (risco: chance de captura da região; pena: meio da faixa do furto × escala vigente)
oportunidade = (rua_bps − 10000) / 500                    (rua_bps: gente na rua na região em relação ao seed; o toque de recolher baixa)
```

- Todos os pesos e o `DISS_REF` são padrões do guardião, versionados, calibrados na Leva 2b (§13).
- **Risco de captura da região** (`risco_bps`): função pura do gasto em segurança per capita da semana (relativo ao seed) e dos policiais por operação vigentes (Leva 1). É a mesma "fiscalização" da obediência (§6.5).
- **Indivíduo:** o furto vira um incidente do ADR 0009 (`theft`), com vítima escolhida por hash entre os individualizados da região (ou a coorte, se não houver), percepções e testemunhas pelas regras da etapa 1, e o caminho normal de mandado, captura e custódia. Dinheiro só se move entre contas do ledger: a vítima individualizada perde até um teto (`LW_CRIME_THEFT_CAP_CENTS`), limitado ao saldo, e o autor recebe o mesmo valor, chave `crime:theft:<incident_id>`. Vítima de coorte não move dinheiro (coortes estão fora do ledger).
- **Coorte:** a mesma função por célula, com aperto = faixa `low` e desemprego = situação da célula. Os furtos da coorte vão só para `behavior_tallies` (sem incidente por pessoa).
- **Indicador de crime** da região = incidentes de furto dos individualizados + atos das coortes, por 1.000 habitantes por semana. Ele alimenta o `cri` do ADR 0012 (efeito E2) e, na Leva 3, a função "apoiar".
- **Exemplo da cadeia:** a lei sobe a escala das penas (Leva 1) e o gasto em segurança (ADR 0011). A dissuasão sobe, o `p_furto` de cada pessoa cai, o indicador de crime cai **porque menos gente decidiu furtar**. Em troca: mais presos, celas mais cheias e domicílios sem o salário de quem está preso, que entram em aperto e voltam a pressionar a necessidade.

## 6. Normas de conduta

### 6.1 O que é uma norma

Uma norma é uma regra de comportamento que a lei cria: **quem** (sujeito), **o quê** (conduta proibida ou obrigatória), **onde** (estado ou região), **quando** (janela de horário e dias). Ela tem sanção (multa e, na reincidência, crime) e isenções da lista fechada.

```sql
conduct_norms (id uuid PK, kind text CHECK (kind IN ('vehicle_curfew')),    -- lista fechada; cresce por ADR
               scope text NOT NULL,                       -- 'state' ou region_code
               window_start_min smallint, window_end_min smallint,   -- minutos do dia virtual; pode cruzar a meia-noite
               days smallint NOT NULL,                    -- máscara de dias da semana
               exemptions text[] NOT NULL,                -- lista fechada: 'workers', 'hired_drivers', 'officials'
               fine_cents bigint NOT NULL CHECK (fine_cents % 100 = 0),
               valid_from_virtual timestamptz NOT NULL, valid_to_virtual timestamptz NULL,
               caused_by text NOT NULL, ended_by text NULL)
norm_infractions (id uuid PK, norm_id uuid, offender_citizen_id uuid, kind text CHECK (kind IN ('npc_abstract','player')),
                  virtual_time timestamptz, fine_cents bigint, paid_cents bigint, reoffense_n smallint,
                  caused_by text)                          -- só acréscimo
```

- **Efeitos de lei novos:** `set_norm` (cria a norma, com os campos acima dentro das faixas do catálogo) e `end_norm` (encerra uma norma vigente pelo id). Uma norma por `kind` e `scope` vigente ao mesmo tempo; mudar a janela é encerrar e criar na mesma lei.
- **Vigência:** a norma começa no início da semana fiscal seguinte, como os parâmetros. `caused_by = bill:<id>:enacted`.
- **Partidos e afinidade:** cada `kind` tem uma linha no catálogo, como um parâmetro: criar a norma conta como "subir" e encerrar como "descer" (§4.4).

### 6.2 Norma de referência: toque de recolher para veículo particular

- **Conduta proibida:** dirigir veículo particular dentro da janela, na região da norma.
- **Faixas do catálogo:** janela de 2 a 8 horas, começando entre 20h e 1h; dias = todos ou só sexta e sábado; multa de US$ 50 a US$ 500; isenções opcionais `workers` (quem vai ou volta do trabalho), `hired_drivers` (motorista contratado em serviço, como o Carlos) e `officials` (autoridades em serviço, inclusive o governador).
- **Partidos:** `renova` 0, `popular` −1 (pesa sobre quem trabalha de noite), `mercado` +1 (segurança).
- **Afinidade:** `low` −1500, `mid` 0, `high` +1500 milipontos.

### 6.3 Rotina e agenda consultam a norma

- **Rotina fora de cena** (`domain/routine/handler.ts`): antes de escolher o modo `car`, consulta `normsAt(região, instante, 'private_vehicle')`. Com norma vigente e sem isenção, a pessoa chama a função **obedecer** (§6.4):
  - obedece e o trajeto cabe a pé (`LW_NORM_WALK_MAX_M`, padrão 3.000 m): vai a pé;
  - obedece e não cabe: fica onde está e pula o bloco (na Leva 2b, faltar ao trabalho não mexe no salário; isso entra com o emprego dinâmico da Leva 3);
  - desobedece: vai de carro e entra na fiscalização (§6.5).
- **Trajeto começado antes da janela** termina normalmente se acabar até `LW_NORM_GRACE_MIN` (30 min) depois do início. Ninguém para no meio da rua.
- **Camada B** (`activity/plan.ts`, `validatePlan`): o plano proposto com trajeto de carro dentro da janela passa pela mesma conta; a IA não escolhe desobedecer.
- **Pedido do jogador:** o `Validator` ganha a regra **`R18_NORM_FORBIDS`**, depois do `R06_NO_VEHICLE` e antes do `R08_TOO_FAR_OR_LATE`. "Vem me buscar às 23h" com toque de recolher às 22h é recusado, a menos que:
  - o NPC tenha a isenção (`hired_drivers` vale para o motorista contratado pelo jogador); ou
  - o sorteio de obediência do NPC naquele dia dê "desobedece". Aí ele aceita e vira infrator, sujeito à fiscalização.
  - A recusa usa template próprio ("depois das 22h não dá para sair de carro, é proibido") e pode ser explicada pela IA, que recebe só o código.

### 6.4 Obedecer: a função

```
p_desobedecer_bps (por pessoa, norma e dia) = clamp( 300
    + 1500 × necessidade         (1 se o bloco da agenda é trabalho e a norma não isenta 'workers')
    + (temper − 50) × 10  −  (trust_baseline − 50) × 5
    − fiscalização_bps / 10
    − (multa × 10000 / renda_semanal_do_domicílio) / 20
    − 200 × infrações_nos_últimos_28_dias,
  50, 2500 )
```

- Sorteio com a chave `norm:<norm_id>:<citizen_id>:<data virtual>`: a pessoa decide uma vez por dia e mantém a decisão naquele dia.
- **Coorte:** mesma função por célula (temperamento neutro; necessidade = fração `employed` × parcela de turnos noturnos da tabela das coortes). Dá o número de carros da célula na janela, que vai a `behavior_tallies`.
- Mesmo com tudo a favor da obediência, sobra a taxa mínima (0,5%): a cidade nunca fica vazia por decreto.

### 6.5 Fiscalização e punição

- **Fiscalização da região** (`fiscalização_bps`): `clamp(FISC_SEED × r_segurança × policiais_vigentes / policiais_seed, 0, 9000)`, com `r_segurança` = gasto em segurança per capita da semana ÷ o do seed (ADR 0011 §7). É a mesma base do risco de captura do crime (§5.3).
- **NPC fora de cena:** cada trajeto desobediente sorteia a blitz abstrata (`blitz:<norm_id>:<citizen_id>:<data>`) com chance `fiscalização_bps × LW_NORM_CATCH_BPS / 10000`. Pego:
  - grava `norm_infractions` e uma memória com fonte para o NPC (ADR 0004);
  - multa: transferência domicílio → tesouro, chave `gov:fine:<semana>:<infraction_id>`, limitada ao saldo disponível; o que faltar é perdoado na Leva 2b e vira dívida com o estado só na Leva 3;
  - **reincidência:** a 3ª infração em 28 dias virtuais vira crime `norm_violation` com flagrante (o policial da blitz é a testemunha). O flagrante abre a operação pela porta `orderArrest` da etapa 2 do ADR 0009 (no `main` desde o #85), com captura abstrata, custódia e pena da faixa nova (1 a 5 dias).
- **NPC materializado em cena:** obedece pelas mesmas regras na hora de planejar (o `R18` e a rotina). Se desobedeceu, ele dirige; a abordagem física dele pela polícia é da Leva 3 (§6.8).
- **Jogador:** o motor sabe se ele está em veículo pelo `in_vehicle_net_id` do `player.position` (contrato v0.2).
  - Dentro da janela e da região, num veículo que não é de tarefa de NPC, por mais de `LW_NORM_PLAYER_MIN_S` (120 s) seguidos, a cada `LW_NORM_PLAYER_CHECK_MIN` (10 min virtuais) sorteia a blitz com a mesma chance.
  - Pego: `norm_infractions` (`kind = 'player'`), multa por `money.charge_player` (v0.2), com a chave de idempotência da infração, e SMS do número da polícia (`phone.send_message`). O dinheiro entra no tesouro pela conta `ext:qbox`, chave `gov:fine:`.
  - Isenção `officials`: só vale se a lei a incluiu. Sem ela, **o governador também é multado pela própria lei**.
  - **Sem prisão do jogador na Leva 2b:** a base legal recusa alvo jogador (`target_is_player`, ADR 0009), e a pena do governador (Emenda 1, contrato v0.3) ainda não existe. A reincidência dele vira só fato registrado, que a imprensa usará na Leva 3.
  - Passageiro num carro dirigido por NPC (o Carlos): o infrator é o NPC, nunca o jogador.

### 6.6 Trânsito no jogo

- A densidade do trânsito ambiente na janela é **emergente**: `traffic_na_janela = traffic_normal × carros_na_janela / carros_esperados_sem_norma`, com os carros contados da soma das decisões (individualizados + coortes, `behavior_tallies`). Com a taxa de desobediência e as isenções, isso fica perto de 0,05–0,15.
- O motor manda o valor pelo `world.ambient` do ADR 0012 (contrato v0.6), com um snapshot extra no início e no fim da janela (a faixa horária `night` do ADR 0012 não coincide com as 22h). A ponte aplica pelo export `qbx_density:SetDensity` (ou o loop próprio com `SetVehicleDensityMultiplierThisFrame` e afins), sem editar recurso de terceiros, como já define o ADR 0012 §6.1.
- **Dependência:** o `AmbientPresenter` (VIS-01) e a ponte do ambiente (VIS-02a) **ainda não estão no `main`**. Se não chegarem antes da Leva 2b, a norma entra sem o efeito visual de trânsito, e o item F5-35 (§9) espera por eles.

### 6.7 Indicadores que a norma mexe (todos pela soma)

- **Trânsito:** §6.6.
- **Consumo noturno:** quem obedece perde parte do consumo discricionário: `discretionary_efetivo = discretionaryBps × (10000 − LW_NORM_CURFEW_LEISURE_BPS × horas_da_janela / 24) / 10000`, só para quem obedeceu em algum dia da semana (individualizados) ou na proporção dos obedientes (coortes, na categoria "outros"). Menos consumo é menos imposto de consumo: o tesouro sente.
- **Crime noturno:** a norma baixa a `oportunidade` do furto (§5.3), porque há menos gente na rua. Também baixa os encontros da agressão (ADR 0013), porque as pessoas ficam em casa.
- **Aprovação:** afinidade (§6.2) e, na Leva 3, o vivido (multas sofridas, renda perdida).
- **Infrações e presos:** contagens em `norm_infractions` e na custódia.

### 6.8 O que fica para depois nas normas

- **Abordagem física pela polícia NPC** do NPC materializado ou do jogador (viatura que segue, manda parar, multa ou prende na cena). Depende da etapa 3 do ADR 0009 (contrato v0.3, tarefas `POLICE_*` reais), que ainda não existe. Leva 3.
- Prisão do jogador por reincidência (depende da Emenda 1 do ADR 0009 e do v0.3).
- Outras normas (proibição de venda de bebida à noite, limite de velocidade, zona proibida, lei do silêncio). Cada `kind` novo entra por emenda deste ADR, com a sua função de obediência.

## 7. Catálogo por área

Convenções das tabelas:

- **Partidos:** posição a favor de **subir** o valor (ou criar a norma): `+` a favor, `−` contra, `0` neutro, na ordem `renova` / `popular` / `mercado`.
- **Afinidade:** milipontos no extremo da faixa, na ordem `low` / `mid` / `high`.
- **Decisão afetada:** a função do §5 que lê a alavanca. "—" quando o efeito é só mecânico (por exemplo, a duração da custódia).

### 7.1 Leva 1: só parâmetros que já existem

| # | Lei (chave) | Faixa (seed) | Arquivo/config que altera | Alavanca → decisão → indicador | Partidos | Afinidade |
|---|---|---|---|---|---|---|
| L1-01 | Escala das penas (`justice.sentence_scale_bps`) | 5.000–20.000 bps, passo 500 (10.000) | `domain/justice/rules.ts` `custody.sentenceDays` (× escala, em dias inteiros), lido por `sentenceCustody` em `operations.ts` | pena mais longa → custódia mais longa, celas cheias (`custody.no_cell_available`), domicílio sem o salário do preso; na Leva 2b, dissuasão do furto | 0 / − / + | −1500 / 0 / +1500 |
| L1-02 | Rigor da prisão preventiva (`justice.remand_level`) | 0, 1, 2 (1) | `rules.ts` `custody.remandCrimes`: 0 = só homicídio, sequestro e fuga; 1 = a lista de hoje; 2 = a de hoje + agressão e furto | mais presos antes do julgamento, mais celas ocupadas | 0 / − / + | −1000 / 0 / +1000 |
| L1-03 | Prazo da audiência de custódia (`justice.booking_hours`) | 12–72 h, passo 12 (24) | `LW_CUSTODY_BOOKING_HOURS` em `rules.ts` | triagem mais longa ou mais curta na delegacia | 0 / − / + | −500 / 0 / +500 |
| L1-04 | Validade do mandado (`justice.warrant_ttl_days`) | 7–90 dias, passo 1 (30) | `LW_WARRANT_TTL_DAYS` em `rules.ts`, `expired` em `jobs.ts` | mandado vale mais tempo → mais capturas de foragidos | 0 / − / + | 0 / 0 / +500 |
| L1-05 | Policiais por operação (`police.officers_per_operation`) | 1–6 (3); teto efetivo pelo gasto em segurança (§6.5) | `LW_POLICE_MAX_PHYSICAL_OFFICERS` → `capture.maxOfficers` (`findPerOfficer`, `escapePerOfficer`, duração da tentativa) em `capture.ts` | captura mais rápida e mais provável; na Leva 2b, entra na fiscalização e no risco do furto | + / 0 / + | 0 / +500 / +1000 |
| L1-06 | Persistência da busca (`police.capture_max_attempts`) | 2–10 (5) | `LW_CAPTURE_MAX_ATTEMPTS` em `rules.ts` | menos operações pausadas | + / 0 / + | 0 / 0 / +500 |
| L1-07 | Porte de armas (`weapons.firearm_policy`) | 0 proibido, 1 restrito, 2 liberado (1) | `LW_AGR_FIREARM_P` × {0, 1, 2} em `aggression/config.ts`, lido por `stepChance` (`rules.ts`) e gravado nos `params` do job (`jobs.ts`) | decisão de agredir: chance do degrau de arma de fogo. Visível só quando o degrau 5 existir (AGR-08) | 0 / − / + | −1500 / 0 / +1000 |
| L1-08 | Prazo de despejo (`econ.eviction_weeks`) | 2–12 semanas (4) | `LW_ECON_EVICTION_WEEKS` em `economy/close.ts` (e no `configVersion` do marcador) | domicílio endividado fica mais tempo na casa; dívidas acumulam mais | 0 / + / − | +2000 / 0 / −2000 |
| L1-09 | Política de imigração (`population.immigration_bps`), por região | 5.000–15.000 bps, passo 500 (10.000) | multiplicador de `rates.immigration` em `population/migration-flows.ts` (`LW_POP_MIGRATION_RATES`) | decisão de migrar (taxa): mais ou menos chegadas, mais população, mais consumo e mais concorrência por emprego | + / + / 0 | −1000 / 0 / +500 |

**Por que a renda mínima não está na Leva 1:** o valor dela já é parâmetro (#87), mas hoje ela é emissão do mundo. Uma lei que sobe a renda mínima sem custo para o tesouro quebraria a regra 5 do §2. Ela entra na Leva 2a, paga pelo tesouro.

### 7.2 Leva 2a: impostos detalhados e transferências pelo tesouro

Precisam de família nova de lançamento (com a E6 do ADR 0011 ampliada) ou de regra nova no fechamento semanal.

| # | Lei | Parâmetro e faixa | Sistema novo (pequeno) | Alavanca → decisão → indicador | Partidos | Afinidade |
|---|---|---|---|---|---|---|
| L2-01 | Imposto de renda por faixa | `tax.income_bps.low/mid/high`, 0–4.000 bps cada (todas 1.000) | retenção por faixa no fechamento (faixa pelo salário da ocupação) e na `cohort_tax` | renda disponível → consumo → base do imposto de consumo | 0 / + na `high`, − na `low` / − | por faixa: a faixa que paga mais desaprova |
| L2-02 | Isenção do imposto de consumo por categoria | `tax.consumption_exempt`: conjunto de {comida, transporte, combustível, aluguel} | alíquota 0 por categoria no fechamento e na E6 | preço da cesta básica → consumo da faixa `low` | 0 / + / − | +1500 / +500 / 0 |
| L2-03 | Imposto sobre a moradia | `tax.property_bps`, 0–300 bps do aluguel de referência (0) | lançamento semanal `gov:tax:property:` por domicílio, retido como o de consumo (nunca vira dívida) | renda disponível do domicílio | 0 / + / − | 0 / −500 / −2000 |
| L2-04 | Renda mínima pelo tesouro | `social.min_income_cents`, por região, 0–2× o piso calculado do #87 (o piso calculado) | a renda mínima passa a ser transferência tesouro → domicílio (`gov:transfer:floor:`), não emissão; com o governo desligado, segue como no #87 | aperto, dívidas e despejos → necessidade do furto (Leva 2b) → crime | 0 / + / − | +3000 / 0 / −1500 |
| L2-05 | Subsídio de aluguel | `social.rent_subsidy_bps`, 0–5.000 bps do aluguel, só faixa `low` (0) | transferência tesouro → domicílio na semana (`gov:transfer:rent:`) | aperto → despejo e furto | + / + / − | +2500 / 0 / −1000 |
| L2-06 | Passe de transporte | `social.transit_subsidy_bps`, 0–10.000 bps do transporte diário (0) | transferência na despesa de transporte (`gov:transfer:transit:`) | renda disponível; na Leva 3, decisão de trabalhar | + / + / 0 | +1500 / +500 / −500 |
| L2-07 | Salário mínimo | `labor.min_wage_cents` por semana, 0–teto (0 = sem piso) | o fechamento paga `max(salário, piso)` nas ocupações abstratas (`econ:wage:`), dentro do `LW_ECON_WAGE_CAP_PER_WORKER_WEEK` | renda do trabalhador `low`; o efeito no emprego (demissão) é da Leva 3 | + / + / − | +2500 / 0 / −2000 |
| L2-08 | Fiança | `justice.bail_level`: 0 sem fiança, 1–3 (0) | na triagem, quem não vai para a preventiva pode pagar fiança (domicílio → tesouro, `gov:bail:`) e responder solto; sem saldo, fica na delegacia até o fim da triagem | presos provisórios, renda do tesouro, injustiça percebida pela faixa `low` | 0 / − / + | −1500 / 0 / +500 |
| L2-09 | Multas (infraestrutura) | — | família `gov:fine:` no tesouro e na E6 | usada pelas normas (§6.5) | — | — |

### 7.3 Leva 2b: funções de decisão e normas

| # | Lei | Parâmetro e faixa | Sistema novo | Alavanca → decisão → indicador | Partidos | Afinidade |
|---|---|---|---|---|---|---|
| L2-10 | Toque de recolher para veículo particular | norma `vehicle_curfew` (§6.2) | camada de normas, função obedecer, `R18`, fiscalização abstrata, multa, reincidência | obediência → trânsito, consumo noturno, oportunidade de crime, infrações | 0 / − / + | −1500 / 0 / +1500 |
| L2-11 | Patrulha noturna | `police.night_patrol_bps`, 0–5.000 bps de reforço na fiscalização das 22h às 6h (0) | termo na `fiscalização_bps` (§6.5) | obediência e risco do furto à noite; custa por `gov:spend:security` (o reforço só vale se a fatia de segurança cobrir: `min(reforço, fatia × fator)`) | + / 0 / + | 0 / +500 / +1000 |
| L2-12 | Furto (sem lei própria) | função do §5.3 | `behavior_tallies`, incidente do furto, indicador de crime | lê L1-01, L1-05, L2-04, L2-05, L2-07, L2-10, L2-11 | — | — |

### 7.4 Leva 3+: sistemas grandes

Cada linha precisa de um sistema que ainda não existe. Ficam aqui para mostrar o caminho; cada uma ganha emenda ou ADR próprio quando chegar a vez.

| Área | Leis | Sistema que falta |
|---|---|---|
| Polícia e segurança | abordagem física, efetivo como quadro de servidores pagos | etapa 3 do ADR 0009 (v0.3, `POLICE_*`), servidores pagos pelo tesouro |
| Crime | roubo, tráfico, crime organizado; penas alternativas (serviço comunitário) | funções de crime novas; sentença alternativa |
| Emprego e empresas | imposto sobre empresas, regulação (licenças, horário de comércio), subsídio a setor, jornada | empresas como agentes com caixa no ledger; função "trabalhar" (emprego dinâmico, demissão pelo salário mínimo) |
| Saúde | atendimento público, vacinação | estoque de saúde por coorte que mexe na mortalidade (F3-03) |
| Educação | escola pública, bolsa | estoque de educação que mexe na mobilidade de faixa de renda |
| Transporte | ônibus, pedágio, obras viárias | tempo de viagem da rotina dependente de infraestrutura; transporte público |
| Meio ambiente | poluição, multa ambiental | índice de poluição por região ligado à saúde |
| Direitos civis | direito de manifestação, liberdade de imprensa | função "protestar" e imprensa (ADR futuro) |
| Macro | PIB, desemprego, inflação, juros da dívida | indicadores macro do BACKLOG ("Decisões de produto registradas") |
| Opinião | aprovação pelo vivido (crime sofrido, renda, emprego) | função "apoiar" v1 |

## 8. Esquema por leva

**Leva 1, migração 0038** (depende da 0033 e da 0036, do #88):

- `policy_params` (§4.3), só acréscimo, com índice `(param, scope, id DESC)`.
- `CREATE OR REPLACE FUNCTION lw_gov_effect_ok`: aceita `set_policy_param` com `param` no padrão de chave, `scope` (`state` ou `^[a-z_]+$`) e `value` inteiro, e exatamente essas 4 chaves. A função é a mesma que o CHECK de `bills.effects` já usa: trocar o corpo vale para as linhas novas e não invalida as antigas.
- CHECK de `bills`: troca `(status = 'enacted') = (enacted_fiscal_id IS NOT NULL)` por "`enacted_fiscal_id` só com `status = 'enacted'`". A exigência "em vigor tem pelo menos um efeito gravado" passa a ser conferida no motor e no teste LEI-03, porque um CHECK não enxerga outra tabela.
- Só objetos novos e uma função recriada: dá o mesmo resultado em qualquer ordem relativa às 0035, 0037 e 0039 (regra 3 do `docs/MIGRATIONS.md`). Não insere NPC.

**Leva 2a:** sem tabela nova. Famílias `gov:tax:property:`, `gov:transfer:floor:`, `gov:transfer:rent:`, `gov:transfer:transit:`, `gov:bail:`, `gov:fine:` nas famílias fechadas da E6 (código) e nas conferências. A `gov:transfer:` é transferência do tesouro, não emissão: `lw_world_tick_issue_key_allowed` não muda. Se o CHECK de algum vocabulário precisar mudar, migração com a próxima livre.

**Leva 2b:** `conduct_norms`, `norm_infractions`, `behavior_tallies` (§5.1, §6.1); `norm_violation` em `lw_justice_crime_ok` (lista inteira) e a faixa da pena dela; efeitos `set_norm` e `end_norm` em `lw_gov_effect_ok`. Próxima migração livre na hora.

## 9. Levas, esforço e dependências

| Leva | Itens (BACKLOG) | Esforço (dias-dev) | Depende de |
|---|---|---|---|
| **1** | F5-30: `set_policy_param`, catálogo, `policy_params` (0038), `policyAt` nos 9 leitores, versões das regras com os valores vigentes, `P`, `O` e afinidade, opção no painel; leis L1-01 a L1-09 | **8 a 10** | #88 no `main`; #86 para o painel (sem ele, só seed e testes) |
| **2a** | F5-31: impostos detalhados (L2-01 a L2-03) e retenção no domicílio; F5-32: transferências e multas (L2-04 a L2-09) | **12 a 15** | Leva 1; #87 (renda mínima); a retenção dos impostos no domicílio do ADR 0011 §6.3 (pendência do F5-01 no BACKLOG), que a F5-31 implementa junto |
| **2b** | F5-33: forma comum das funções de decisão, `behavior_tallies`, camada de normas, função obedecer, toque de recolher (L2-10, L2-11), `R18`, fiscalização, multa, reincidência; F5-34: furto v1 (L2-12) e indicador de crime; F5-35: trânsito do toque no jogo | **15 a 19** no motor (F5-33: 10 a 12; F5-34: 5 a 7) **+ 2 a 3** na ponte (F5-35) | Leva 1 (escala das penas, policiais); F5-32 (família `gov:fine:`); etapa 2 do ADR 0009 (no `main`, #85); temperamento do ADR 0010 (no `main`); F5-35 depende de VIS-01 e VIS-02a (ADR 0012, fora do `main`) |
| **3+** | F5-36 a F5-40 (§7.4): abordagem física, emprego dinâmico, apoiar v1 e protestar, saúde e educação como estoque, indicadores macro | **40 a 70**, por item | etapa 3 do ADR 0009; ADR de empresas; imprensa; calibração das levas anteriores |

**A primeira função de decisão de crime (furto) entra na Leva 2b**, no F5-34, logo depois da camada de normas, porque usa a mesma forma comum, a mesma fiscalização e a mesma tabela de contagens.

Cada leva liga atrás de flag própria (`LW_LAWS_L1_ENABLED`, `LW_NORMS_ENABLED`, `LW_CRIME_DECISIONS_ENABLED`), desligada por padrão, e só é ligada depois de 8 semanas simuladas (`npm run econ:sim -- --gov`) com os indicadores dentro das metas do §13.

## 10. Testes de aceitação

### 10.1 Leva 1

| Id | Dado | Quando | Então |
|---|---|---|---|
| LEI-01 | projeto com `set_policy_param` fora da faixa, com passo errado, com chave fora do catálogo e com `scope` regional num parâmetro só estadual | `bill.propose` | recusa `out_of_range`, nada gravado; o INSERT direto com forma errada falha no CHECK |
| LEI-02 | lei L1-01 com escala 15.000 sancionada na semana W | fechamento de W+1; sentença de um furto em W e outra em W+1 | a de W usa a faixa antiga, a de W+1 a faixa × 1,5; as duas gravam versões diferentes de `justice_rules`; o replay de cada sentença dá o mesmo número de dias |
| LEI-03 | projeto só com efeitos de política | sanção e vigência | `status = 'enacted'` com `enacted_fiscal_id` nulo e pelo menos uma linha de `policy_params` com `caused_by = bill:<id>:enacted`; um projeto misto grava as duas |
| LEI-04 | duas leis na mesma semana mexendo no mesmo parâmetro, uma estadual e uma regional | leitura em W+1 | vale a de maior `id` para o `scope`; a região sem linha própria lê a estadual; sem nenhuma, o valor do seed |
| LEI-05 | deputado do `mercado` e um do `popular`; lei que sobe a escala das penas | voto | `P` = +1000 e −1000; `O` igual à variação da afinidade da região (§4.5); `S` em SQL e TypeScript iguais (como o GOV-07) |
| LEI-06 | 4 leis de afinidade máxima para a faixa `high` | pesquisa | a afinidade da faixa fica em `AFF_CAP` (5 pontos), não passa |
| LEI-07 | L1-05 com 6 policiais e gasto em segurança no seed | captura abstrata | usa 6; com gasto de segurança cortado pela metade, usa o teto pelo gasto (menor que 6) e grava os dois valores em `inputs` |
| LEI-08 | L1-08 com 8 semanas; domicílio sem renda | 8 semanas fechadas | despejo na 8ª, não na 4ª; a E5 fecha |
| LEI-09 | L1-09 a 15.000 em Sandy Shores | 28 dias de fluxos | chegadas em Sandy Shores ≈ 1,5 × as do seed com a mesma semente, e Los Santos igual ao seed |
| LEI-10 | o código da Leva 1 | teste de arquitetura | nenhum módulo do catálogo ou das leis escreve em `opinion_snapshots`, `behavior_tallies` ou em qualquer indicador; só em `policy_params` e `bills` |

### 10.2 Leva 2a

| Id | Dado | Quando | Então |
|---|---|---|---|
| LEI-11 | IR por faixa 500 / 1.000 / 2.000 | fechamento | cada salário retém pela faixa da ocupação; a `cohort_tax` usa as três alíquotas; a E6 recalcula e fecha |
| LEI-12 | comida isenta | fechamento de um domicílio | sem `gov:tax:consumption:` na comida; as outras categorias pagam |
| LEI-13 | renda mínima pelo tesouro com o governo ligado | fechamento | o complemento sai do tesouro (`gov:transfer:floor:`), não do mundo; a E1 não vê emissão nova; com o governo desligado, o #87 segue igual |
| LEI-14 | tesouro negativo | renda mínima e subsídios | pagam do mesmo jeito (saldo negativo é dívida pública, ADR 0011 §6.1) |
| LEI-15 | fiança nível 2, preso por furto com saldo e outro sem | triagem | o primeiro paga (`gov:bail:`) e sai; o segundo fica até o fim da triagem; reprocessar não cobra duas vezes |
| LEI-16 | salário mínimo acima do salário de uma ocupação | fechamento | paga o piso, dentro do teto por trabalhador; a E2 confere |

### 10.3 Leva 2b: toque de recolher

| Id | Dado | Quando | Então |
|---|---|---|---|
| NOR-01 | toque de recolher 22h–6h em Los Santos, vigente; NPC com agenda "casa → bar" às 22h30, de carro, temperamento neutro | rotina | ele sorteia a obediência com a chave do dia; obedecendo e com o bar a 1.500 m, vai a pé; a 6 km, fica em casa; o mesmo banco e a mesma semente dão o mesmo resultado |
| NOR-02 | 1.000 NPCs simulados com entradas neutras e fiscalização do seed | um dia | a taxa de desobediência medida bate com `p_desobedecer` ± 1 ponto percentual; com fiscalização dobrada, cai |
| NOR-03 | trajeto de carro começado às 21h50 que termina às 22h10 | rotina | termina normalmente (carência); às 22h40 ainda dirigindo, conta como desobediência |
| NOR-04 | o jogador pede ao Carlos (contratado) "vem me buscar às 23h"; a lei sem a isenção `hired_drivers` | turno do agente | recusa `R18_NORM_FORBIDS` sem tarefa nem comando, com o template; com a isenção, aceita; com o sorteio do dia "desobedece", aceita e vira infrator |
| NOR-05 | NPC desobediente fora de cena, sorteio da blitz positivo | fiscalização | `norm_infractions` gravada; multa domicílio → tesouro com `gov:fine:`, limitada ao saldo; memória com fonte no NPC; reprocessar não multa de novo |
| NOR-06 | o mesmo NPC pego 3 vezes em 28 dias | 3ª infração | crime `norm_violation` com flagrante; operação pela `orderArrest`; captura abstrata, custódia e pena de 1 a 5 dias |
| NOR-07 | o jogador dirigindo às 23h em Los Santos, `in_vehicle_net_id` presente, por mais de 120 s | blitz sorteada positiva | `money.charge_player` com a chave da infração e SMS da polícia; nenhuma operação contra ele; com a isenção `officials` na lei, nada acontece; como passageiro do Carlos, o infrator é o Carlos |
| NOR-08 | toque vigente e o `world.ambient` ligado (VIS-01/02a) | início da janela | snapshot extra com `traffic` da região = o normal × carros contados ÷ esperados; no fim da janela, volta; sem a v0.6 na ponte, nada é emitido e a norma funciona igual |
| NOR-09 | 8 semanas simuladas com e sem o toque | comparação | com o toque: consumo discricionário de Los Santos menor, imposto de consumo menor, aprovação `low` menor e `high` maior pela afinidade; nenhum indicador foi escrito pela lei (o teste lê `caused_by` de cada linha) |
| NOR-10 | lei que encerra a norma (`end_norm`) | semana seguinte | `valid_to_virtual` gravado; a rotina volta ao carro; infrações antigas continuam contando para a reincidência até 28 dias |

### 10.4 Leva 2b: furto

| Id | Dado | Quando | Então |
|---|---|---|---|
| CRI-01 | NPC em aperto, desempregado, temperamento neutro | semana | `p_furto` = a conta do §5.3, gravada em `inputs`; o sorteio com a mesma semente repete |
| CRI-02 | duas regiões iguais; uma com escala de pena 20.000 e 6 policiais | 8 semanas | o indicador de crime da segunda é menor, e a diferença vem só de menos decisões de furtar (contagem por célula e por individualizado) |
| CRI-03 | renda mínima pelo tesouro ligada | 8 semanas | menos domicílios em aperto, `p_furto` médio menor, crime menor; o tesouro paga o custo |
| CRI-04 | furto de um individualizado contra outro individualizado | incidente | transferência só entre as duas contas, até o teto e o saldo; a E5 fecha; o caso segue o ADR 0009 (percepções, mandado, captura) |
| CRI-05 | célula de coorte com 200 pessoas | semana | os atos saem por `drawWithCarry` com resto gravado; somam ao indicador sem criar incidente por pessoa |

## 11. O que fica fora (para não virar monstro)

- Leis com texto livre, digitadas pelo jogador ou escritas pela IA. Só o catálogo fechado.
- Comissão, emendas, urgência e derrubada de veto (continuam fora, como no ADR 0011 §11).
- Efeito defasado por curva própria de cada lei. O atraso vem do próprio mundo (a decisão acontece na semana seguinte; a pesquisa é semanal).
- Leis municipais e tesouros municipais.
- Contestação judicial de lei (inconstitucionalidade).
- Decisões por pessoa para as coortes (as coortes decidem por taxa, sempre).
- Mais de uma função de crime antes de o furto estar calibrado.
- Mais de uma norma antes de o toque de recolher estar calibrado.
- Abordagem física, prisão do jogador por norma e imprensa (Leva 3).
- Qualquer efeito que a lei escreva direto num indicador.

## 12. Configuração

| Env | Padrão | Uso |
|---|---|---|
| `LW_LAWS_L1_ENABLED` | `false` | liga o efeito `set_policy_param` e os leitores da Leva 1 |
| `LW_NORMS_ENABLED` | `false` | liga normas, obediência, fiscalização e multas |
| `LW_CRIME_DECISIONS_ENABLED` | `false` | liga a função de furto |
| `LW_NORM_WALK_MAX_M` | `3000` | trajeto que a pessoa obediente faz a pé |
| `LW_NORM_GRACE_MIN` | `30` | carência do trajeto começado antes da janela (min virtuais) |
| `LW_NORM_CATCH_BPS` | `1500` | fração da fiscalização que vira blitz por trajeto |
| `LW_NORM_PLAYER_MIN_S` | `120` | segundos reais seguidos no veículo antes de contar para o jogador |
| `LW_NORM_PLAYER_CHECK_MIN` | `10` | intervalo dos sorteios da blitz para o jogador (min virtuais) |
| `LW_NORM_CURFEW_LEISURE_BPS` | `5000` | corte do consumo discricionário de quem obedece, proporcional às horas da janela |
| `LW_CRIME_THEFT_CAP_CENTS` | `20000` | teto do valor do furto entre individualizados |

Pesos das funções de decisão, `AFF_CAP`, `FISC_SEED` e `DISS_REF` ficam em `gov_rules_versions` (versionados), não em env.

## 13. Padrões do guardião, revisáveis pelo usuário

| Item | Padrão | Alternativas |
|---|---|---|
| Teto da afinidade | 5 pontos de aprovação | 3 (mais peso ao vivido) ou 10 |
| Taxa mínima de desobediência | 0,5% por pessoa e dia | 0 (cidade vazia na janela) |
| Teto do furto | 1,5% por pessoa e semana | — |
| Governador multado pela própria lei sem a isenção | sim | isenção automática |
| Falta ao trabalho por obediência | sem efeito no salário até a Leva 3 | desconto já na Leva 2b |
| Metas da calibração (8 semanas) | crime da região entre 2 e 15 furtos por 1.000 habitantes por semana; desobediência entre 2% e 15%; nenhum despejo a mais que 10% sobre a simulação sem leis | ajuste no PR de calibração |

## 14. Riscos

- **Calibração:** as funções de decisão têm muitos pesos. Mitigação: forma comum, tetos baixos, testes estatísticos (NOR-02, CRI-02) e simulação de 8 semanas antes de ligar cada flag.
- **Volume:** uma decisão por pessoa e dia para a obediência. Com ~100 individualizados e as coortes por célula, cabe no tick; com mais gente, a decisão só é calculada para quem tem trajeto de carro dentro da janela.
- **Lei que não aparece no jogo:** a Leva 1 mexe em parâmetros pouco visíveis (pena, mandado). Mitigação: o painel mostra os contadores (presos, celas, despejos, chegadas) e, na Leva 2b, o crime e o trânsito.
- **Exploração pelo jogador:** subsídios sem teto esvaziariam o tesouro. Mitigação: faixas fechadas, o tesouro negativo vira dívida visível, e a aprovação `high` cai.
- **Dependências fora do `main`:** #88, #86, #87 e VIS-01/02a. A ordem do §9 já as respeita.

## 15. Consequências

- **ADR 0011:** a lista fechada de efeitos ganha `set_policy_param` (Leva 1) e `set_norm`/`end_norm` (Leva 2b); `P` e `O` ganham as regras do §4.4; a opinião ganha o termo de afinidade (§4.5) e passa a ser a versão 0 da função "apoiar"; o tesouro ganha as famílias da Leva 2a e a E6 as confere.
- **ADR 0008:** a renda mínima passa a ser transferência do tesouro quando o governo está ligado; o fechamento ganha IR por faixa, isenção por categoria, imposto sobre moradia e salário mínimo; o consumo discricionário lê a norma.
- **ADR 0009:** escala das penas, rigor da preventiva, prazos e policiais passam a vir de `policy_params`; a lista de crimes ganha `norm_violation`; a fiança entra na triagem.
- **ADR 0012:** o `traffic` na janela da norma vem da contagem das decisões, e o `cri` passa a ser o indicador de crime da Leva 2b.
- **ADR 0013:** a chance do degrau de arma de fogo lê o porte de armas vigente.
- **ADR 0007 e rotina:** a rotina, a camada B e o `Validator` consultam as normas antes de planejar deslocamento de carro.
- **PLAN.md:** novo princípio técnico "Lei → decisão → indicador".
