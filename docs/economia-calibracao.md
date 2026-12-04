# Economia dos NPCs: calibração (F4-01) e como ver em jogo

Relatório curto da calibração da economia do ADR 0008 (`LW_ECON_ENABLED`), feita para ligá-la no
servidor de teste. Os números são padrões do código (`engine/src/domain/economy/prices.ts` e
`engine/src/config.ts`) e estão também no `engine/.env.example`. Tudo continua em centavos de USD
por semana virtual, múltiplos de 100, com regras inteiras e determinísticas.

**Unidade solo (renda de fora).** A unidade solo (conta pessoal, sem repasse) conta como renda os créditos de fora da família `econ:` (salário real, acertos do bridge), de forma cumulativa: tudo com hora virtual antes do fim da semana, menos o que as semanas anteriores já contaram. O salário liquidado depois que a semana do vencimento fechou (chave `money_request:<id>`) reduz o piso na semana seguinte, uma só vez. Cobertura: CAL-05, CAL-06 e ECO-15.

**Seed do governo com a economia desligada.** A tabela de aluguel nova (`cohorts.ts`) muda o `spending_weekly_cents` que `seedGovernment` grava em `fiscal_params`, mesmo com `LW_ECON_ENABLED=false`; um `npm run seed -- --gov` novo sai com outro gasto semanal. O tesouro só roda com a economia ligada, então não há efeito em execução.

## 1. Números escolhidos

| O quê | Antes (ilustrativo) | Calibrado | Por quê |
|---|---|---|---|
| Aluguel Los Santos [1, 2, 3–4, 5+ membros] | 250 / 320 / 400 / 500 | **200 / 230 / 260 / 300** | 1 pessoa a ~45% do salário baixo (US$ 450); degrau por tamanho menor, para a família de renda baixa com filhos não fechar no vermelho toda semana |
| Aluguel Sandy Shores | 150 / 190 / 240 / 300 | **120 / 140 / 160 / 190** | mesma proporção |
| Aluguel Paleto Bay | 170 / 210 / 270 / 330 | **140 / 160 / 180 / 210** | mesma proporção |
| Comida por pessoa (0–4, 5–14, adulto, 65+) | 30 / 50 / 80 / 70 | igual | já cabia |
| Transporte por dia de trabalho, combustível | US$ 6; US$ 1,80/L, 9 L/100 km | igual | já cabia |
| **Renda mínima** (novo) | não havia | **Los Santos US$ 280, Sandy Shores US$ 200, Paleto Bay US$ 220** por semana, mais a comida dos demais membros | decisão do guardião: moderada, cobre os gastos básicos de um domicílio de 1 adulto (aluguel de 1 pessoa + comida de 1 adulto), sem luxo |
| **Consumo discricionário** (novo) | não havia | **60% da sobra de renda da semana** | sem ele, quem ganha acima do básico acumula sem fim (o risco "inflação de saldo" do ADR 0008 §13) |
| Salários abstratos do gerador (baixa, média, alta) | 450 / 900 / 2.000 | **iguais** | os domicílios já semeados guardam o salário na ocupação; mudar a tabela só valeria para quem nascer depois. O consumo discricionário faz o papel do ajuste |
| Faixa da E5 (`LW_ECON_NET_ISSUE_BAND`) | −200 a +200 (o ECO-12 precisou de +300) | **−100 a +200** por pessoa e semana | simulação: +75 a +85 sem o governo e +120 a +160 com ele (faixa observada, 128 a 159; o seed não é determinístico); abaixo de −100 é colapso, acima de +200 é inflação |
| Dote, despejo, aperto, teto de salário | 4 sem., 4 sem., 6 sem., US$ 2.500 | iguais | — |

### 1.1 Renda mínima

- **Quem recebe:** toda unidade econômica (domicílio, ou "domicílio de um") com pelo menos um adulto
  (18+) contado na semana.
