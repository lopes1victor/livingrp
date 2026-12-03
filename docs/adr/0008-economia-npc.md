# ADR 0008 — Economia dos NPCs: renda, despesas e consumo (F4-01)

- Status: **proposto** (spike para F4-01; Fase 4). Só o ADR; a implementação vem num PR separado.
- Data: 2026-12-03
- Contexto no plano: documento §9 (vida econômica: "contabilidade e causalidade, não números inventados por diálogos de IA"; livro-razão com origem, destino e justificativa; nenhuma LLM movimenta dinheiro), §5.3 (despesas são da camada A), §6.2 (morte muda a renda da família), §14 (modelo de dados); PLAN.md §3 e §5.
- Encaixa em:
  - ledger do #9 (migração 0004: soma zero, só acréscimo, chave idempotente, saldo derivado, contas de cidadão, domicílio e empresa nunca negativas, `sys:world` só via `issueFromWorld` com causa `seed:`/`tick:`/`admin:` e `sinkToWorld`);
  - folha do C5 (0008, `contract_pay_periods`, `money.charge_player`);
  - ADR 0006 (população: `population_tier`, rebaixamento com trava `nonzero_balance`, F3-03 com `endEmploymentOnDeath`);
  - ADR 0007 / #46 (camadas A/B/C, `activity_jobs`, handlers de tick que só enfileiram).

## 1. Contexto

### 1.1 O que já existe

| Já existe | Onde | Uso aqui |
|---|---|---|
| Contas por dono (`citizen`, `household`, `business`, `government`) e contas de sistema `ext:qbox` e `sys:world` | 0001, 0004 | O domicílio ganha uma conta `household/checking` (§3.1). |
| Única fonte de dinheiro de NPC sem jogador: `issueFromWorld` (`sys:world` → conta), com `caused_by` `seed:`, `tick:` ou `admin:`, conferido também no COMMIT | `ledger.ts`, `lw_world_issue_allowed` | O salário de empregador abstrato e o dote de entrada vêm daqui, sempre com causa `tick:` (§2). |
| Sumidouro: `sinkToWorld` (conta → `sys:world`) | `ledger.ts` | Despesas pagas a fornecedores abstratos (§4). |
| Contrato com jogador: o salário vem do jogador (`money.charge_player`, `ext:qbox` → conta pessoal do NPC) | C5 | Não muda. A conta pessoal repassa ao domicílio (§3.2). |
| Ocupações com `salary_cents` e `pay_period`, com empregador nulo (empresa ainda abstrata) para os gerados (F3-02) | `occupations` | Renda de emprego abstrato (§3.3). |
| Rebaixamento travado por `nonzero_balance` da conta **pessoal** | ADR 0006 §8, `demotion.ts` | O repasse semanal zera a conta pessoal; o domicílio rebaixado fica congelado (§6). |
| Morte encerra os contratos com jogador e cancela as cobranças não entregues | F3-03, `employment/death.ts` | A morte também encerra a ocupação abstrata; a renda do domicílio cai (§7). |
| Camadas: a A faz "rotina, sono, despesas, trabalho" por regra; os ticks só enfileiram `activity_jobs`, e o worker processa um job por transação | ADR 0007 §1.1, §2 | A economia é um job da camada A por domicílio (§5). |

### 1.2 O que falta

Hoje só os NPCs contratados por jogador têm dinheiro entrando, e ninguém gasta. Não há aluguel, comida, transporte nem combustível. As coortes (os 90%) não têm dinheiro no ledger e não consomem nada.

## 2. Decisões em uma frase cada

1. **A unidade econômica é o domicílio:** renda entra e despesa sai da conta `household` dele. A conta pessoal fica para o que já é pessoal (contrato com jogador, ponte) e repassa ao domicílio toda semana.
2. **Dinheiro só nasce de três jeitos, todos auditáveis:**
   - do jogador, pela ponte (`ext:qbox`, já existe);
   - emissão do mundo com causa `tick:` para salário de empregador abstrato e dote de entrada de domicílio (§3.3, §3.4);
   - `admin:` com motivo.

   Nada é criado com causa `event:`, `task:`, `decision:` ou de IA.
