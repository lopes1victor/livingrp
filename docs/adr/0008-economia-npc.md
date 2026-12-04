# ADR 0008 — Economia dos NPCs: renda, despesas e consumo (F4-01)

- Status: **proposto** (spike para F4-01; Fase 4). Só o ADR; a implementação vem num PR separado. Revisão 2, depois da revisão do PR #48.
- Data: 2026-12-03
- Migração da implementação: **0023** (reservada em `docs/MIGRATIONS.md`; depende de 0004, 0008, 0017 e 0020).
- Contexto no plano: documento §9 (vida econômica: "contabilidade e causalidade, não números inventados por diálogos de IA"; livro-razão com origem, destino e justificativa; nenhuma LLM movimenta dinheiro), §5.3 (despesas são da camada A), §6.2 (morte muda a renda da família), §14 (modelo de dados); PLAN.md §3 e §5.
- Encaixa em:
  - ledger do #9 (0004: soma zero, só acréscimo, chave idempotente, saldo derivado, contas de NPC nunca negativas, `sys:world` só via `issueFromWorld`/`sinkToWorld`, `lw_world_issue_allowed`, `lw_ledger_check_restricted`);
  - folha do C5 (0008, `contract_pay_periods`, `money.charge_player`);
  - ADR 0006 (população: `population_tier`, rebaixamento com trava `nonzero_balance`; F3-03 com `endEmploymentOnDeath` e 0020; trava `slice_protagonist` do #44);
  - ADR 0007 / #46 (camadas A/B/C, `activity_jobs`, handlers de tick que só enfileiram).

## 1. Contexto

### 1.1 O que já existe

| Já existe | Onde | Uso aqui |
|---|---|---|
| Contas por dono (`citizen`, `household`, `business`, `government`) e contas de sistema `ext:qbox` e `sys:world` | 0001, 0004 | O domicílio ganha uma conta `household/checking` (§3.1). |
| Emissão de dinheiro de NPC sem jogador: `issueFromWorld` (`sys:world` → conta). O banco hoje só exige o **prefixo** da causa (`seed:`/`tick:`/`admin:`) | `ledger.ts`, `lw_world_issue_allowed`, `lw_ledger_check_restricted` | Fica mais restrita: com `tick:`, só uma lista fechada de famílias de chave pode emitir, conferida no COMMIT (§2.1). |
| Sumidouro: `sinkToWorld` (conta → `sys:world`) | `ledger.ts` | Despesas e quitação de dívida com fornecedores abstratos (§4, §6). |
| Contrato com jogador: o salário vem do jogador (`money.charge_player`, `ext:qbox` → conta pessoal do NPC) | C5 | Não muda. A conta pessoal repassa ao domicílio (§3.2). |
| Ocupações com `salary_cents` e `pay_period`, com empregador nulo (empresa ainda abstrata) para os gerados (F3-02) | `occupations` | Renda de emprego abstrato (§3.3). |
| Rebaixamento travado por `nonzero_balance` da conta **pessoal** | ADR 0006 §8, `demotion.ts` | O repasse semanal zera a conta pessoal; membro morto não trava (§6.4); o domicílio rebaixado fica congelado. |
| Morte encerra os contratos com jogador e cancela as cobranças não entregues | F3-03, `employment/death.ts`, 0020 | A morte também encerra a ocupação abstrata; a renda do domicílio cai (§7). |
| Trava `slice_protagonist` (Carlos, Marta, Lucas) | #44, seed | Protege o domicílio do slice das consequências automáticas (§6.3). |
| Camadas: a A faz "rotina, sono, despesas, trabalho" por regra; os ticks só enfileiram `activity_jobs`, e o worker processa um job por transação | ADR 0007 §1.1, §2 | A economia é um job da camada A por domicílio (§5). |

### 1.2 O que falta

Hoje só os NPCs contratados por jogador têm dinheiro entrando, e ninguém gasta. Não há aluguel, comida, transporte nem combustível. As coortes (os 90%) não têm dinheiro no ledger e não consomem nada.

## 2. Decisões em uma frase cada

1. **A unidade econômica é o domicílio:** renda entra e despesa sai da conta `household` dele. A conta pessoal fica para o que já é pessoal (contrato com jogador, ponte) e repassa ao domicílio toda semana.
2. **Dinheiro só nasce de três jeitos, e o banco confere no COMMIT:**
   - do jogador, pela ponte (`ext:qbox`, já existe);
   - emissão do mundo com causa `tick:` **e** chave numa lista fechada (`econ:wage:`, `econ:endow:`), dentro de um teto por domicílio, região e semana (§2.1, §3.5);
   - `seed:` e `admin:` com motivo, como hoje.

   Nada é criado com causa `event:`, `task:`, `decision:` ou de IA.
3. **Despesas recorrentes por regra e tabela de preços** (aluguel, comida, transporte, combustível): cobradas no fechamento semanal do domicílio e pagas a fornecedores abstratos via `sinkToWorld`. Quando existirem empresas (F4 seguinte), passam a transferências para a conta delas.
4. **Coortes consomem de forma agregada e fora do ledger:** demanda por região, categoria e semana numa tabela de indicadores.
5. **Saldo nunca fica negativo:**
   - o que não dá para pagar vira **dívida registrada**, com pagamentos numa tabela só de acréscimo;
   - dívidas geram eventos por regra: memória, relevância e, no aluguel, despejo;
   - os protagonistas do slice ficam protegidos das consequências (§6.3).
6. **A IA não decide valores:**
   - salários, preços, consumo e dívidas saem de tabelas de configuração e regras;
   - a camada B lê saldo e dívidas como contexto e pode propor uma ação, que passa pelo `Validator`;
   - nenhuma intenção carrega valor para movimento NPC↔NPC.
7. **Fechamento determinístico:** a semana N de um domicílio só fecha depois da N−1. Cada salário pertence à semana em que o período terminou. Fechar atrasado, em qualquer ordem de jobs, dá o mesmo resultado que fechar em tempo real (§5.2).

### 2.1 Trava no banco (extensão de `lw_ledger_check_restricted`, na 0023)

```sql
-- Famílias de chave que podem emitir em sys:world com causa tick: (lista fechada; nova família só por ADR).
CREATE FUNCTION lw_world_tick_issue_key_allowed(p_key text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_key ~ '^econ:(wage|endow):\S'
$$;
```

No ramo `v_code = 'sys:world' AND NEW.amount_cents < 0` (emissão) de `lw_ledger_check_restricted`:

- continua exigindo `lw_world_issue_allowed(v_caused_by)`;
- **e**, se `v_caused_by LIKE 'tick:%'`, exige `lw_world_tick_issue_key_allowed(v_key)`. Senão:
  `RAISE EXCEPTION 'ledger: emissão com tick: só para as famílias econ:wage:/econ:endow: (chave %)'`.

`seed:` e `admin:` não mudam. `issueFromWorld` repete a regra antes de gravar, para dar erro claro. Assim, um handler de tick qualquer (rotina, folha, população, o worker da camada B) que tente emitir com `tick:` fora dessas famílias falha no COMMIT. A conferência E1 (§9) vira só confirmação.

O teste do ledger que hoje emite com `tick:salario` e chave aleatória passa a usar uma chave `econ:wage:`; a recusa da chave fora da lista ganha teste (ECO-13).

## 3. Renda

### 3.1 Contas

- `household/checking` por domicílio: `ensureOwnerAccount({ owner_kind: 'household', owner_id })`, criada no primeiro fechamento.
- `citizen/checking` (já existe para quem tem contrato com jogador).
- Cidadão `individual` vivo sem domicílio aberto: a conta pessoal faz o papel do domicílio ("domicílio de um"), e as mesmas regras valem sobre ela, com `household_id` = id do cidadão nas chaves.

### 3.2 Repasse pessoal → domicílio

No fechamento semanal, o saldo **disponível** da conta pessoal de cada membro **vivo** (saldo menos reservas de `pay_player` pendentes) vai para o domicílio:

- `postTransaction` interno, sem `sys:world`;
- chave `econ:transfer:<citizen_id>:<semana>`, causa `tick:slow:<N>`;
- o disponível é calculado **sob a trava da conta pessoal** (`accounts ... FOR UPDATE`, a mesma linha cuja `debit_version` o ledger usa), na transação do lançamento. Uma reserva de `pay_player` criada em paralelo espera a trava, em vez de fazer o lançamento falhar e cair em retry.

Com isso, a trava `nonzero_balance` do ADR 0006 §8 só segura quem tem dinheiro pendente de verdade (reservas, ou renda que chegou depois do fechamento).

### 3.3 Salário de emprego abstrato

Para cada ocupação com:

- `employment_type = 'employee'`;
- `employer_citizen_id IS NULL` e `employer_business_id IS NULL`, ou seja, empresa ainda abstrata;
- de cidadão `individual` vivo no fim do período,

cada **período completo** pertence à **semana em que termina** (`valid_from + (n+1) × período`, na semana ISO virtual). O fechamento da semana W paga **todos** os períodos que terminam em W, sem pró-rata e sem adiantamento:

- `issueFromWorld` para a conta do domicílio;
- chave `econ:wage:<occupation_id>:<n>`, causa `tick:slow:<N>`;
- valor = `salary_cents`, dentro do teto da semana (§3.5).

Não há teto de períodos por execução: o teto de recuperação é de **semanas** por passada (`LW_ECON_MAX_WEEKS_PER_RUN`, §5.2). Assim, a renda de uma semana nunca fica para outra execução, e não surge dívida fantasma na recuperação.

Ocupação com empregador jogador continua no C5 (o jogador paga pela ponte). Autônomo (`self_employed`, o Carlos) não recebe salário do mundo: a renda dele são as corridas pagas por jogador.

Quando F4 criar empresas, a ocupação com `employer_business_id` passa a ser paga pela conta da empresa. A família `econ:wage:` fica só para o empregador abstrato que sobrar.

### 3.4 Dote de entrada: uma vez por pessoa

O dote é **por pessoa**, não por domicílio. Assim, um domicílio recriado ou re-promovido com as mesmas pessoas não recebe de novo.

```sql
CREATE TABLE economy_endowments (
  citizen_id            uuid PRIMARY KEY REFERENCES citizens (id),
  household_id          uuid NOT NULL,                 -- domicílio (ou cidadão) que recebeu
  ledger_transaction_id uuid NOT NULL REFERENCES ledger_transactions (id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0),
  created_at            timestamptz NOT NULL DEFAULT now()
);
```

- **Quando:** no primeiro fechamento do domicílio que tenha membro contado e **adulto (18+)** no fim da semana, ainda sem linha em `economy_endowments`. A pessoa veio do gerador, da promoção (F3-06), ou é do seed sem dote.
- **Valor:** por pessoa nova, `LW_ECON_ENDOWMENT_WEEKS` (padrão 4) × a parte dela na despesa semanal estimada (§4), limitado pela faixa de renda dela.
- **Lançamento:** uma transação `issueFromWorld` com chave `econ:endow:<household_id>:<semana>` e causa `tick:slow:<N>`. As linhas de `economy_endowments` (PK por cidadão) entram na mesma transação, então uma corrida que tente dotar a mesma pessoa duas vezes falha na PK.
- **Por que `tick:`:** a promoção tem causa `event:`/`contract:`, que não pode emitir. Por isso o dote é sempre do fechamento seguinte.
- **Sem dote:** crianças e nascimentos (F3-03); o bebê é mais um consumidor do domicílio.
- **Ao virar adulto (decisão da revisão do #58):** quem nasceu no mundo, ou chegou criança, recebe a parte dele no fechamento da semana em que faz **18 anos**, com o mesmo valor e o mesmo teto pela faixa de renda. Não há dote aos 15: a idade de trabalho do modelo de população não muda a regra do dote.

### 3.5 Teto de emissão por região e semana

O salário abstrato é emissão sem contrapartida, então precisa de limite verificável e **determinístico**, que não dependa da ordem dos jobs:

- **Teto do domicílio:** `cap(h, W) = LW_ECON_WAGE_CAP_PER_WORKER_WEEK` × membros vivos com ocupação abstrata em W.
- **Teto da região:** soma dos tetos dos domicílios dela. É proporcional à população individualizada empregada e não depende de qual domicílio fecha primeiro.
- **Acima do teto:** o que exceder vira **atraso de salário da empresa abstrata**, uma linha em `abstract_wage_arrears` (ocupação, período, valor), e gera `system_alerts` `economy.wage_cap_exceeded`. Nunca é emissão extra. O atraso é pago antes dos salários do período nas semanas seguintes, dentro do teto delas.
- **Dote:** fica fora desse teto (é único por pessoa), mas entra na conferência E5.

Com o padrão do teto acima do maior `salary_cents` semanal da tabela de ocupações, o teto só morde se alguém criar ocupação abstrata com salário fora da tabela. É uma rede de segurança e um alarme, não o caminho normal.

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
- **Lançamento:** uma transação por categoria, `sinkToWorld` com chave `econ:expense:<household_id>:<categoria>:<semana>` e causa `tick:slow:<N>`.
- **Descrição (privacidade):** traz só a base do cálculo em contagens e números ("2 adultos, 1 criança; 12 km; $1,80/L"), **nunca nomes** de NPC ou de jogador. O painel (#38) mascara só o padrão de liquidação, então a regra vale para todo texto de transação da economia.
- **Semana:** semana ISO da hora virtual de **fim** do período (domingo 23:59:59 virtual). O fechamento só cobra semanas encerradas.

### 4.1 Km do combustível

Para cada veículo com `owner_citizen_id` de um membro, soma os trechos `in_transit` com aquele `vehicle_id` gravados em `citizen_position_log` cuja chegada caiu na semana:

- distância entre origem e destino × `LW_ECON_ROUTE_FACTOR` (padrão 1,3, como o tempo de viagem do C4);
- sem trechos na semana, zero (carro parado não gasta).

Isso cobre rotina, tarefas e viagens abstratas, sem depender da ponte. Quando a ponte reportar odômetro (F4/C6), passa a ser a fonte. O log da semana é só de leitura para o fechamento: um trecho que chegue depois do fechamento (motor parado) conta na semana em que **chegou**, nunca reabre uma semana fechada.

## 5. Onde roda (camadas, ticks e ordem)

### 5.1 Ticks e jobs

- **Tick lento (`slow`):** um handler `economy.enqueue` insere um job `economy` por domicílio que tenha semana devida em `activity_jobs`.
  - `dedupe_key = economy:<household_id>`, um job pendente por domicílio (coalescência do ADR 0007 §2);
  - SQL curto, determinístico, com `lock_timeout` local.
- **Worker (ADR 0007 §4.3):** o job fecha, **em ordem**, as semanas devidas daquele domicílio, uma transação por semana, até `LW_ECON_MAX_WEEKS_PER_RUN` (padrão 8). O que sobrar fica para o próximo job do mesmo domicílio.
- **Passos de cada semana, nesta ordem:**
  1. repasse (§3.2);
  2. atraso de salário e salários (§3.3, §3.5);
  3. dote (§3.4);
  4. dívidas e despesas (§4, §6);
  5. eventos (§6.2);
  6. marcador da semana (§5.2).
- **Independe da camada:** A, B e C pagam contas igual. A camada só muda quem **usa** o resultado:
  - a B põe saldo e dívidas no contexto do plano;
  - a C pode tornar visível um gasto que já aconteceu, sem gastar de novo.
- **Domicílio rebaixado** (todos os membros `aggregated`): não tem semana devida; a conta e as dívidas ficam **congeladas** (§6.5).
- **Consumo das coortes** (§8): job `economy_cohorts:<região>`, que também fecha as semanas em ordem.

### 5.2 Determinismo

```sql
-- Uma linha por (domicílio, semana) fechada; a semana N exige a N-1 (ou é a primeira).
CREATE TABLE economy_household_weeks (
  household_id uuid NOT NULL,
  period       text NOT NULL,          -- semana ISO, ex.: '2026-W49'
  seq          integer NOT NULL CHECK (seq >= 1),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  summary      jsonb NOT NULL,         -- renda, despesas, dívidas, eventos (só números)
  closed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, period),
  UNIQUE (household_id, seq)
);
```

- **Ordem garantida no banco:** a transação da semana W só grava o marcador com `seq = k` se existir o `seq = k−1` do mesmo domicílio (ou `k = 1` na semana de entrada na economia). Um job que chegue fora de ordem (outro worker, retry) cai na PK ou na `UNIQUE (household_id, seq)` e não grava nada.
- **Entrada e saída da economia:** a semana de entrada é a primeira semana inteira com membro `individual` vivo. Depois de uma re-promoção, a economia recomeça na semana dela, com `seq` contínuo e as semanas agregadas puladas, registradas no marcador como `frozen`.
- **Entradas que dependem só de W:**
  - os salários de W (períodos que terminam em W);
  - preços, membros vivos no **fim** de W, km com chegada em W;
  - o saldo deixado pela W−1;
  - o motivo do congelamento (revisão do #58): extinto, rebaixado ou vazio sai da **última saída** de cada membro no livro demográfico antes do fim de W (morte/emigração × rebaixamento), não do `status` atual. Um domicílio rebaixado na W03 e morto por inteiro depois fecha a W03 como `demoted` em tempo real e na recuperação.
  - Nada depende da hora em que o job roda.
- **Filiação em hora virtual nas duas pontas (0030 e 0032):** `joined_at`/`left_at` são hora real; a entrada virtual (`joined_virtual_at`, 0032: gerador, nascimento, seed) e a saída virtual (`left_virtual_at`, 0030: óbito e migração interna) dão a filiação de cada semana W pelo histórico:
  - **entrada:** pertence a W quem entrou antes do **fim** de W (quem chega no meio de W, por nascimento, chegada ou troca de domicílio, já é da unidade em W, como a contagem do livro no fim de W). Entrada desconhecida (vínculo antigo fora do livro) = desde sempre;
  - **saída por morte:** o morto pertence às semanas em que viveu, inclusive a da morte (`left_virtual_at` ≥ início de W). Assim o período encerrado antes da morte é pago (B1), o domicílio cujo último membro morre congela como `extinct` (dívidas perdoadas, casa liberada), a recuperação bate com o tempo real e a E2 não acusa esses casos;
  - **saída em vida** (migração interna, troca de domicílio): a pessoa pertence ao domicílio antigo só nas semanas que terminaram até a saída (`left_virtual_at` ≥ fim de W). A semana da saída já é da unidade nova, e a pessoa não entra em duas unidades na mesma semana;
  - **saída sem hora virtual** (vínculo antigo): não pertence a nenhuma semana ainda não fechada.
  - **Início da unidade:** o domicílio com todas as entradas virtuais conhecidas começa no menor início dos membros: a semana da entrada, para quem já estava no mundo antes dela (veio de outra unidade; pelo **último** +1 no livro até a entrada, então quem emigrou ou foi rebaixado e voltou junto com o domicílio novo conta como entrando no mundo de novo), ou a primeira semana inteira, para quem entrou no mundo junto com o domicílio (gerador, promoção). O "domicílio de um" de quem saiu em vida começa na semana da saída. Nesses casos, o que já foi fechado em outra unidade não decide o início, e o resultado não depende da ordem dos fechamentos. Com entradas desconhecidas, vale a regra antiga (`covered`: depois da última semana fechada em outra unidade).
  - **Dote:** quem, pelo histórico, já pertencia a outro domicílio numa semana que terminou antes de W (e até a saída em vida de lá) não recebe dote na unidade nova; o dote é do domicílio da primeira semana. A primeira semana da pessoa lá segue a regra do início: o primeiro marcador do domicílio, ou o menor início dos membros, ou a semana da entrada dela, se for depois. Quem entrou junto com o domicílio e saiu em vida na primeira semana inteira dele nunca pertenceu a semana nenhuma lá, e recebe na unidade nova (revisão do #76).
  - O worker lista o domicílio enquanto algum vínculo ainda alcança a próxima semana dele.
  - **Domicílio vazio em W com vínculo aberto** (esvaziou por saída em vida, e alguém entra nele depois de W): W fecha como `frozen`/`empty`, sem pagar nem cobrar e sem liberar a casa. A unidade volta na semana da entrada (a semana da entrada já é dela) ou do próximo +1 de um membro no livro, o que vier antes.
  - Se ninguém pertence à semana devida e todos os vínculos já saíram (todos fechados por morte antes dela, ou o morto entrou no livro mas não tem evento `death`, por exemplo um agregado morto por ajuste), essa semana fecha como `frozen`, com o motivo pelo histórico desses membros e sem pagar nem cobrar nada (ninguém estava contado nela). Como todos estão mortos, a casa é liberada também no `demoted` e no `empty`, e não só no `extinct`. Depois do marcador, o domicílio sai da lista do worker; antes, ele voltava a cada passada sem nunca fechar (não bloqueante da revisão do #58).
  - O domicílio só de mortos **sem nenhum movimento** no livro (morreram antes da 0017, que só semeou `alive`/`missing`; vínculo fechado pelo backfill da 0024) não tem semana de entrada, então não há semana a fechar. O worker não o lista; nada é gravado, e a casa fica como está (o `freeResidence` já a trata como livre, porque não há vínculo aberto).
- **O que ainda é estado atual (limites conhecidos):**
  - um evento demográfico gravado com hora virtual numa semana que a unidade já fechou (tick atrasado em relação à passada da economia) não muda o que foi fechado, e a recuperação, que o vê antes, pode divergir do tempo real (limite herdado da 0030);
  - vínculos anteriores à 0030/0032 sem hora virtual (saída da migração interna antes da 0030, vínculo gravado fora do livro): seguem a regra antiga, descrita acima;
  - a casa (`place_id`), a proteção do recorte (`demotion_locked_reason`), o "ocupado" que adia o despejo (inerente: é o jogo agora) e as reservas que limitam o disponível.
  - O ECO-15 cobre o histórico demográfico e de ocupações.
- **Custo da passada:** o worker faz uma pré-checagem sem trava (há semana devida?) e só então abre a transação e trava os membros (§5.3); o `closeNextWeek` reconfere tudo sob as travas.
- **Chaves por período:** reprocessar uma semana já fechada não grava nada.
- **Recuperação:** 8 semanas atrasadas fecham em ordem, pelo mesmo cálculo. As transações, dívidas, memórias e marcadores são idênticos aos do fechamento semana a semana em tempo real (teste ECO-15).

### 5.3 Ordem global de travas: cidadão → domicílio

Os caminhos que já existem travam o **cidadão primeiro**:

- a morte (`markCitizenDeadTx`: cidadão → ocupação → cobranças → comando);
- a folha do C5 (`lockNpcForEmployment`: cidadão → ocupação);
- a rotina (`lockIfFree`: cidadão → tarefa);
- o rebaixamento por domicílio (#44: cidadãos do domicílio em ordem de `id`, `FOR UPDATE OF c`).

A economia segue a mesma ordem:

1. cidadãos membros do domicílio, em ordem de `id` (`FOR UPDATE`);
2. a linha do domicílio (`households FOR UPDATE`);
3. as contas, em ordem de `id` (pessoal antes do domicílio quando o id for menor; o ledger trava pela `debit_version`);
4. `place` (só no despejo, `places FOR UPDATE`);
5. relógio, no COMMIT.

O gerador trava a advisory de região e depois `places` (`freeResidence`), sem cidadão existente. O despejo libera a casa (`households.place_id = NULL`) já com o `place` travado. Como o gerador reconfere a casa depois do `FOR UPDATE` (`freeResidence`), ele vê a casa livre só depois do COMMIT do despejo. Não há caminho que trave domicílio antes de cidadão, então não há inversão.

## 6. Saldo insuficiente, dívida e eventos

### 6.1 Dívida e pagamentos (só acréscimo)

Se o disponível do domicílio não cobre uma categoria:

- paga o que der (múltiplo de 100);
- o resto vira uma linha em `household_debts`, uma por categoria e semana.

A dívida **não é dinheiro no ledger**: é uma obrigação com fornecedor abstrato.

```sql
CREATE TABLE household_debts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id     uuid NOT NULL,
  category         text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel')),
  period           text NOT NULL,
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'written_off')),
  caused_by        text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  resolved_by      text CHECK (resolved_by IS NULL OR lw_caused_by_ok(resolved_by)),
  resolved_reason  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, category, period),
  CHECK ((status = 'open') = (resolved_by IS NULL))
);

-- Só acréscimo (trigger recusa UPDATE/DELETE/TRUNCATE, como o livro demográfico).
CREATE TABLE household_debt_payments (
  id                    bigserial PRIMARY KEY,
  debt_id               uuid NOT NULL REFERENCES household_debts (id),
  ledger_transaction_id uuid NOT NULL UNIQUE REFERENCES ledger_transactions (id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents % 100 = 0),
  created_at            timestamptz NOT NULL DEFAULT now()
);
```

- **Quitação:** `sinkToWorld` com chave `econ:debt:<debt_id>:<semana do pagamento>`, a linha em `household_debt_payments` e, se quitou, `status = 'paid'`. Tudo na **mesma transação** do fechamento da semana.
- **Conferência no COMMIT** (constraint trigger diferida em `household_debt_payments` e em `household_debts`):
  - Σ pagamentos ≤ `amount_cents`;
  - `status = 'paid'` ⇔ Σ pagamentos = `amount_cents`;
  - cada pagamento aponta para uma transação com a chave `econ:debt:<debt_id>:` e o mesmo valor.
- **`paid_cents` não existe:** o pago é sempre derivado dos pagamentos.
- **Reprocessar no meio de um pagamento parcial** (falha depois do `sinkToWorld` e antes do COMMIT): volta tudo junto. Reprocessar depois do COMMIT cai na chave da transação e na `UNIQUE (ledger_transaction_id)`, sem pagar duas vezes (teste ECO-19).
- **`written_off`:** só por `admin:` com motivo, por despejo (§6.2) ou por domicílio extinto (§7). Nunca para o domicílio protegido do slice (§6.3).

### 6.2 Eventos (regra fixa, sem IA)

| Condição | Efeito |
|---|---|
| Domicílio com dívida aberta | Memória de cada adulto vivo com fonte `economy:<household_id>:<semana>` e importância 5 (aluguel 6); sinal de relevância `economy.arrears` (ADR 0007 §3.3), que pode subir o NPC para a camada B |
| Aluguel em atraso há `LW_ECON_EVICTION_WEEKS` (padrão 4) semanas | **Despejo** (com as condições de §6.3): `households.place_id = NULL` (a casa volta ao catálogo do gerador), dívida de aluguel `written_off` com causa `tick:`, memória de importância 8. A rotina leva os membros para o lugar de trabalho ou para o abrigo da região (`places.kind = 'shelter'`, §6.6) |
| Comida em atraso há 2 semanas | Memória de importância 7 e sinal de relevância; a necessidade "fome" entra no contexto da camada B |
| Saldo + renda semanal abaixo da despesa por `LW_ECON_HARDSHIP_WEEKS` (padrão 6) semanas seguidas | Indicador `economy.hardship` para a demografia (F3-04, emigração por custo). Este ADR só grava o indicador |

Memórias passam pelo módulo do C1 (fonte, importância, sem IA). Os eventos vão para `system_alerts` só quando são anomalia (teto excedido, emissão recusada, conferência divergente), não no fluxo normal.

### 6.3 Proteções

- **Slice** (`LW_ECON_PROTECT_SLICE`, padrão `true`). Domicílio com algum membro `demotion_locked_reason = 'slice_protagonist'`:
  - a semana **fecha** normalmente (renda, despesas e dívida registrada aparecem nos números);
  - **sem** despejo;
  - **sem** `written_off` automático;
  - **sem** indicador `economy.hardship`;
  - **sem** memórias de dívida, fome ou despejo.
  - É a mesma decisão da guardiã para os fluxos demográficos (#45): o slice em teste não sofre consequência automática.
- **Despejo de quem está ocupado.** O despejo de qualquer domicílio é **adiado** enquanto algum membro vivo tiver:
  - tarefa não terminal (`pending`, `accepted`, `en_route`, `arrived`, `in_progress`);
  - ou estiver materializado (último `npc.entity.state` ≠ `dematerialized`, ou comando `npc.*` pendente).
  - Mesmo predicado dos óbitos do F3-03. A condição é conferida **depois** de travar os cidadãos (§5.3).
  - O despejo adiado continua devido: é reavaliado no fechamento seguinte e não reinicia a contagem de semanas.

### 6.4 Morte, emigração e trava de rebaixamento

A trava `nonzero_balance` do ADR 0006 §8 passa a olhar só a conta pessoal de membros que ainda estão no mundo (`status` `alive` ou `missing`). A conta de um membro morto fica **congelada à parte**, à espera da herança (BACKLOG), e não impede o rebaixamento do domicílio. A implementação ajusta `demotionLocks` (`demotion.ts`) nesse ponto.

Membro **emigrado** também não trava o rebaixamento: ele saiu do mundo (F3-04), e a conta pessoal dele fica congelada do mesmo jeito que a do morto, entrando no "congelado" da E5. O destino desse saldo (levar junto, deixar para o domicílio) fica com a mesma pendência da herança.

### 6.5 Rebaixamento e re-promoção

- O saldo do **domicílio** não trava: o domicílio rebaixado mantém a conta **congelada**. Ela não recebe nem paga, e as dívidas abertas ficam paradas. O dinheiro não some numa coorte.
- Na re-promoção, o domicílio volta a fechar semanas **a partir da semana da re-promoção** (§5.2): não cobra as semanas agregadas e não ganha dote, porque as pessoas já estão em `economy_endowments`.

### 6.6 Abrigo (`shelter`)

A 0023 estende o CHECK de `places.kind` com `'shelter'` (`DROP`/`ADD CONSTRAINT`, como a 0020 fez com `ended_reason`). O seed cria um abrigo ilustrativo por região, com a mesma origem dos centros de bairro do seed da população. Sem abrigo na região, a rotina usa o lugar de trabalho e, sem trabalho, a última posição.

## 7. Demografia

- **Morte (F3-03):** o `endEmploymentOnDeath` passa também a encerrar a ocupação **abstrata** do morto (`valid_to`, `ended_reason = 'death'`, que já é aceito pela 0020).
  - Os períodos que terminaram até a morte são pagos na semana deles; os seguintes não. Isso vale também para o período que terminou **na própria semana da morte**, antes dela (revisão do #58, B1): o fechamento olha as ocupações de **todos** os membros, inclusive quem morreu ou emigrou em W, e paga cada período encerrado em W se a pessoa estava contada no fim dele, pela ocupação vigente nesse instante. Se o domicílio congela em W (último membro morreu, emigrou ou foi rebaixado), esses períodos são pagos na conta dele, que fica congelada.
  - O morto deixa de contar em `food` e `transport` a partir da semana em que morreu, porque o fechamento usa os membros vivos no **fim** da semana.
  - O saldo pessoal dele **não** é repassado (§6.4). O veículo dele só gasta combustível se outro membro dirigir.
- **Nascimento:** o bebê entra em `food` na semana em que nasceu (membros vivos no fim da semana).
- **Domicílio que fica sem membro vivo:**
  - a conta fica congelada, à espera da herança;
  - as dívidas abertas são `written_off` com causa `tick:` e motivo `domicílio extinto`, exceto o domicílio protegido do slice;
  - a casa é liberada, nesse caso sem esperar §6.3, porque não há membro vivo.
- **Migração interna (F3-04):** muda a tabela de aluguel pela região nova a partir da semana seguinte.

## 8. Consumo das coortes (agregado)

O dinheiro das coortes não existe no ledger. O fechamento semanal **por região** grava a demanda:

```sql
CREATE TABLE cohort_consumption (
  region_code  text NOT NULL REFERENCES regions (code),
  period       text NOT NULL,
  category     text NOT NULL CHECK (category IN ('rent', 'food', 'transport', 'fuel', 'other')),
  people       integer NOT NULL CHECK (people >= 0),
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  caused_by    text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  PRIMARY KEY (region_code, period, category)
);
```

- **Cálculo:**
  - `size` das células no fim da semana × consumo per capita da tabela por faixa etária e de renda (`income_band`, com `none` → mínimo);
  - transporte só para `employed`;
  - aluguel por pessoa adulta, dividido pelo tamanho médio de domicílio da região.
- **Uso:** só indicador (painel admin, métricas). Quando houver empresas e governo (F4/F5), vira **receita** deles, por emissão com causa `tick:` numa família de chave **nova**, que entra na lista fechada de §2.1 por outra ADR. Aqui é só a tabela e o cálculo.

## 9. Conservação e conferência

O ledger garante no banco a soma zero por transação, que `sys:world` só se move por `issueFromWorld` e `sinkToWorld` e, com §2.1, a lista fechada de emissões `tick:`.

**Conferência semanal** (job `economy_check:<semana>`, `REPEATABLE READ READ ONLY`, como a reconciliação demográfica), gravada em `economy_checks (period PK, ok, detail jsonb)`, com `system_alerts` se divergir:

- **E1:** toda emissão com causa `tick:` da semana tem chave `econ:wage:` ou `econ:endow:`. O banco já recusa o resto; aqui é confirmação.
- **E2:** Σ `econ:wage:` da semana + Σ atrasos novos em `abstract_wage_arrears` = Σ `salary_cents` dos períodos abstratos que terminaram na semana, por ocupação. A conferência parte das **ocupações** (revisão do #58): gera todos os períodos que terminaram em W, de NPC contado no fim do período e cuja unidade fechou ou congelou W, e compara com o pago e o atraso de cada um. Assim aparece tanto o período devido sem pagamento quanto o pagamento sem período devido.
- **E3:** nenhuma conta `household` ou `citizen` negativa (o banco já recusa).
- **E4:** para cada dívida, Σ `household_debt_payments` = Σ das transações `econ:debt:<id>:*`, e o status é coerente.
- **E5, balanço da semana**, sobre as contas de NPC (`citizen` de npc e `household`):
  - ΔM_ativo = emitido (`econ:wage:` + `econ:endow:` + `seed:` + `admin:`) + entrada líquida do jogador (`ext:qbox`) − absorvido (`sinkToWorld` da economia) − Δcongelado;
  - congelado = saldos das contas de domicílio rebaixado ou extinto e das contas pessoais de mortos e emigrados. O conjunto sai do histórico: conta pessoal de NPC não contado no fim de W cuja última saída no livro demográfico foi morte ou emigração, e conta de domicílio cujo último marcador até W é `frozen`. Δcongelado é o movimento dessas contas na semana (por exemplo, o salário do período encerrado antes da morte, pago na conta que congela);
  - a igualdade tem de ser **exata**: confirma que não há outro caminho de dinheiro;
  - além disso, a **emissão líquida per capita** da semana que ficou **ativa** ((emitido − dote − absorvido − Δcongelado) ÷ individualizados vivos) tem de ficar dentro de `LW_ECON_NET_ISSUE_BAND` (padrão −$200 a +$200 por pessoa e semana). O dote fica de fora por ser único por pessoa, e o Δcongelado porque não circula. Fora da faixa, alerta `economy.balance_out_of_band`, para pegar inflação ou colapso antes de virar regra.
  - O detalhe grava `frozen` (estoque congelado no fim de W), `frozen_delta` e `active_delta`.

**Métricas:**

- `economy_world_issued_total{kind=wage|endow|admin}`, `economy_world_sunk_total{category}`;
- `economy_wage_cap_exceeded_total`, `economy_net_issue_per_capita{region}`;
- `economy_households_in_debt{region}`, `economy_evictions_total`, `economy_evictions_deferred_total`;
- `economy_cohort_demand_cents{region,category}`.

## 10. Configuração

| Variável | Padrão | O que é |
|---|---|---|
| `LW_ECON_PRICES` | `{}` (padrões ilustrativos no código) | aluguel por região e tamanho; comida por faixa; transporte por dia; litro de combustível; consumo `L/100 km`; consumo per capita das coortes |
| `LW_ECON_WAGE_CAP_PER_WORKER_WEEK` | acima do maior salário semanal da tabela de ocupações | teto de emissão de salário abstrato por trabalhador e semana (§3.5) |
| `LW_ECON_NET_ISSUE_BAND` | `[-10000, 20000]` (centavos por pessoa e semana; calibrado no F4-01, §15) | faixa da E5 |
| `LW_ECON_ENDOWMENT_WEEKS` | 4 | semanas de despesa no dote por pessoa |
| `LW_ECON_EVICTION_WEEKS` | 4 | semanas de aluguel atrasado até o despejo |
| `LW_ECON_HARDSHIP_WEEKS` | 6 | semanas de aperto até o indicador para a migração |
| `LW_ECON_ROUTE_FACTOR` | 1,3 | km de rota sobre a distância em linha reta |
| `LW_ECON_MAX_WEEKS_PER_RUN` | 8 | semanas fechadas por domicílio a cada job (recuperação) |
| `LW_ECON_PROTECT_SLICE` | `true` | proteção do domicílio com `slice_protagonist` (§6.3) |

Os valores eram **ilustrativos**, como as taxas demográficas (documento §6.5). A calibração do F4-01 (§15) trocou os padrões de aluguel e da faixa da E5 e acrescentou a renda mínima e o consumo discricionário (`minIncome` e `discretionaryBps` em `LW_ECON_PRICES`).

## 11. Migração 0023 (resumo)

Depende de 0004 (contas, ledger e `lw_ledger_check_restricted`), 0008 (`occupations`, `contract_pay_periods`), 0017 (`regions`, `lw_caused_by_ok`) e 0020 (`ended_reason = 'death'`).

1. `lw_world_tick_issue_key_allowed` e a nova versão de `lw_ledger_check_restricted` (§2.1).
2. `economy_endowments`, `abstract_wage_arrears`, `economy_household_weeks` (com a conferência da sequência), `household_debts`, `household_debt_payments` (só acréscimo), `cohort_consumption`, `economy_checks`.
3. `'shelter'` no CHECK de `places.kind`.

O resultado é o mesmo em qualquer ordem relativa às migrações já existentes (regra 3 do `docs/MIGRATIONS.md`).

## 12. Casos de teste (Given / When / Then)

- **ECO-01** Given um domicílio gerado com dois adultos empregados (empresa abstrata) e semana encerrada. When o fechamento roda. Then dois salários `econ:wage:` (causa `tick:`), despesas por categoria (`sinkToWorld`), marcador `seq = 1` e soma global zero.
- **ECO-02** Given o mesmo fechamento rodado de novo, ou o tick recuperado depois de reinício. Then nenhuma transação, dívida, pagamento, memória ou marcador novo.
- **ECO-03** Given saldo menor que a comida da semana. Then paga o que der (múltiplo de 100), abre dívida `food`, a conta não fica negativa e a memória é gravada. With renda na semana seguinte, a dívida é paga antes das despesas novas, com uma linha em `household_debt_payments`.
- **ECO-04** Given aluguel em atraso há 4 semanas, sem membro ocupado. Then despejo: `place_id` nulo, dívida `written_off` com causa `tick:`, casa livre para o gerador.
- **ECO-05** Given NPC com contrato de jogador, salário recebido pela ponte. When fechamento. Then repasse pessoal → domicílio com o disponível (reservas de `pay_player` pendentes ficam); depois disso o domicílio pode ser rebaixado sem `nonzero_balance`.
- **ECO-06** Given membro morre no meio da semana (F3-03). Then a ocupação abstrata é encerrada com `death`; os períodos que terminaram antes são pagos na semana deles, inclusive o que terminou na própria semana da morte (salário semanal e diário; também quando o domicílio congela nessa semana); o seguinte não; comida e transporte da semana sem ele; a E2 confere todos os períodos terminados na semana.
- **ECO-07** Given Carlos dirigiu 12 km em trechos com o carro dele na semana. Then `fuel` = 12 × 1,3 × consumo × preço, arredondado para dólar, com a base na descrição, **sem nomes**.
- **ECO-08** Given um domicílio promovido por `event:` (F3-06). Then o dote só aparece no fechamento seguinte, com causa `tick:`; um `issueFromWorld` com causa `event:` é recusado pelo ledger.
- **ECO-09** Given domicílio rebaixado com saldo. Then nenhum fechamento enquanto agregado; saldo intacto; na re-promoção, volta a fechar só a partir dessa semana e sem dote novo.
- **ECO-10** Given coortes de Los Santos. When fechamento das coortes. Then `cohort_consumption` por categoria, nenhuma transação no ledger.
- **ECO-11** Given a camada B propõe "pagar o aluguel do vizinho" com valor. Then o `Validator` recusa: valor em movimento NPC↔NPC não vem de IA.
- **ECO-12** Given um ano virtual acelerado com o MVP (100 individualizados). Then E1–E5 ok em todas as semanas, soma global zero, nenhum alerta.
- **ECO-13 (B1)** Given um handler de tick. When `issueFromWorld` com causa `tick:` e chave `routine:x` (ou um `postTransaction` interno que debite `sys:world` com essa chave). Then o COMMIT recusa (`lw_ledger_check_restricted`); com chave `econ:wage:...` passa.
- **ECO-14 (B1)** Given uma ocupação abstrata com salário acima do teto. When fechamento. Then emite só até o teto, o excedente vai para `abstract_wage_arrears`, há alerta `economy.wage_cap_exceeded`, nenhuma emissão extra; E5 confere exata, e a faixa per capita estoura o alerta quando configurada abaixo.
- **ECO-15 (B2)** Given dois bancos iguais com 8 semanas devidas. When um fecha semana a semana, em tempo real, e o outro recupera tudo de uma vez com jobs **embaralhados** (vários workers, semanas fora de ordem, retries). Then transações (chave, valor, contas), dívidas, pagamentos, memórias e marcadores idênticos; nenhum marcador fora de sequência.
- **ECO-16 (B1)** Given um domicílio cujas pessoas já receberam dote, rebaixado e depois recriado como domicílio novo (outro `household_id`) com as mesmas pessoas. Then nenhum dote novo; uma pessoa nova no domicílio recebe só a parte dela.
- **ECO-17 (B3)** Given o domicílio Ramos (`slice_protagonist`) sem renda e com 6 semanas de aluguel atrasado, `LW_ECON_PROTECT_SLICE = true`. Then as semanas fecham com dívida registrada, sem despejo, sem `written_off`, sem `hardship` e sem memória. With `false`, o despejo acontece (se ninguém estiver ocupado).
- **ECO-18 (B3)** Given domicílio comum elegível ao despejo com um membro em tarefa `en_route` (ou materializado). Then o despejo é adiado, a contagem não reinicia, e acontece no primeiro fechamento depois que a tarefa termina.
- **ECO-19** Given pagamento parcial de dívida que falha depois do `sinkToWorld` e antes do COMMIT, e é reprocessado; e outro reprocessado depois do COMMIT. Then nenhum pagamento em dobro; Σ pagamentos = transações `econ:debt:` (E4).
- **ECO-20 (concorrência)** Given o fechamento do domicílio correndo ao mesmo tempo que (a) a liquidação de um `charge_player` da folha do C5 na conta pessoal de um membro e (b) a morte de outro membro. Then sem deadlock (ordem §5.3), repasse com o disponível sob a trava da conta e, conforme quem trava primeiro, o membro morto entra ou não na semana, de forma coerente com E2–E5.
- **ECO-21** Given um membro morto com saldo pessoal ≠ 0 e os vivos com saldo 0. Then o domicílio pode ser rebaixado (`nonzero_balance` ignora mortos); a conta do morto fica congelada.

## 13. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Emissão de salário abstrato maior que as despesas: inflação de saldo | Todo NPC fica rico; dinheiro perde sentido | Lista fechada no banco; teto por trabalhador e semana; E5 com faixa per capita e alerta; quando houver empresas, o salário sai da receita delas |
| Despesas maiores que a renda: todos endividados e despejados | Mundo em colapso | Calibração por config; E5 (faixa negativa); indicador `hardship`; teste de um ano conferindo a fração endividada |
| Protagonistas do slice despejados ou "com fome" no meio do teste | Slice quebra | `LW_ECON_PROTECT_SLICE` (§6.3) |
| Km do combustível por linha reta subestima a rota | Custo baixo | Fator de rota; odômetro da ponte depois |
| Recuperação longa (motor parado semanas) | Fila do worker | Teto de semanas por job; jobs por domicílio, em ordem |
| Conta de domicílio congelada no rebaixamento acumula | Dinheiro parado | Visível no painel e na E5 (Δcongelado); herança e consolidação são pendências |

## 14. Consequências

- O NPC passa a ter um orçamento com causa para cada centavo: o jogador ou a ponte, o salário do mundo com `tick:` numa família de chave conferida pelo banco, ou o admin com motivo.
- Despesa, dívida e despejo viram regras testáveis e determinísticas, e a IA só usa o resultado como contexto.
- A morte e o nascimento mudam a renda e o consumo do domicílio, sem lógica a mais na demografia.
- Empresas e governo (F4/F5) entram trocando o fornecedor abstrato (`sys:world`) pela conta deles, e novas emissões só entram ampliando a lista fechada por ADR.

## 15. Emenda F4-01: calibração (renda mínima e consumo discricionário)

Feita para ligar `LW_ECON_ENABLED` no servidor de teste. Números, simulação e "como ver em jogo" em `docs/economia-calibracao.md`. Sem migração.

- **Renda mínima (decisão do guardião: moderada, gastos básicos de um domicílio de 1 adulto, sem luxo).**
  - No fechamento, depois dos salários (passo 2b do §5.1), a unidade com adulto (18+) contado recebe o complemento até o piso.
  - Piso: aluguel de 1 pessoa na região + comida de 1 adulto + a comida dos demais membros. Configurável por região (`minIncome`, 0 desliga).
  - Renda da semana: repasse + salários + atrasos pagos (o dote não conta).
  - Unidade solo (conta pessoal, sem repasse): a renda de fora da economia abstrata (salário de emprego real, acertos do bridge) entra como `income.external`, o mesmo valor no piso e no consumo discricionário.
    - Contagem cumulativa, como o repasse do domicílio: créditos com chave fora da família `econ:` e hora virtual antes do fim da semana (a partir da primeira semana da unidade), menos o que os marcadores anteriores já contaram.
    - Assim a liquidação atrasada (a folha cria o pedido com a hora virtual do vencimento e a ponte liquida com a chave `money_request:<id>`, depois que a semana fechou) reduz o piso na semana seguinte, uma só vez, e o NPC não recebe piso inteiro mais salário.
  - Lançamento: `issueFromWorld` com chave `econ:wage:floor:<unidade>:<semana>`, causa `tick:econ:<semana>`. A família `econ:wage:` já está na lista fechada do §2.1, então o banco aceita sem mudar `lw_world_tick_issue_key_allowed`.
  - Conferência: a E2 confere cada pagamento `econ:wage:floor:` da semana contra o `min_income` do marcador fechado da unidade e contra o teto (maior piso das regiões + a maior comida por membro além do primeiro). O pagamento por período (`econ:wage:<ocupação>:<n>`) continua conferido como antes. Na E5, a renda mínima entra no emitido.
- **Consumo discricionário (lazer e bens).**
  - Depois das dívidas e das quatro categorias (passo 4c), a unidade gasta `discretionaryBps` (padrão 6000 = 60%) da sobra de renda da semana (renda, com a renda mínima, − despesas devidas), só do disponível.
  - Nunca vira dívida.
  - `sinkToWorld` com chave `econ:expense:<unidade>:other:<semana>`.
  - Sem isso, a emissão de salário acima do básico vira inflação de saldo (§13); com isso, a emissão líquida fica em US$ 75–85 por pessoa e semana sem o governo (US$ 120–160 com ele, faixa observada de 128 a 159; o seed não é determinístico).
- **Aluguel recalibrado e faixa da E5:** tabela de aluguel menor e com degrau por tamanho menor; faixa da E5 em −US$ 100 a +US$ 200.
- **Testes:** CAL-01 a CAL-06 (`economy.test.ts`; o CAL-05 cobre a renda de fora da unidade solo e o CAL-06 a liquidação atrasada com a chave real `money_request:<id>`); o ECO-15 com a calibração ligada (recuperação igual ao tempo real, com unidade solo e renda de fora); calibração de 8 semanas e fumaça do motor (`economy-calibration.test.ts`); o ECO-12 roda com os padrões, sem alargar a faixa.