- **Piso:** aluguel de 1 pessoa na região + comida de 1 adulto, mais a comida de cada um dos demais
  membros. Os dependentes recebem só a comida, não o aluguel da casa maior.
  - Esta parte dos dependentes é interpretação minha da decisão do guardião, para que as crianças
    de domicílio sem renda não entrem em "fome" (ADR 0008 §6.2). Confirmar na revisão.
- **Valor pago:** o complemento até o piso: piso − (repasse da conta pessoal + salários + atrasos
  pagos na semana). O dote não conta, porque é estoque.
- **Lançamento:**
  - emissão do mundo com causa `tick:econ:<semana>` e chave `econ:wage:floor:<unidade>:<semana>`;
  - a família `econ:wage:` já está na lista fechada do banco, então **não precisa de migração**;
  - reprocessar não paga de novo.
- **Conferência:** a E2 confere cada pagamento contra o `min_income` gravado no marcador da semana
  e contra o teto (maior piso + a maior comida por membro). Pagamento sem marcador aparece como
  divergência (CAL-04).
- **Desligar:** `LW_ECON_PRICES={"minIncome":{"los_santos":0}}` desliga numa região; um valor positivo
  troca o piso.

### 1.2 Consumo discricionário

- **Valor:** 60% de (renda da semana − despesas devidas), se positivo.
- **De onde sai:** só do saldo disponível, depois das dívidas e das quatro categorias. Nunca vira
  dívida.
- **Lançamento:** `sinkToWorld` com chave `econ:expense:<unidade>:other:<semana>`.
- **Configuração:** `LW_ECON_PRICES={"discretionaryBps":6000}` (0 desliga).

## 2. Simulação de 8 semanas com o seed atual

Comando: `npm run econ:sim -- --weeks 8` (e `-- --gov`). Ele cria uma base descartável, roda o
`npm run seed` padrão, fecha as semanas com a configuração do ambiente e apaga a base. O teste
`engine/test/economy-calibration.test.ts` roda o mesmo e confere as metas.

A simulação fecha só a economia. Rotina, viagens (combustível) e fluxos demográficos não rodam nela.

**Sem o governo** (51 unidades: Carlos e família Ramos, mais os individualizados de Los Santos e
Sandy Shores):

| Semana | Com dívida | Renda mínima | Saldo p10 / p50 / p90 | Gini | E1–E5 | Emissão líquida/pessoa | Alertas |
|---|---|---|---|---|---|---|---|
| 2026-W50 | 0 (0%) | 21 unid., US$ 6.320 | 200 / 660 / 1.796 | 0,36 | ok | US$ 77 | 0 |
| 2026-W52 | 0 (0%) | 21, US$ 6.320 | 200 / 768 / 3.148 | 0,46 | ok | US$ 77 | 0 |
| 2027-W01 | 1 (2%) | 21, US$ 6.320 | 200 / 860 / 4.260 | 0,52 | ok | US$ 77 | 0 |
| 2027-W04 | 2 (4%) | 21, US$ 6.320 | 200 / 896 / 5.880 | 0,58 | ok | US$ 78 | 0 |

**Com o governo** (`--gov`: Paleto Bay e os eleitos; 68 unidades): a dívida vai de 0% a 4% (3
unidades). A renda mínima vai para 16 unidades (US$ 5.190 por semana). O Gini vai de 0,28 a 0,45, a
emissão líquida fica entre US$ 120 e US$ 160 por pessoa (faixa observada: 128–159 em várias execuções, porque o seed não é determinístico), e E1–E5 e E6 dão ok nas 8 semanas, sem alertas.

**Leitura:**

- A maioria dos domicílios não se endivida: no máximo 4% em 8 semanas.
- As dívidas que sobram são de domicílios sem renda com 3 ou mais pessoas, porque o aluguel da casa
  maior fica acima do piso de 1 adulto.
- Há desigualdade: o p90 termina 6,6× o p50, e o Gini sobe com a poupança de quem ganha mais.
- E1–E5 fecham toda semana, sem nenhum alerta.