3. **Despesas recorrentes por regra e tabela de preços** (aluguel, comida, transporte, combustível): cobradas no fechamento semanal do domicílio e pagas a fornecedores abstratos via `sinkToWorld`. Quando existirem empresas (F4 seguinte), passam a transferências para a conta delas.
4. **Coortes consomem de forma agregada e fora do ledger:** demanda por região, categoria e semana numa tabela de indicadores. O dinheiro das coortes é abstrato e não entra no ledger, que só tem quem existe individualmente.
5. **Saldo nunca fica negativo:**
   - o que não dá para pagar vira **dívida registrada** (`household_debts`), quitada antes das despesas seguintes;
   - dívidas geram eventos com efeito: memória, relevância e, no aluguel, despejo.
6. **A IA não decide valores:**
   - salários, preços, consumo e dívidas saem de tabelas de configuração e regras;
   - a camada B lê saldo e dívidas como contexto e pode propor uma ação ("procurar emprego mais barato"), mas a ação passa pelo `Validator`;
   - nenhuma intenção carrega valor para movimento NPC↔NPC.
7. **Uma transação por domicílio e semana, idempotente por chave de período:** o tick lento só enfileira; o worker da camada A faz o fechamento; reprocessar ou recuperar ticks atrasados não duplica.

## 3. Renda

### 3.1 Contas

- `household/checking` por domicílio: `ensureOwnerAccount({ owner_kind: 'household', owner_id })`, criada no primeiro fechamento.
- `citizen/checking` (já existe para quem tem contrato com jogador).
- Cidadão `individual` vivo sem domicílio aberto: a conta pessoal faz o papel do domicílio ("domicílio de um"), e as mesmas regras valem sobre ela.

### 3.2 Repasse pessoal → domicílio

No fechamento semanal, o saldo **disponível** da conta pessoal de cada membro (saldo menos reservas de `pay_player` pendentes) vai para o domicílio:

- `postTransaction` interno, sem `sys:world`;
- chave `econ:transfer:<citizen_id>:<semana>`;
- causa `tick:slow:<N>`.

Com isso, a trava `nonzero_balance` do ADR 0006 §8 só segura quem tem dinheiro pendente de verdade (reservas ou renda recebida depois do fechamento), e não todo NPC que já trabalhou.

### 3.3 Salário de emprego abstrato

Para cada ocupação com:

- `employment_type = 'employee'`;
- `employer_citizen_id IS NULL` e `employer_business_id IS NULL`, ou seja, empresa ainda abstrata;
- vigente no período;
- de cidadão `individual` vivo,

o fechamento paga os **períodos completos** vencidos, como no C5:

- `issueFromWorld` para a conta do domicílio;
- chave `econ:wage:<occupation_id>:<n>` e causa `tick:slow:<N>`;
- valor = `salary_cents` da ocupação, sem pró-rata e sem pagar adiantado;
- no máximo `LW_ECON_MAX_WAGE_PERIODS_PER_RUN` (padrão 4) períodos por execução, para a recuperação depois de motor parado.

Ocupação com empregador jogador continua no C5 (o jogador paga pela ponte). Autônomo (`self_employed`, o Carlos) não recebe salário do mundo: a renda dele são as corridas pagas por jogador.

Quando F4 criar empresas, a ocupação com `employer_business_id` passa a ser paga pela conta da empresa (`postTransaction` empresa → domicílio). Se a empresa não tiver saldo, o salário vira dívida da empresa: outra ADR. A emissão `tick:` fica só para o empregador abstrato que sobrar.

### 3.4 Dote de entrada

Domicílio individualizado sem a transação `econ:endow:<household_id>` recebe um saldo inicial:

