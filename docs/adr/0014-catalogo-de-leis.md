# ADR 0014 — Catálogo de leis, normas de conduta e funções de decisão

- Status: **proposto**. Só documentação; a implementação vem em PRs separados, por leva (§9).
- Data: 2026-12-03 (revisado pela revisão do #89: `lw_gov_party_term` na 0038, hoje 0065; conta da coorte em inteiros, com resto gravado; mesma função para indivíduo e coorte por parcelas e perfis de temperamento; Leva 1 sem mecânica nova e sem o porte de armas; escopo regional dos policiais; afinidade e imigração como exceções temporárias; normalização da afinidade; policial-testemunha do flagrante; override do trânsito fora da suavização do ADR 0012; correções de DDL, chaves e referências).
- Migração da implementação: **0065 para a Leva 1** (F5-30, `docs/MIGRATIONS.md`). A 0038, reservada antes, **não será usada**: nunca virou migração, e usar o número agora recriaria `lw_gov_effect_ok` e `lw_gov_party_term` num ponto da ordem anterior a mudanças que vieram depois. As levas seguintes usam a próxima livre na hora.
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
6. **Afinidade é entrada, não atalho.** Uma pessoa pode gostar ou não de uma lei pelo que ela é (valores). Isso entra como **um termo** da função "apoiar" (tabela do §5.2), com peso pequeno e limitado. O peso maior, a partir da Leva 3, vem do que a pessoa vive: renda, crime que sofreu, emprego.

Esse princípio entra também no `PLAN.md` §3 (princípios técnicos), neste mesmo PR.

**Exceções conscientes e temporárias ao princípio** (revisão do #89, decisão do guardião; o guardião confirma com o usuário):

- **Afinidade (§4.5):** é um caminho **direto** da lei para a aprovação. É uma fórmula determinística por célula, sem sorteio e sem decisão individual, e não tem a forma comum do §5.1. Fica como exceção limitada a **5 pontos** de aprovação (`AFF_CAP`) até a função "apoiar" v1 (Leva 3, F5-38) substituí-la. Quando a v1 entrar, a afinidade deixa de ser um termo à parte e vira uma das entradas da decisão de cada célula.
- **Imigração (L1-09):** a migração continua sendo uma **taxa por coorte** (F3-04), sem decisão individual, e ainda em ponto flutuante (`drawWithCarry` do `main`). A lei só multiplica a taxa. É exceção até existir a função "migrar" (Leva 3), que a troca por decisão individual e por célula na forma comum.

Fora essas duas, nenhuma lei deste ADR chega a um indicador sem passar por uma decisão.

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
policy_params (id bigserial PK, param text NOT NULL CHECK (param ~ '^[a-z]+(\.[a-z_]+)+$'),
               scope text NOT NULL CHECK (scope ~ '^[a-z_]+$'), value bigint NOT NULL,
               valid_from_week text NOT NULL CHECK (valid_from_week ~ '^\d{4}-W\d{2}$'),   -- mesmo formato de fiscal_params
               caused_by text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
               created_virtual timestamptz NOT NULL,
               UNIQUE (caused_by, param, scope))              -- reprocessar a vigência não duplica
-- trigger de só acréscimo (lw_gov_append_only, da 0033), como bill_events
-- vigente em W para (param, scope) = maior id com valid_from_week <= W;
-- sem linha regional, vale a linha 'state'; sem nenhuma, o valor do seed (a configuração LW_*)
```

- **Uma linha por parâmetro mudado**, e não o estado completo como em `fiscal_params`: o catálogo cresce e a maioria das leis mexe em um ou dois parâmetros.
- **Vigência:** a mesma do ADR 0011 §6.2 (semana fiscal seguinte à sanção), com `caused_by = bill:<id>:enacted`. O `bills.enacted_fiscal_id` do #88 passa a ser obrigatório só quando o projeto tem efeito fiscal; com só efeitos de política, `enacted` exige pelo menos uma linha de `policy_params` com aquela causa.
- **Leitura:** `policyAt(client, param, scope, virtualAt)` com cache por semana em memória (o valor só muda na virada de semana). As regras que já são versionadas (`justice_rules`, `agr_rules_versions`, o marcador da semana da economia) passam a incluir os valores vigentes no `config` que vira o hash. Assim, uma lei nova gera uma versão nova das regras, e o replay de uma decisão antiga usa os valores que valiam nela.
- **Decreto:** o `budget.decree` do ADR 0011 continua só fiscal. Parâmetros de política só mudam por lei.

### 4.4 Voto: `P` e `O` para os efeitos novos

- **`P` (partido):** `P(set_policy_param) = party[partido] × sinal(valor novo − valor vigente) × 1000`. O resto da conta de `P` (média dos efeitos, truncada) é a do ADR 0011 §4.3.
- **`P` também em SQL (revisão do #89, A1).** No #88, cada voto confere a conta do TypeScript contra a do SQL (`lw_gov_party_term`, na 0036). Hoje essa função trata todo `kind` que não seja imposto nem gasto como `set_budget_shares`; com `set_policy_param`, `e->'shares_bps'` não existe e `P` vira NULL. A 0065 resolve assim (§8):
  - `DROP FUNCTION lw_gov_party_term(jsonb, integer, integer, bigint, jsonb, integer, integer, text[])` e `CREATE FUNCTION` com um parâmetro a mais, `p_policy jsonb`: um array alinhado com `p_effects`, em que cada efeito de política traz `{"dir": -1|0|1, "cur": <valor vigente>}`. O motor monta esse array a partir do catálogo (que vive em código) e do `policyAt`, e grava o mesmo array nos `inputs` do voto;
  - o corpo trata `set_policy_param` como `dir × sinal(value − cur) × 1000`, trata `set_budget_shares` por nome (não mais pelo `ELSE`) e levanta exceção para qualquer `kind` desconhecido, para um tipo novo nunca cair silenciosamente noutra conta;
  - o TypeScript (`vote.ts`) passa a chamar a assinatura nova. A Leva 2b recria a função do mesmo jeito para `set_norm` (`cur` = 0 sem norma vigente, 1 com) e `end_norm`.
- **`O` não tem conta em SQL:** no #88, o `O` é calculado no TypeScript e entra pronto em `lw_gov_vote_score` (`p_base`). Não precisa de mudança no banco.
- **`O` (eleitores da região):** a variação, se a lei entrar em vigor, de `fiscal + afinidade` de cada célula da região, ponderada pelo tamanho, ÷ 10, limitada a ±1000 (a mesma conta do ADR 0011 §4.3). Para efeito de política, a parte fiscal é 0.
- **`O` não simula o futuro.** Ele usa só o que se calcula sem rodar o mundo (o termo fiscal e a afinidade). Os efeitos vividos (crime, emprego) chegam ao voto mais tarde, pela pesquisa que os deputados leem na Leva 3.
- **Governador NPC** decide a sanção com o mesmo `B`, como no ADR 0011 §4.2.

### 4.5 Termo de afinidade na opinião

A conta do ADR 0011 §7 ganha um termo, em milipontos:

```
approval = clamp( base + (fiscal + afinidade) / 1000 + fatos_publicos, −100, 100 )

afinidade(faixa) = clamp( Σ_param termo(faixa, param),  −AFF_CAP, AFF_CAP )

termo(faixa, param) = trunc( affinity[faixa][param] × (vigente − seed) / lado )
lado                = max − seed   se vigente ≥ seed
                      seed − min   se vigente < seed          (lado 0 → termo 0)
```

- **Normalização por lado (revisão do #89, M6):** no extremo de cima o termo vale exatamente `affinity`; no extremo de baixo, exatamente `−affinity`. A multiplicação vem antes da divisão, que trunca em direção a zero.
- `AFF_CAP` = 5000 (5 pontos): nenhuma combinação de leis mexe mais de 5 pontos de aprovação só por afinidade. Padrão do guardião (§13). É a exceção consciente do §2.
- Com o catálogo da Leva 1 (§7.1) todo a favor da faixa `high`, a soma dos termos dá 7.500 milipontos (1.500 + 1.000 + 500 + 500 + 1.000 + 500 + 2.000 do despejo no mínimo + 500), e o teto corta em 5.000 (teste LEI-06).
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

coorte (inteira, revisão do #89, M1):
            x         = size × p_bps + carry_bps
            atos      = x div 10000
            carry_bps = x − atos × 10000          (sempre entre 0 e 9.999)
```

- `x_i` são as entradas em milésimos (0 a 1000 para "sim/não" ou parcelas) ou bps; `w_i` são pesos inteiros versionados.
- `H` são os primeiros 32 bits do md5 da chave, como o `ε` do ADR 0011 (Emenda 2, item 4). A chave **sempre** começa pela semente do mundo (`LW_GOV_WORLD_SEED`): `H(semente:tipo:…)`.
- **Coorte sem ponto flutuante:** a `drawWithCarry` do `main` (`population/flows.ts`) é em ponto flutuante e não é usada aqui. A coorte acumula o resto em bps e emite um ato a cada 10.000 acumulados: uma célula de 30 pessoas com 150 bps acumula 4.500 por período e emite um ato a cada 2 ou 3 períodos. Não há sorteio na coorte: a média de longo prazo é exata.
- **Onde fica o resto:** numa tabela própria, `behavior_carry (kind, cell_key, carry_bps, PRIMARY KEY (kind, cell_key))`, atualizada na mesma transação que grava `behavior_tallies`. O `population_cohorts.carry` continua só com as chaves da demografia.
- **A mesma função** serve ao indivíduo e à célula. Na célula, cada entrada vira a **parcela** daquela condição na célula, em milésimos, e não um "sim" para a célula inteira:
  - condição que a coorte tem (situação de trabalho): 0 ou 1000, exata;
  - condição que só os individualizados têm (aperto, semanas de dívida): a média, em milésimos, entre os individualizados vivos da mesma região e faixa de renda na última semana fechada. Sem nenhum individualizado nessa combinação, vale o valor do seed da tabela `COHORT_PROXY` (versionada, padrão do guardião);
  - **temperamento:** a célula não usa o temperamento neutro (com o `clamp`, isso criaria viés: indivíduos presos no piso puxam a média deles acima da célula neutra). A célula usa a **média de `p_bps`** sobre uma tabela fixa e versionada de 5 perfis de temperamento (`TEMPER_PROFILES`, os quintis da derivação do ADR 0010), cada um com o `clamp` aplicado antes da média. Assim, a célula com as mesmas entradas dá a mesma taxa esperada que 1.000 indivíduos com temperamentos sorteados.
- **Registro:** o ato individual vira um evento com causa (`decision:<tipo>:<chave>`). A soma por célula e por região vai para `behavior_tallies (kind, region_code, income_band, period, population, acts, rules_version, inputs)`. O indicador é lido dessa tabela.
- **Tetos:** cada função tem `p_max_bps` baixo, para nenhuma alavanca levar o mundo a um extremo.

### 5.2 Catálogo das funções

| Comportamento | Período | Entradas que as leis mexem | Saída | Leva |
|---|---|---|---|---|
| **Consumir** | semana | preço com imposto, renda disponível (salário − IR + transferências), norma (saída noturna) | despesas e consumo discricionário | já existe (ADR 0008 + #87); Leva 2a e 2b mexem nas entradas |
| **Obedecer norma** | dia, por norma | necessidade (o bloco da agenda exige), temperamento, fiscalização da região, multa relativa à renda, reincidência | obedece ou desobedece | **Leva 2b** (§6) |
| **Cometer crime (furto)** | semana | necessidade (aperto, dívida, desemprego), temperamento, risco de captura (polícia), pena esperada, oportunidade (gente na rua) | furta ou não | **Leva 2b** (§5.3) |
| **Agredir** | encontro | polícia por perto, custódia recente, arma disponível (porte) | degrau da escada | já existe (ADR 0013); o porte de armas (L3-01) entra com a AGR-08 |
| **Migrar** | dia | desemprego (já), renda e aprovação da região, política de imigração | emigra, imigra, muda de região | já existe como taxa (F3-04); Leva 1 mexe na imigração; Leva 3 lê renda e crime |
| **Trabalhar** | semana | salário mínimo, imposto da empresa, renda mínima (desincentivo) | aceita, mantém, perde emprego | Leva 3 (emprego dinâmico) |
| **Protestar** | semana | aprovação da célula, norma, repressão (polícia) | protesta (tamanho) | Leva 3 (substitui o gatilho fixo do ADR 0012) |
| **Apoiar o governo** | semana | fiscal, afinidade (Leva 1), vivido (crime sofrido, renda, emprego; Leva 3) | aprovação da célula | versão 0 no ADR 0011; Leva 1 e Leva 3 |

### 5.3 Cometer crime, versão 1: furto (Leva 2b)

A primeira função de crime. Escolhemos o furto porque ele já existe na justiça (`theft` no ADR 0009) e porque a ligação com renda e polícia é direta.

```
p_furto_bps (por pessoa e semana) = clamp( 5
    + 40 × aperto_milli / 1000             (indivíduo: 0 ou 1000, domicílio em aperto, ADR 0008 §6.2; célula: parcela, §5.1)
    + 20 × desempregado_milli / 1000       (indivíduo e célula: 0 ou 1000)
    + 10 × divida_milli / 1000             (indivíduo: min(semanas com dívida aberta, 4) × 1000; célula: média, §5.1)
    + (temper − 50) / 2  −  (warmth − 50) / 4      (célula: média sobre TEMPER_PROFILES, §5.1)
    − dissuasão
    + oportunidade,
  0, 150 )

dissuasão   = (risco_bps × pena_dias) / DISS_REF          (risco: chance de captura na região; pena: meio da faixa do furto × escala vigente)
oportunidade = (rua_bps − 10000) / 500                    (rua_bps: gente na rua na região em relação ao seed; o toque de recolher baixa)
```

- Todos os pesos e o `DISS_REF` são padrões do guardião, versionados, calibrados na Leva 2b (§13).
- **Risco de captura na região** (`risco_bps`), revisão do #89 (M4): `risco_bps = clamp(RISK_SEED × r_segurança × policiais_vigentes(região) / policiais_seed, 0, 9000)`.
  - `r_segurança` é **estadual**: o gasto em segurança per capita do estado na semana ÷ o do seed. O tesouro e a opinião do ADR 0011 não têm gasto por região, então essa parte é igual em todas as regiões.
  - `policiais_vigentes(região)` é a **parte regional**: o L1-05 aceita escopo regional (§7.1), e a região sem linha própria lê o valor estadual.
  - A pena é estadual (L1-01 só aceita `state`): lei penal regional não faz sentido jurídico no nosso estado.
  - É a mesma base da "fiscalização" da obediência (§6.5).
- **Indivíduo:** o furto vira um incidente do ADR 0009 (`theft`), com vítima escolhida por hash entre os individualizados da região (ou a coorte, se não houver), percepções e testemunhas pelas regras da etapa 1, e o caminho normal de mandado, captura e custódia. Dinheiro só se move entre contas do ledger: a vítima individualizada perde até um teto (`LW_CRIME_THEFT_CAP_CENTS`), limitado ao saldo, e o autor recebe o mesmo valor, chave `crime:theft:<incident_id>`. Vítima de coorte não move dinheiro (coortes estão fora do ledger).
- **Coorte:** a mesma função por célula, com as parcelas do §5.1 (aperto e dívida pela média dos individualizados da mesma região e faixa, ou pela `COHORT_PROXY`; desemprego pela situação da célula; temperamento pela média sobre os 5 perfis). Uma célula `low` só ganha os 40 bps inteiros se todos os individualizados `low` da região estiverem em aperto. Os furtos da coorte saem pela conta inteira do §5.1 e vão só para `behavior_tallies` (sem incidente por pessoa).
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
               caused_by text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
               ended_by text NULL CHECK (ended_by IS NULL OR lw_caused_by_ok(ended_by)),
               UNIQUE (caused_by, kind, scope))           -- reprocessar a vigência não duplica
norm_infractions (id uuid PK, norm_id uuid, offender_citizen_id uuid, kind text CHECK (kind IN ('npc_abstract','player')),
                  virtual_time timestamptz, fine_cents bigint, paid_cents bigint, reoffense_n smallint,
                  caused_by text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
                  UNIQUE (caused_by))                      -- só acréscimo (trigger); a chave da blitz é a causa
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
    + 1500 × necessidade_milli / 1000     (indivíduo: 1000 se o bloco da agenda é trabalho e a norma não isenta 'workers')
    + (temper − 50) × 10  −  (trust_baseline − 50) × 5      (célula: média sobre TEMPER_PROFILES, §5.1)
    − fiscalização_bps / 10
    − multa_rel_bps / 20
    − 200 × infrações_nos_últimos_28_dias,
  50, 2500 )

multa_rel_bps = renda_semanal > 0 ? min(10000, multa × 10000 / renda_semanal) : 10000
```

- **Domicílio sem renda** (revisão do #89, B6): a multa relativa vale o teto (10.000 bps), sem divisão por zero. Quem não tem renda é quem mais sente a multa.
- Sorteio com a chave `H(semente:norm:<norm_id>:<citizen_id>:<data virtual>)`, com a semente do mundo como na forma comum: a pessoa decide uma vez por dia e mantém a decisão naquele dia.
- **Coorte:** mesma função por célula, com as parcelas do §5.1. A necessidade da célula é `employed × NIGHT_WORK_BPS[faixa] / 10` (em milésimos).
  - **`NIGHT_WORK_BPS` é tabela nova** (revisão do #89, M2): o `main` e o #87 não têm parcela de trabalho noturno nas coortes. Entra no F5-33 como padrão do guardião, versionada em `gov_rules_versions`: `low` 1.500, `mid` 800, `high` 300 (parcela dos empregados da faixa com turno que cruza a janela). Para os individualizados, vale a agenda real de cada um.
  - Dá o número de carros da célula na janela, que vai a `behavior_tallies`.
- Mesmo com tudo a favor da obediência, sobra a taxa mínima (0,5%): a cidade nunca fica vazia por decreto.

### 6.5 Fiscalização e punição

- **Fiscalização da região** (`fiscalização_bps`): `clamp(FISC_SEED × r_segurança × policiais_vigentes(região) / policiais_seed, 0, 9000)`, com `r_segurança` estadual = gasto em segurança per capita da semana ÷ o do seed (ADR 0011 §7), e os policiais com escopo regional (L1-05). É a mesma base do risco de captura do crime (§5.3). Na Leva 2b, `policiais_vigentes` já é o efetivo limitado pelo gasto em segurança (L2-13, Leva 2a).
- **Fiscalização abstrata, sem viatura:** na Leva 2b ninguém vê a polícia. O NPC é multado "fora de cena", e o jogador recebe a multa por SMS. A viatura que segue e aborda só aparece na Leva 3 (§6.8).
- **NPC fora de cena:** **uma blitz por pessoa, norma e dia**, sorteada no primeiro trajeto desobediente do dia, com a chave `H(semente:blitz:<norm_id>:<citizen_id>:<data virtual>)` e chance `fiscalização_bps × LW_NORM_CATCH_BPS / 10000`. Os outros trajetos desobedientes do mesmo dia não sorteiam de novo. Pego:
  - grava `norm_infractions` (causa `blitz:<norm_id>:<citizen_id>:<data>`) e uma memória com fonte para o NPC (ADR 0004);
  - multa: transferência domicílio → tesouro, chave `gov:fine:<semana>:<infraction_id>`, limitada ao saldo disponível; o que faltar é perdoado na Leva 2b e vira dívida com o estado só na Leva 3;
  - **reincidência:** a 3ª infração em 28 dias virtuais vira crime `norm_violation` com flagrante. O flagrante abre a operação pela porta `orderArrest` da etapa 2 do ADR 0009 (no `main` desde o #85), com captura abstrata, custódia e pena da faixa nova (1 a 5 dias).
  - **Quem é a testemunha do flagrante** (revisão do #89, M7): `flagrante_records` (0026) exige `observer_citizen_id`, `perception_id`, `incident_id` e `case_id`. A blitz abstrata escolhe o policial por `H(semente:blitz_officer:<infraction_id>) mod n` entre os policiais individualizados vivos e aptos (sem custódia) com ocupação policial (`publicRoleOf = 'police'`, como em `operations.ts`) e moradia ou trabalho na região da norma, ordenados por id. Na mesma transação, grava o incidente `norm_violation` com o infrator como autor, a percepção `witnessed` desse policial pelas regras da etapa 1 (com memória com fonte), o caso e o flagrante. Sem nenhum policial elegível na região, não há flagrante: a infração fica só com a multa normal (a falta de testemunha não agrava a punição), e o motor grava o alerta `norms.no_officer` uma vez por dia e região.
- **NPC materializado em cena:** obedece pelas mesmas regras na hora de planejar (o `R18` e a rotina). Se desobedeceu, ele dirige; a abordagem física dele pela polícia é da Leva 3 (§6.8).
- **Jogador:** o motor sabe se ele está em veículo pelo `in_vehicle_net_id` do `player.position` (contrato v0.2).
  - Dentro da janela e da região, num veículo que não é de tarefa de NPC, por mais de `LW_NORM_PLAYER_MIN_S` (120 s) seguidos, a cada `LW_NORM_PLAYER_CHECK_MIN` (10 min virtuais) sorteia a blitz com a mesma chance.
  - Pego: `norm_infractions` (`kind = 'player'`), multa por `money.charge_player` (v0.2), com a chave de idempotência da infração, e SMS do número da polícia (`phone.send_message`). O dinheiro entra no tesouro pela conta `ext:qbox`, chave `gov:fine:`.
  - Isenção `officials`: só vale se a lei a incluiu. Sem ela, **o governador também é multado pela própria lei**.
  - **Sem prisão do jogador na Leva 2b:** a base legal recusa alvo jogador (`target_is_player`, ADR 0009), e a pena do governador (Emenda 1, contrato v0.3) ainda não existe. A reincidência dele vira só fato registrado, que a imprensa usará na Leva 3.
  - Passageiro num carro dirigido por NPC (o Carlos): o infrator é o NPC, nunca o jogador.

### 6.6 Trânsito no jogo

- A densidade do trânsito ambiente na janela é **emergente**: `traffic_na_janela = traffic_normal × carros_na_janela / carros_esperados_sem_norma`, com os carros contados da soma das decisões (individualizados + coortes, `behavior_tallies`). Com a taxa de desobediência e as isenções, isso fica perto de 0,05–0,15.
- O motor manda o valor pelo `world.ambient` do ADR 0012 (contrato v0.6), com um snapshot extra no início e no fim da janela (a faixa horária `night` do ADR 0012 não coincide com as 22h).
- **A norma não passa pela suavização do E1** (revisão do #89, M8). O E1 do ADR 0012 tem atraso de 7 dias e passo máximo de ±0,05 por dia; com ele, o trânsito levaria semanas para cair às 22h. Por isso o valor da janela é um **override** da norma, e não um novo alvo do E1:
  - o `AmbientPresenter` calcula o E1 normalmente (com atraso e suavização) e, dentro da janela de uma norma vigente na região, envia `traffic = min(E1, traffic_na_janela)`;
  - a entrada e a saída da janela têm uma rampa curta de `LW_NORM_TRAFFIC_RAMP_MIN` (10 min virtuais), em vez dos 7 dias;
  - o estado suavizado do E1 não é alterado pelo override: na saída da janela, o trânsito volta ao valor do E1 de onde parou.
  - Fica registrado como emenda ao ADR 0012 (§15). A ponte aplica pelo export `qbx_density:SetDensity` (ou o loop próprio com `SetVehicleDensityMultiplierThisFrame` e afins), sem editar recurso de terceiros, como já define o ADR 0012 §6.1.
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
| L1-01 | Escala das penas (`justice.sentence_scale_bps`), só estadual | 5.000–20.000 bps, passo 500 (10.000) | `domain/justice/rules.ts` `custody.sentenceDays` (× escala, em dias inteiros), lido por `sentenceCustody` em `operations.ts` | pena mais longa → custódia mais longa, celas cheias (`custody.no_cell_available`), domicílio sem o salário do preso; na Leva 2b, dissuasão do furto | 0 / − / + | −1500 / 0 / +1500 |
| L1-02 | Rigor da prisão preventiva (`justice.remand_level`) | 0, 1, 2 (1) | `rules.ts` `custody.remandCrimes`: 0 = só homicídio, sequestro e fuga; 1 = a lista de hoje; 2 = a de hoje + agressão e furto | mais presos antes do julgamento, mais celas ocupadas | 0 / − / + | −1000 / 0 / +1000 |
| L1-03 | Prazo da audiência de custódia (`justice.booking_hours`) | 12–72 h, passo 12 (24) | `LW_CUSTODY_BOOKING_HOURS` em `rules.ts` | triagem mais longa ou mais curta na delegacia. **Custo:** prazo longo ocupa as celas da delegacia e tira o preso do trabalho por mais tempo; prazo curto solta mais gente até o julgamento | 0 / − / + | −500 / 0 / +500 |
| L1-04 | Validade do mandado (`justice.warrant_ttl_days`) | 7–90 dias, passo 1 (30) | `LW_WARRANT_TTL_DAYS` em `rules.ts`; o `expired` é gravado pelo job `warrant_expire` em `operations.ts` (enfileirado por `jobs.ts`) | mandado vale mais tempo → mais capturas de foragidos. **Custo:** mais gente presa (celas) e operações vivas por mais tempo; prazo curto deixa foragidos soltos | 0 / − / + | 0 / 0 / +500 |
| L1-05 | Policiais por operação (`police.officers_per_operation`), estadual **ou por região** (a região da operação é a região da última posição conhecida do alvo na abertura) | 1–6 (3) | `LW_POLICE_MAX_PHYSICAL_OFFICERS` → `capture.maxOfficers` (`findPerOfficer`, `escapePerOfficer`, duração da tentativa) em `capture.ts`. Sem teto pelo orçamento na Leva 1: o teto entra na Leva 2a (L2-13) | captura mais rápida e mais provável; na Leva 2b, entra na fiscalização e no risco do furto da região. **Custo na Leva 1:** só político (partidos e afinidade); o custo em dinheiro chega com o L2-13 | + / 0 / + | 0 / +500 / +1000 |
| L1-06 | Persistência da busca (`police.capture_max_attempts`) | 2–10 (5) | `LW_CAPTURE_MAX_ATTEMPTS` em `rules.ts` | menos operações pausadas. **Custo:** mais presos (celas) e, na Leva 2b, policiais presos a operações antigas não reforçam a fiscalização da região; com poucas tentativas, foragidos ficam soltos | + / 0 / + | 0 / 0 / +500 |
| ~~L1-07~~ | Porte de armas: **saiu da Leva 1** (revisão do #89, M3). O degrau 5 (arma de fogo) está bloqueado por `LW_AGR_MAX_STEP` (padrão 3) até a AGR-08, então a lei não teria efeito nenhum. Volta como L3-01 (§7.4), junto com a AGR-08 | — | — | — | — | — |
| L1-08 | Prazo de despejo (`econ.eviction_weeks`) | 2–12 semanas (4) | `LW_ECON_EVICTION_WEEKS` em `config.ts`, repassado por `runtime.ts` como a opção `evictionWeeks` de `economy/close.ts` (e no `configVersion` do marcador); a leitura passa a ser `policyAt` na semana fechada | domicílio endividado fica mais tempo na casa; dívidas acumulam mais | 0 / + / − | +2000 / 0 / −2000 |
| L1-09 | Política de imigração (`population.immigration_bps`), por região | 5.000–15.000 bps, passo 500 (10.000) | multiplicador de `rates.immigration` em `population/migration-flows.ts` (`LW_POP_MIGRATION_RATES`) | taxa de migração da coorte (exceção temporária do §2: ainda sem decisão individual): mais ou menos chegadas, mais população, mais consumo e mais concorrência por emprego | + / + / 0 | −1000 / 0 / +500 |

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
| L2-13 | Efetivo policial limitado pelo orçamento (sem lei própria; vale para o L1-05) | — | `policiais_efetivos(região) = min(L1-05 vigente, teto)`, com `teto = clamp(policiais_seed × r_segurança / 1000, 1, 6)` e `r_segurança` em milésimos (gasto em segurança per capita da semana ÷ o do seed). A captura grava os dois valores em `inputs` | a lei de policiais passa a custar: sem verba de segurança, o número da lei não vira policial na rua | — | — |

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
| Armas | **L3-01 porte de armas** (`weapons.firearm_policy`: 0 proibido, 1 restrito, 2 liberado; multiplica `LW_AGR_FIREARM_P` por 0, 1 ou 2, lido por `stepChance` em `aggression/rules.ts`; partidos 0 / − / +; afinidade −1500 / 0 / +1000) | degrau 5 da agressão (AGR-08); antes disso a lei não tem efeito e não aparece no painel |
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

**Leva 1, migração 0065** (no lugar da 0038, que não será usada; depende da 0017, da 0033, da 0036, do #88, e da 0053):

- `policy_params` (§4.3), só acréscimo, com índice `(param, scope, id DESC)`.
- `CREATE OR REPLACE FUNCTION lw_gov_effect_ok`: aceita `set_policy_param` com `param` no padrão de chave, `scope` (`state` ou `^[a-z_]+$`) e `value` inteiro, e exatamente essas 4 chaves. A função é a mesma que o CHECK de `bills.effects` já usa: trocar o corpo vale para as linhas novas e não invalida as antigas.
- **`lw_gov_party_term` recriada** (revisão do #89, A1, §4.4): `DROP FUNCTION lw_gov_party_term(jsonb, integer, integer, bigint, jsonb, integer, integer, text[])` e `CREATE FUNCTION` com o parâmetro novo `p_policy jsonb`, o caso `set_policy_param`, o caso `set_budget_shares` por nome e exceção para `kind` desconhecido. Nenhum objeto do banco depende da função (ela só é chamada pelo motor), então o `DROP` não cascateia.
- CHECK de `bills`: troca `(status = 'enacted') = (enacted_fiscal_id IS NOT NULL)` por "`enacted_fiscal_id` só com `status = 'enacted'`". A exigência "em vigor tem pelo menos um efeito gravado" passa a ser conferida no motor e no teste LEI-03, porque um CHECK não enxerga outra tabela.
  - **Dependência de nome (revisão do #89, B2):** na 0036 do #88 esse CHECK não tem nome, e o nome gerado pelo Postgres não é estável o bastante para uma migração depender dele. **A migração da Leva 1 depende de o #88 dar nome ao constraint** (proposta: `bills_enacted_fiscal_ck`). O guardião pede isso ao #88; a 0065 faz `ALTER TABLE bills DROP CONSTRAINT bills_enacted_fiscal_ck` e cria o novo com o nome `bills_enacted_fiscal_only_ck`.
- **`lw_gov_interest_term` recriada** (achado da implementação): a função de I da 0053 também tratava todo `kind` que não fosse imposto nem gasto como `set_budget_shares`. Com `set_policy_param`, `shares_bps` vinha nulo e o `greatest`/`least` do SQL (que ignoram nulo) davam I = 1000, contra 0 no motor, e a sessão de votação parava na conferência SQL × TypeScript. A 0065 faz `CREATE OR REPLACE` com o mesmo corpo da 0053 e o caso `set_policy_param` sem efeito fiscal.
- Só objetos novos, três funções recriadas e um CHECK trocado: dá o mesmo resultado em qualquer ordem relativa às 0062, 0063 e 0064, reservadas por PRs abertos (regra 3 do `docs/MIGRATIONS.md`). Não insere NPC.
- **Como ficou na implementação (F5-30):**
  - leitura sem cache em memória: uma consulta por leitura devolve o catálogo inteiro da semana e da região (`policySnapshot`, pelo índice), com o escopo de onde veio cada valor. Um cache por semana não enxergaria a lei sancionada depois da virada (sanção tácita processada atrasada);
  - os domínios não conhecem o governo: a justiça recebe `rulesAt` (regras vigentes no instante e na região, que vão inteiras para o hash de `justice_rules`), a economia recebe `policyAt` (o prazo de despejo da semana fechada, que entra no `optionsVersion` do marcador) e a migração recebe `immigrationMultiplier`. O runtime liga os três com `LW_LAWS_L1_ENABLED` (e `LW_GOV_ENABLED`); com o valor igual ao do seed, a regra sai igual à da configuração (mesma versão);
  - L1-05: a região da operação é a de `citizens.region` do alvo na abertura (a mesma que `police_operations.region` grava); a tentativa lê a região da operação e grava em `inputs.policy` o valor e o escopo lidos;
  - L1-09 só aceita escopo regional, como a tabela do §7.1; a leitura ainda cai no estado e no seed, como as outras;
  - afinidade na pesquisa: `opinion_snapshots` continua com um escritor semanal só (o fechamento do tesouro). Na crise, o termo entra pelo gancho da pesquisa da crise; fora dela, a pesquisa da semana sai quando alguma célula tem afinidade (agora ou na última), repetindo a última e somando a variação dos pontos inteiros. `inputs` grava `affinity` (com o teto), `affinity_sum` (antes do teto), `affinity_parts` (por parâmetro) e `affinity_points`;
  - o contra-projeto do diretor político (ADR 0015) ainda não propõe `set_policy_param`: fica para quando o diretor ligar no catálogo.

**Leva 2a:** sem tabela nova. O teto do efetivo pelo orçamento (L2-13) é só código, com os dois valores nos `inputs` da captura. Famílias `gov:tax:property:`, `gov:transfer:floor:`, `gov:transfer:rent:`, `gov:transfer:transit:`, `gov:bail:`, `gov:fine:` nas famílias fechadas da E6 (código) e nas conferências. A `gov:transfer:` é transferência do tesouro, não emissão: `lw_world_tick_issue_key_allowed` não muda. Se o CHECK de algum vocabulário precisar mudar, migração com a próxima livre.

**Leva 2b:** `conduct_norms`, `norm_infractions`, `behavior_tallies`, `behavior_carry` (§5.1, §6.1), todas com `lw_caused_by_ok` na causa e trigger de só acréscimo onde o texto diz; `norm_violation` em `lw_justice_crime_ok` (lista inteira) e a faixa da pena dela; efeitos `set_norm` e `end_norm` em `lw_gov_effect_ok` e em `lw_gov_party_term` (§4.4). Próxima migração livre na hora.

## 9. Levas, esforço e dependências

| Leva | Itens (BACKLOG) | Esforço (dias-dev) | Depende de |
|---|---|---|---|
| **1** | F5-30: `set_policy_param`, catálogo, `policy_params` (0065), `policyAt` nos 8 leitores, versões das regras recalculadas por semana com os valores vigentes (hoje `justice_rules` e `agr_rules_versions` são gravadas no boot), `P` em SQL e TypeScript (`lw_gov_party_term` recriada), `O` e afinidade, opção no painel; leis L1-01 a L1-06, L1-08 e L1-09 | **10 a 13** | #88 no `main`, com o CHECK de `bills` nomeado (§8, B2); #86 para o painel (sem ele, só seed e testes) |
| **2a** | F5-31: impostos detalhados (L2-01 a L2-03) e retenção no domicílio; F5-32: transferências, multas e efetivo limitado pelo orçamento (L2-04 a L2-09, L2-13) | **12 a 15** | Leva 1; #87 (renda mínima); a retenção dos impostos no domicílio do ADR 0011 §6.3 (pendência do F5-01 no BACKLOG), que a F5-31 implementa junto |
| **2b** | F5-33: forma comum das funções de decisão (inteira, com `behavior_carry`, `COHORT_PROXY`, `TEMPER_PROFILES`, `NIGHT_WORK_BPS`), `behavior_tallies`, camada de normas, função obedecer, toque de recolher (L2-10, L2-11), `R18`, fiscalização abstrata (multa por SMS, sem viatura), multa, reincidência com o policial-testemunha; F5-34: furto v1 (L2-12) e indicador de crime; F5-35: trânsito do toque no jogo (override do E1) | **15 a 19** no motor (F5-33: 10 a 12; F5-34: 5 a 7) **+ 2 a 3** na ponte (F5-35) | Leva 1 (escala das penas, policiais); F5-32 (família `gov:fine:`, efetivo pelo orçamento); policiais individualizados por região para o flagrante (§6.5); etapa 2 do ADR 0009 (no `main`, #85); temperamento do ADR 0010 (no `main`); F5-35 depende de VIS-01 e VIS-02a (ADR 0012, fora do `main`) |
| **3+** | F5-36 a F5-40 (§7.4): porte de armas (L3-01, com a AGR-08), abordagem física, emprego dinâmico, apoiar v1 e protestar, saúde e educação como estoque, indicadores macro | **40 a 70**, por item | etapa 3 do ADR 0009; ADR de empresas; imprensa; calibração das levas anteriores |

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
| LEI-05 | deputado do `mercado` e um do `popular`; lei que sobe a escala das penas | voto | `P` = +1000 e −1000; `O` igual à variação da afinidade da região (§4.5); `S` em SQL (`lw_gov_party_term` com `p_policy`) e em TypeScript iguais (como o GOV-07); um projeto misto (`set_tax_rate` + `set_policy_param` + `set_budget_shares`) dá o mesmo `P` nas duas; um efeito com `kind` desconhecido passado direto à função SQL levanta exceção |
| LEI-06 | (a) só o L1-01 no máximo (20.000); (b) todos os parâmetros da Leva 1 no extremo a favor da faixa `high` (L1-08 no mínimo, os outros no máximo) | pesquisa | (a) o termo do L1-01 na faixa `high` é exatamente +1.500 milipontos e na `low` exatamente −1.500; (b) a soma dos termos é 7.500 e a afinidade gravada é 5.000 (`AFF_CAP`) |
| LEI-07 | L1-05 com 6 policiais estadual; depois uma linha regional de 2 policiais em Sandy Shores | captura abstrata em Los Santos e em Sandy Shores | Los Santos usa 6 e Sandy Shores usa 2 (região da última posição conhecida do alvo na abertura); `inputs` grava o valor e o escopo lidos. Sem teto pelo orçamento na Leva 1 (o teto é o LEI-17, Leva 2a) |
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
| LEI-17 | L1-05 com 6 policiais e o gasto em segurança no seed; depois o gasto em segurança cortado pela metade | captura abstrata | com o gasto do seed, usa `min(6, teto)` = 3 (o teto do L2-13 é `clamp(3 × 1000 / 1000, 1, 6)` = 3: a lei de 6 policiais só vira 6 na rua com o gasto em segurança per capita dobrado); com a metade, usa o teto menor (`clamp(3 × 500 / 1000, 1, 6)` = 1); `inputs` grava a lei e o teto |

### 10.3 Leva 2b: toque de recolher

| Id | Dado | Quando | Então |
|---|---|---|---|
| NOR-01 | toque de recolher 22h–6h em Los Santos, vigente; NPC com agenda "casa → bar" às 22h30, de carro, temperamento neutro | rotina | ele sorteia a obediência com a chave do dia; obedecendo e com o bar a 1.500 m, vai a pé; a 6 km, fica em casa; o mesmo banco e a mesma semente dão o mesmo resultado |
| NOR-02 | 1.000 NPCs simulados com temperamentos da derivação do ADR 0010, sem necessidade, e fiscalização do seed; e uma célula de coorte de 1.000 pessoas com as mesmas entradas | um dia; 20 dias | a taxa de desobediência medida dos indivíduos bate com a média de `p_desobedecer` deles ± 1 ponto percentual, e com a taxa da célula (média sobre `TEMPER_PROFILES`) ± 1 ponto; a célula emite pela conta inteira do §5.1, sem ponto flutuante, e o resto em `behavior_carry` fica entre 0 e 9.999; com fiscalização dobrada, as duas caem |
| NOR-03 | trajeto de carro começado às 21h50 que termina às 22h10 | rotina | termina normalmente (carência); às 22h40 ainda dirigindo, conta como desobediência |
| NOR-04 | o jogador pede ao Carlos (contratado) "vem me buscar às 23h"; a lei sem a isenção `hired_drivers` | turno do agente | recusa `R18_NORM_FORBIDS` sem tarefa nem comando, com o template; com a isenção, aceita; com o sorteio do dia "desobedece", aceita e vira infrator |
| NOR-05 | NPC desobediente fora de cena, sorteio da blitz positivo | fiscalização | `norm_infractions` gravada; multa domicílio → tesouro com `gov:fine:`, limitada ao saldo; memória com fonte no NPC; reprocessar não multa de novo |
| NOR-06 | o mesmo NPC pego 3 vezes em 28 dias | 3ª infração | o policial-testemunha sai do hash entre os policiais individualizados aptos da região; na mesma transação, incidente `norm_violation`, percepção `witnessed` com memória, caso e `flagrante_records` com `observer_citizen_id` preenchido; operação pela `orderArrest`; captura abstrata, custódia e pena de 1 a 5 dias. Sem policial elegível na região: nenhum flagrante, multa normal e alerta `norms.no_officer` |
| NOR-07 | o jogador dirigindo às 23h em Los Santos, `in_vehicle_net_id` presente, por mais de 120 s | blitz sorteada positiva | `money.charge_player` com a chave da infração e SMS da polícia; nenhuma operação contra ele; com a isenção `officials` na lei, nada acontece; como passageiro do Carlos, o infrator é o Carlos |
| NOR-08 | toque vigente e o `world.ambient` ligado (VIS-01/02a) | início da janela | snapshot extra; o `traffic` da região chega a `min(E1, normal × carros contados ÷ esperados)` em até `LW_NORM_TRAFFIC_RAMP_MIN` (10 min virtuais), sem esperar os 7 dias nem o passo de ±0,05 do E1; o estado suavizado do E1 não muda; no fim da janela, volta ao E1 na mesma rampa; sem a v0.6 na ponte, nada é emitido e a norma funciona igual |
| NOR-09 | 8 semanas simuladas com e sem o toque | comparação | com o toque: consumo discricionário de Los Santos menor, imposto de consumo menor, aprovação `low` menor e `high` maior pela afinidade; nenhum indicador foi escrito pela lei (o teste lê `caused_by` de cada linha) |
| NOR-10 | lei que encerra a norma (`end_norm`) | semana seguinte | `valid_to_virtual` gravado; a rotina volta ao carro; infrações antigas continuam contando para a reincidência até 28 dias |

### 10.4 Leva 2b: furto

| Id | Dado | Quando | Então |
|---|---|---|---|
| CRI-01 | NPC em aperto, desempregado, temperamento neutro | semana | `p_furto` = a conta do §5.3, gravada em `inputs`; o sorteio com a mesma semente repete |
| CRI-02 | duas execuções de 8 semanas com a mesma semente e o mesmo seed: (A) sem leis; (B) escala de pena 20.000 (estadual) e 6 policiais por operação só em Los Santos (regional) | comparação | (1) **antes e depois na mesma região:** em Los Santos, o crime de B é menor que o de A; (2) **entre regiões dentro de B:** a queda de Sandy Shores em relação a A vem só da pena (o `risco_bps` dela não mudou), e a de Los Santos é maior, porque soma pena e policiais; (3) em toda diferença, o indicador muda só porque mudaram as decisões de furtar (contagens por célula e por individualizado em `behavior_tallies`), nunca por escrita direta |
| CRI-03 | renda mínima pelo tesouro ligada | 8 semanas | menos domicílios em aperto, `p_furto` médio menor, crime menor; o tesouro paga o custo |
| CRI-04 | furto de um individualizado contra outro individualizado | incidente | transferência só entre as duas contas, até o teto e o saldo; a E5 fecha; o caso segue o ADR 0009 (percepções, mandado, captura) |
| CRI-05 | célula de coorte com 30 pessoas e `p_furto` = 150 bps | 10 semanas | os atos saem pela conta inteira do §5.1 (`x = 30 × 150 + carry`): 4.500, 9.000, 13.500 → 1 ato na 3ª semana, e assim por diante; 4 atos em 10 semanas (45.000 ÷ 10.000), com o resto de 5.000 em `behavior_carry`; somam ao indicador sem criar incidente por pessoa; a `drawWithCarry` em ponto flutuante não é chamada |
| CRI-06 | uma célula `low` em Los Santos e os individualizados `low` da região, metade deles em aperto | semana | o termo de aperto da célula é `40 × 500 / 1000` = 20 bps, e não 40; sem nenhum individualizado `low` na região, vale a `COHORT_PROXY` |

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
| `LW_NORM_CATCH_BPS` | `1500` | fração da fiscalização que vira a blitz do dia (uma por pessoa, norma e dia) |
| `LW_NORM_TRAFFIC_RAMP_MIN` | `10` | rampa do override de trânsito na entrada e na saída da janela (min virtuais), fora da suavização do E1 |
| `LW_NORM_PLAYER_MIN_S` | `120` | segundos reais seguidos no veículo antes de contar para o jogador |
| `LW_NORM_PLAYER_CHECK_MIN` | `10` | intervalo dos sorteios da blitz para o jogador (min virtuais) |
| `LW_NORM_CURFEW_LEISURE_BPS` | `5000` | corte do consumo discricionário de quem obedece, proporcional às horas da janela |
| `LW_CRIME_THEFT_CAP_CENTS` | `20000` | teto do valor do furto entre individualizados |

Pesos das funções de decisão, `AFF_CAP`, `FISC_SEED`, `RISK_SEED`, `DISS_REF`, `COHORT_PROXY`, `TEMPER_PROFILES` e `NIGHT_WORK_BPS` ficam em `gov_rules_versions` (versionados), não em env.

## 13. Padrões do guardião, revisáveis pelo usuário

| Item | Padrão | Alternativas |
|---|---|---|
| **Exceção: afinidade** (§2) | caminho direto lei → aprovação, por fórmula, sem decisão individual; aceito como exceção consciente e **temporária**, limitada a 5 pontos, até a função "apoiar" v1 (F5-38) substituí-la. O guardião confirma com o usuário | tirar a afinidade e deixar a aprovação só com o fiscal até a v1 |
| **Exceção: imigração por taxa** (§2, L1-09) | a lei multiplica a taxa da coorte (F3-04, em ponto flutuante), sem decisão individual; exceção **temporária** até a função "migrar" (Leva 3). O guardião confirma com o usuário | adiar o L1-09 para a Leva 3 |
| Teto da afinidade | 5 pontos de aprovação | 3 (mais peso ao vivido) ou 10 |
| Trabalho noturno das coortes (`NIGHT_WORK_BPS`) | `low` 15%, `mid` 8%, `high` 3% dos empregados | dado medido dos individualizados, quando houver agenda noturna suficiente |
| Valores das coortes sem individualizado de referência (`COHORT_PROXY`) | aperto `low` 300, `mid` 100, `high` 0 milésimos; dívida 0 | — |
| Taxa mínima de desobediência | 0,5% por pessoa e dia | 0 (cidade vazia na janela) |
| Teto do furto | 1,5% por pessoa e semana | — |
| Governador multado pela própria lei sem a isenção | sim | isenção automática |
| Falta ao trabalho por obediência | sem efeito no salário até a Leva 3 | desconto já na Leva 2b |
| Metas da calibração (8 semanas) | crime da região entre 2 e 15 furtos por 1.000 habitantes por semana; desobediência entre 2% e 15%; nenhum despejo a mais que 10% sobre a simulação sem leis | ajuste no PR de calibração |

## 14. Riscos

- **Calibração:** as funções de decisão têm muitos pesos. Mitigação: forma comum, tetos baixos, testes estatísticos (NOR-02, CRI-02) e simulação de 8 semanas antes de ligar cada flag.
- **Volume:** uma decisão por pessoa e dia para a obediência. Com ~100 individualizados e as coortes por célula, cabe no tick; com mais gente, a decisão só é calculada para quem tem trajeto de carro dentro da janela.
- **Lei que não aparece no jogo:** a Leva 1 mexe em parâmetros pouco visíveis (pena, mandado). Mitigação: o painel mostra os contadores (presos, celas, despejos, chegadas) e, na Leva 2b, o crime e o trânsito. Lei que ainda não tem efeito nenhum não entra no catálogo nem no painel (por isso o porte de armas foi para depois da AGR-08).
- **Expectativa do toque de recolher:** o exemplo do usuário ("a polícia vai atrás") só fica visível na Leva 3. Na Leva 2b, a fiscalização é abstrata: o NPC é multado fora de cena e o jogador recebe a multa por SMS, sem ver viatura.
- **Exploração pelo jogador:** subsídios sem teto esvaziariam o tesouro. Mitigação: faixas fechadas, o tesouro negativo vira dívida visível, e a aprovação `high` cai.
- **Dependências fora do `main`:** #88, #86, #87 e VIS-01/02a. A ordem do §9 já as respeita.

## 15. Consequências

- **ADR 0011:** a lista fechada de efeitos ganha `set_policy_param` (Leva 1) e `set_norm`/`end_norm` (Leva 2b); `P` e `O` ganham as regras do §4.4; a opinião ganha o termo de afinidade (§4.5) e passa a ser a versão 0 da função "apoiar"; o tesouro ganha as famílias da Leva 2a e a E6 as confere.
- **ADR 0008:** a renda mínima passa a ser transferência do tesouro quando o governo está ligado; o fechamento ganha IR por faixa, isenção por categoria, imposto sobre moradia e salário mínimo; o consumo discricionário lê a norma.
- **ADR 0009:** escala das penas, rigor da preventiva, prazos e policiais passam a vir de `policy_params`; a lista de crimes ganha `norm_violation`; a fiança entra na triagem.
- **ADR 0012 (emenda):** o `traffic` na janela de uma norma vigente é um **override** que não passa pelo atraso de 7 dias nem pelo passo de ±0,05 do E1: `traffic = min(E1, traffic_na_janela)`, com rampa de `LW_NORM_TRAFFIC_RAMP_MIN`, sem mexer no estado suavizado do E1 (§6.6). O `world.ambient` ganha snapshots extras no início e no fim da janela. O `cri` passa a ser o indicador de crime da Leva 2b.
- **ADR 0013:** a chance do degrau de arma de fogo lê o porte de armas vigente (L3-01), só depois da AGR-08.
- **#88 (0036):** o CHECK `(status = 'enacted') = (enacted_fiscal_id IS NOT NULL)` de `bills` precisa de nome (`bills_enacted_fiscal_ck`) para a 0065 trocá-lo (§8; feito no #88).
- **ADR 0007 e rotina:** a rotina, a camada B e o `Validator` consultam as normas antes de planejar deslocamento de carro.
- **PLAN.md:** novo princípio técnico "Lei → decisão → indicador".