**Um ano** (52 semanas, sem o governo):

- a dívida fica entre 10% e 14% das unidades;
- a emissão líquida fica estável em US$ 77–81 por pessoa;
- o Gini se estabiliza perto de 0,69;
- E1–E5 dão ok em todas as semanas, sem alertas.

O ECO-12 (um ano com o MVP) agora passa com a faixa padrão da E5, sem alargar, e confere que menos de
25% das unidades terminam endividadas.

## 3. Economia em `activity_jobs`: não bloqueia ligar (follow-up)

Decisão: **ligar com o worker próprio (`EconomyWorker`) e deixar a mudança para `activity_jobs`
como follow-up** no BACKLOG.

**Por que não bloqueia:**

- A correção não depende da fila:
  - a ordem das semanas é garantida no banco (`economy_household_weeks`, `seq` contínuo);
  - as travas seguem a ordem do §5.3;
  - toda chave é idempotente.
  - Duas instâncias rodando a passada ao mesmo tempo só repetem trabalho; não gravam em dobro
    (ECO-15).
- O custo foi medido com o seed padrão e o governo (68 unidades), com a máquina em ~70% de CPU:
  - passada ociosa (nada devido): **0,7–0,8 s** a cada 10 s;
  - passada que fecha uma semana para todas as unidades: **8,9 s**, ou ~130 ms por unidade.
  - Com `LW_TIME_SCALE=1`, isso acontece uma vez por semana real.
- A mudança pede:
  - mudar o esquema da 0022, que tem a lista fechada de tipos no CHECK e a fila por cidadão;
  - o despacho do worker de camadas;
  - acoplar a economia a `LW_ACTIVITY_ENABLED`.
  - Isso é uma migração sem ganho para o teste.

**Quando fazer:** se a passada ociosa passar de ~25% do intervalo, se houver mais de uma instância
do motor, ou acima de ~500 unidades individualizadas.

## 4. Como ver a economia em jogo e no painel admin

### 4.1 Ligar

1. No `engine/.env` do servidor:
   - `LW_ECON_ENABLED=true`;
   - para ver também o governo, `LW_GOV_ENABLED=true`. O tesouro só fecha semanas com a economia
     ligada.
2. Se o governo ainda não foi semeado nesse banco, rode `npm run seed -- --gov` (é idempotente).
3. Para o painel, `LW_ADMIN_TOKEN` preenchido (veja o passo 2 de `docs/slice-carlos-teste-em-jogo.md`).
4. Reinicie o motor.

### 4.2 Quando os números aparecem

A economia fecha **semanas virtuais inteiras**:

- A primeira semana de cada domicílio é a primeira semana inteira depois da entrada dele no mundo.
- Com `LW_TIME_SCALE=1` (padrão), isso leva até 2 semanas reais depois do seed.
- Se o mundo já tem semanas virtuais passadas desde o seed, a primeira passada (até 10 s depois de
  subir) recupera até 8 semanas de uma vez.
- Para ver uma semana fechar durante uma sessão de teste, é preciso acelerar o relógio:
  - `LW_TIME_SCALE=168` faz 1 semana virtual por hora real;
  - isso acelera também a rotina dos NPCs e os prazos do governo (o mandato de 28 dias vira 4 horas).

### 4.3 O que observar