- vem do gerador, da promoção (F3-06) ou é o seed do Carlos que ainda não tem dote;
- valor = `LW_ECON_ENDOWMENT_WEEKS` (padrão 4) × despesa semanal estimada do domicílio pela tabela (§4), limitado pela faixa de renda dos membros;
- `issueFromWorld` com causa `tick:slow:<N>`, porque a promoção tem causa `event:`/`contract:`, que não pode emitir. Por isso o dote é sempre do fechamento seguinte.

Nascimento (F3-03) não ganha dote: o bebê entra na conta do domicílio como mais um consumidor.

## 4. Despesas recorrentes

Valores de `LW_ECON_PRICES` (JSON parcial sobre padrões ilustrativos, como `LW_POP_RATES`), em centavos de USD e múltiplos de 100, porque o Qbox só aceita dólar inteiro:

| Categoria | Regra (por semana) | Base |
|---|---|---|
| `rent` (aluguel) | tabela por região × número de membros vivos (1, 2, 3–4, 5+) | domicílio com `place_id`; sem casa, zero |
| `food` (comida) | por membro vivo, por faixa etária (0_4, 5_14, adulto, 65_plus) | todo domicílio |
| `transport` (transporte) | por membro com ocupação vigente que **não** tem veículo próprio, por dia de trabalho da agenda da ocupação | ida e volta |
| `fuel` (combustível) | km rodados pelos veículos dos membros na semana × consumo (`L/100 km`) × preço por litro | `citizen_position_log` (§4.1) |

- **Ordem de prioridade do pagamento:**
  1. dívidas em aberto, das mais antigas para as mais novas;
  2. `food`;
  3. `rent`;
  4. `transport`;
  5. `fuel`.
- **Lançamento:** uma transação por categoria, `sinkToWorld` com chave `econ:expense:<household_id>:<categoria>:<semana>` e causa `tick:slow:<N>`. A descrição traz a base do cálculo (membros, km, preço), para auditoria.
- **Semana:** semana ISO da hora virtual de **fim** do período (domingo 23:59:59 virtual). O fechamento só cobra semanas encerradas.

### 4.1 Km do combustível

Para cada veículo com `owner_citizen_id` de um membro, soma os trechos `in_transit` com aquele `vehicle_id` gravados em `citizen_position_log` cuja chegada caiu na semana:

- distância entre origem e destino × `LW_ECON_ROUTE_FACTOR` (padrão 1,3, como o tempo de viagem do C4);
- sem trechos na semana, zero (carro parado não gasta).

Isso cobre rotina, tarefas e viagens abstratas, sem depender da ponte. Quando a ponte reportar odômetro (F4/C6), passa a ser a fonte.

## 5. Onde roda (camadas e ticks)

- **Tick lento (`slow`):** um handler `economy.enqueue` escolhe os domicílios com semana encerrada ainda não fechada e insere um job `economy_week` por domicílio em `activity_jobs`.
  - `dedupe_key = economy:<household_id>:<semana>`;
  - SQL curto, determinístico, com `lock_timeout` local, como no ADR 0007 §2.
- **Worker (ADR 0007 §4.3):** o job faz o fechamento numa transação própria. Ordem:
  1. repasse (§3.2);
  2. salários (§3.3);
  3. dote (§3.4);
  4. dívidas e despesas (§4, §6);
  5. eventos (§6.2).

  Ordem de travas: domicílio (`households FOR UPDATE`) → cidadãos membros em ordem de `id` → contas (o ledger trava a conta debitada pela `debit_version`) → relógio no COMMIT.
- **Independe da camada:** A, B e C pagam contas igual. A camada só muda quem **usa** o resultado:
  - a B põe saldo e dívidas no contexto do plano;
  - a C pode tornar visível um gasto que já aconteceu (o NPC "vai ao mercado"), sem gastar de novo: o gasto é sempre o do fechamento.
- **Domicílio rebaixado** (todos os membros `aggregated`): o job não roda; a conta fica **congelada** (§6.3).
- **Recuperação:** cada semana devida vira um job, até `LW_ECON_MAX_WEEKS_PER_RUN` (padrão 8) por passada. Como as chaves são por período, rodar atrasado dá o mesmo resultado que rodar na hora.

## 6. Saldo insuficiente, dívida e eventos

### 6.1 Dívida

Se o disponível do domicílio não cobre uma categoria:

- paga o que der (múltiplo de 100);
- o resto vira uma linha em `household_debts`, uma por categoria e semana.

A dívida **não é dinheiro no ledger**: é uma obrigação com fornecedor abstrato e é quitada com `sinkToWorld` quando entrar dinheiro.

```sql
CREATE TABLE household_debts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id    uuid NOT NULL REFERENCES households (id),
  category        text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel')),
  period          text NOT NULL,                 -- semana ISO, ex.: '2026-W49'
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  paid_cents      bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0 AND paid_cents <= amount_cents),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'written_off')),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, category, period),
  CHECK ((status = 'paid') = (paid_cents = amount_cents))
);
```

Cada pagamento de dívida é um `sinkToWorld` com chave `econ:debt:<debt_id>:<semana do pagamento>`.

`written_off` só por `admin:` com motivo, ou por despejo no caso do aluguel (§6.2). Dívida de comida não pode ser perdoada pela regra: ela gera o evento de fome.

### 6.2 Eventos (regra fixa, sem IA)

| Condição | Efeito |
|---|---|
| Domicílio com dívida aberta | Memória de cada adulto com fonte `economy:<household_id>:<semana>` e importância 5 (aluguel 6); sinal de relevância `economy.arrears` (ADR 0007 §3.3), que pode subir o NPC para a camada B |
| Aluguel em atraso há `LW_ECON_EVICTION_WEEKS` (padrão 4) semanas | **Despejo:** `households.place_id = NULL` (a casa volta ao catálogo do gerador), dívida de aluguel `written_off` com causa `tick:`, memória de importância 8. A rotina leva os membros para o lugar de trabalho ou para o abrigo da região (`places.kind = 'shelter'`, quando houver) |
| Comida em atraso há 2 semanas | Memória de importância 7 e sinal de relevância; a necessidade "fome" entra no contexto da camada B |
| Saldo + renda semanal abaixo da despesa por `LW_ECON_HARDSHIP_WEEKS` (padrão 6) semanas seguidas | Indicador `economy.hardship` para a demografia (F3-04, emigração por custo, documento §6.3). Este ADR só grava o indicador |

Memórias passam pelo módulo do C1 (fonte, importância, sem IA). Os eventos vão para `system_alerts` só quando são anomalia (dote negativo, emissão recusada), não no fluxo normal.

### 6.3 Rebaixamento e re-promoção

- O ADR 0006 §8 trava o rebaixamento por saldo **pessoal** ≠ 0; o repasse semanal zera esse saldo.
- O saldo do **domicílio** não trava: o domicílio rebaixado mantém a conta **congelada**. Ela não recebe nem paga, e o dinheiro não some numa coorte. As dívidas abertas também ficam congeladas.
- Na re-promoção (§7.3 do ADR 0006), o domicílio volta a fechar semanas **a partir da semana da re-promoção**: não cobra as semanas em que esteve agregado e não ganha dote novo, porque já tem a transação `econ:endow`.

## 7. Demografia

- **Morte (F3-03):** o `endEmploymentOnDeath` passa também a encerrar a ocupação **abstrata** do morto (`valid_to`, `ended_reason = 'death'`).
  - A renda dele sai do domicílio a partir do período seguinte; os períodos completos até a morte são pagos.
  - O morto deixa de contar em `food` e `transport`.
  - O saldo da conta pessoal **não** é repassado depois da morte: herança é pendência do BACKLOG. O veículo dele continua contando combustível só se outro membro dirigir (trechos com aquele `vehicle_id`).