**Painel admin, aba Economia** (http://127.0.0.1:4100/admin, botão **Atualizar**):

- **Semana:** a última semana fechada, com:
  - domicílios e pessoas;
  - salários pagos;
  - renda mínima (quantos domicílios e quanto);
  - consumo discricionário;
  - saldo por domicílio (p10 / p50 / p90);
  - fluxos da semana por tipo (salário, renda mínima, dote, comida, aluguel, transporte,
    combustível, discricionário, dívida nova e paga).
- **Consumo das coortes:** o indicador por região.
- **Dívidas e despejos:** domicílios com dívida aberta, por categoria, e os despejos das últimas 8 semanas.
- **Conferências E1–E5** das últimas 4 semanas, com a emissão líquida por pessoa e se está na faixa.
- **Alertas** `economy.*` abertos. O esperado é "nenhum".
- **Tesouro do estado** (com o governo): última semana, saldo e E6.

**Aba Contas:**

- filtre por dono `household` para ver as contas dos domicílios;
- clique numa conta para ver o extrato: salário, renda mínima, aluguel, comida, consumo
  discricionário.
- As descrições trazem só contagens e valores, sem nomes.

**Aba Cidadãos:** no Carlos aparecem o domicílio e as contas. O domicílio do recorte (Ramos) é
protegido: fecha a semana normalmente, mas sem despejo e sem memórias de dívida.

**Mesma informação em JSON:** `GET /v1/admin/metrics`, seção `economy`, com o token do painel:

```powershell
Invoke-RestMethod http://127.0.0.1:4100/v1/admin/metrics -Headers @{ Authorization = "Bearer <LW_ADMIN_TOKEN>" } | Select-Object -ExpandProperty economy
```

**Em jogo:**

- O dinheiro do salário do Carlos (corridas e contrato pelo celular) passa da conta pessoal dele
  para o domicílio no fechamento da semana.
- Adultos de domicílios endividados (fora do recorte) ganham memórias de fonte `economy:`. Por
  exemplo: "O aluguel está atrasado e há contas em aberto." Elas podem aparecer quando você conversa
  com esse NPC pelo celular.
- Com o governo, você é o governador eleito. O tesouro recebe os impostos das coortes e gasta por
  área toda semana. O painel do governador (`/governo`) ainda não existe (parte 2 do ADR 0011).

### 4.4 Consultas no banco

Abra o banco com `docker exec -it livingworld-postgres-1 psql -U livingworld -d livingworld` e
rode uma consulta por vez.

```sql
-- Semanas fechadas e conferências (ok = true; net_per_capita em centavos por pessoa)
SELECT period, ok, detail->'e5'->>'net_per_capita' AS net, detail->'e5'->>'in_band' AS in_band
  FROM economy_checks ORDER BY period DESC LIMIT 8;

-- Retrato da última semana: renda mínima, discricionário e dívidas novas
SELECT period, count(*) AS unidades,
       count(*) FILTER (WHERE (summary->'income'->>'min_income')::int > 0) AS com_renda_minima,
       sum((summary->'income'->>'min_income')::int) / 100 AS renda_minima_usd,
       sum(coalesce((summary->'paid'->>'other')::int, 0)) / 100 AS discricionario_usd,
       count(*) FILTER (WHERE (summary->>'debts_new')::int > 0) AS com_divida_nova
  FROM economy_household_weeks WHERE status = 'closed'
 GROUP BY period ORDER BY period DESC LIMIT 4;

-- Dívidas abertas por categoria
SELECT category, count(DISTINCT household_id) AS domicilios, sum(amount_cents) / 100 AS usd
  FROM household_debts WHERE status = 'open' GROUP BY category;

-- O domicílio Ramos semana a semana
SELECT period, summary->'income' AS renda, summary->'paid' AS pago, summary->>'debts_new' AS divida_nova
  FROM economy_household_weeks
 WHERE household_id = (SELECT household_id FROM household_members m JOIN citizens c ON c.id = m.citizen_id
                        WHERE c.phone_number = '5550100001' AND m.left_at IS NULL)
 ORDER BY seq;

-- Alertas da economia e do governo (o esperado é nenhum)
SELECT kind, created_at, detail FROM system_alerts
 WHERE kind LIKE 'economy.%' OR kind LIKE 'gov.%' ORDER BY id DESC LIMIT 10;
```

**↩️ Para desligar:** `LW_ECON_ENABLED=false` (e `LW_GOV_ENABLED=false`) no `.env` e reinicie o
motor. O que já foi fechado fica no banco. Ao religar, a economia continua da semana seguinte e
recupera as semanas devidas em ordem.