- **Nascimento:** o bebê entra em `food` na semana seguinte.
- **Domicílio que fica sem membro vivo:**
  - a conta fica congelada, à espera da herança;
  - as dívidas abertas são `written_off` com causa `tick:` e motivo `domicílio extinto`;
  - a casa é liberada.
- **Migração interna (F3-04):** muda a tabela de aluguel pela região nova a partir da semana seguinte.

## 8. Consumo das coortes (agregado)

O dinheiro das coortes não existe no ledger. Em vez dele, o fechamento semanal **por região** grava a demanda:

```sql
CREATE TABLE cohort_consumption (
  region_code  text NOT NULL REFERENCES regions (code),
  period       text NOT NULL,                   -- semana ISO
  category     text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel', 'other')),
  people       integer NOT NULL CHECK (people >= 0),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  PRIMARY KEY (region_code, period, category)
);
```

- **Cálculo:**
  - `size` das células × consumo per capita da tabela por faixa etária e de renda (`income_band`, com `none` → mínimo);
  - transporte só para `employed`;
  - aluguel por pessoa adulta, dividido pelo tamanho médio de domicílio da região.
- **Agendamento:** job `economy_cohorts:<região>:<semana>`, enfileirado pelo mesmo handler.
- **Uso:** só indicador (painel admin, métricas). Quando houver empresas e governo (F4/F5), vira **receita** deles, que entra no ledger como emissão `tick:` com chave por região e semana, ou seja, dinheiro de fora do mundo individual, explícito. Isso fica para outra ADR; aqui é só a tabela e o cálculo.

## 9. Conservação e conferência

- **Ledger:** soma zero por transação, que o banco já garante. `sys:world` só se move por `issueFromWorld` ou `sinkToWorld`.
- **Conferência semanal** (job `economy_check:<semana>`, `REPEATABLE READ READ ONLY`, como a reconciliação demográfica), gravada em `economy_checks`, com alerta se divergir:
  - (E1) toda transação com chave `econ:wage:`, `econ:endow:` e `econ:expense:` tem causa `tick:`, e só essas famílias de chave emitem ou absorvem em `sys:world` fora de `seed:`/`admin:`;
  - (E2) Σ `econ:wage:` da semana = Σ `salary_cents` das ocupações abstratas devidas na semana (por ocupação);
  - (E3) nenhuma conta `household` ou `citizen` negativa (o banco já recusa; a conferência só confirma);
  - (E4) dívida aberta → nenhuma despesa paga da mesma categoria e semana além do que cabia.
- **Métricas:**
  - `economy_world_issued_total{kind=wage|endow|admin}`, `economy_world_sunk_total{category}`;
  - `economy_households_in_debt{region}`, `economy_evictions_total`;
  - `economy_cohort_demand_cents{region,category}`.

## 10. Configuração

| Variável | Padrão | O que é |
|---|---|---|
| `LW_ECON_PRICES` | `{}` (padrões ilustrativos no código) | aluguel por região e tamanho; comida por faixa; transporte por dia; litro de combustível; consumo `L/100 km`; consumo per capita das coortes |
| `LW_ECON_ENDOWMENT_WEEKS` | 4 | semanas de despesa do dote de entrada |
| `LW_ECON_EVICTION_WEEKS` | 4 | semanas de aluguel atrasado até o despejo |
| `LW_ECON_HARDSHIP_WEEKS` | 6 | semanas de aperto até o indicador para a migração |
| `LW_ECON_ROUTE_FACTOR` | 1,3 | km de rota sobre a distância em linha reta |
| `LW_ECON_MAX_WEEKS_PER_RUN` / `LW_ECON_MAX_WAGE_PERIODS_PER_RUN` | 8 / 4 | teto de recuperação por passada |

Os valores são **ilustrativos**, como as taxas demográficas (documento §6.5): servem à mecânica, não são calibração.

## 11. Casos de teste (Given / When / Then)

- **ECO-01** Given um domicílio gerado com dois adultos empregados (empresa abstrata) e semana encerrada. When o fechamento roda. Then dois salários `econ:wage:` (causa `tick:`), despesas por categoria (`sinkToWorld`) e soma global zero.
- **ECO-02** Given o mesmo fechamento rodado de novo, ou o tick recuperado depois de reinício. Then nenhuma transação, dívida ou memória nova.
- **ECO-03** Given saldo menor que a comida da semana. Then paga o que der (múltiplo de 100), abre dívida `food`, a conta não fica negativa e a memória é gravada. With renda na semana seguinte, a dívida é paga antes das despesas novas.
- **ECO-04** Given aluguel em atraso há 4 semanas. Then despejo: `place_id` nulo, dívida `written_off`, casa livre para o gerador.
- **ECO-05** Given NPC com contrato de jogador, salário recebido pela ponte. When fechamento. Then repasse pessoal → domicílio com o disponível (reservas de `pay_player` pendentes ficam); depois disso o domicílio pode ser rebaixado sem `nonzero_balance`.
- **ECO-06** Given membro morre no meio da semana (F3-03). Then a ocupação abstrata é encerrada com `death`; o período completo anterior é pago; o seguinte não; comida e transporte da semana seguinte sem ele.
- **ECO-07** Given Carlos dirigiu 12 km em trechos com o carro dele na semana. Then `fuel` = 12 × 1,3 × consumo × preço, arredondado para dólar, com a base na descrição.
- **ECO-08** Given um domicílio promovido por `event:` (F3-06). Then o dote só aparece no fechamento seguinte, com causa `tick:`; um `issueFromWorld` com causa `event:` é recusado pelo ledger.
- **ECO-09** Given domicílio rebaixado com saldo. Then nenhum fechamento enquanto agregado; saldo intacto; na re-promoção, volta a fechar só a partir dessa semana e sem dote novo.
- **ECO-10** Given coortes de Los Santos. When fechamento das coortes. Then `cohort_consumption` por categoria, nenhuma transação no ledger.
- **ECO-11** Given a camada B propõe "pagar o aluguel do vizinho" com valor. Then o `Validator` recusa: valor em movimento NPC↔NPC não vem de IA.
- **ECO-12** Given um ano virtual acelerado com o MVP (100 individualizados). Then E1–E4 ok em todas as semanas, soma global zero, `sys:world` = −(emissões) + (sumidouros), nenhum alerta.

## 12. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Emissão de salário abstrato maior que as despesas: inflação de saldo | Todo NPC fica rico; dinheiro perde sentido | Preços e salários na mesma tabela; métrica emitido × absorvido por semana; quando houver empresas, o salário sai da receita delas |
| Despesas maiores que a renda: todos endividados e despejados | Mundo em colapso | Calibração por config; indicador `hardship`; teste de um ano conferindo a fração endividada |
| Km do combustível por linha reta subestima a rota | Custo baixo | Fator de rota; odômetro da ponte depois |
| Job semanal por domicílio pesado na recuperação | Fila do worker | Teto por passada; uma transação por domicílio e semana |
| Conta de domicílio congelada no rebaixamento acumula | Dinheiro parado | Visível no painel; herança e consolidação são pendências |

## 13. Consequências

- O NPC passa a ter um orçamento com causa para cada centavo: o jogador ou a ponte, o salário do mundo com `tick:`, ou o admin com motivo.
- Despesa, dívida e despejo viram regras testáveis, e a IA só usa o resultado como contexto.
- A morte e o nascimento mudam a renda e o consumo do domicílio, sem lógica a mais na demografia.
- Empresas e governo (F4/F5) entram trocando o fornecedor abstrato (`sys:world`) pela conta deles, sem mudar as chaves nem o fechamento.
