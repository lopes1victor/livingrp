# ADR 0012 — Efeitos visíveis da simulação no mundo físico

- Status: **proposto**. Só documentação; a implementação vem em PRs separados, com migração reservada na hora.
- Data: 2026-12-03 (revisado pela revisão do #75: limpeza pelo gasto em infraestrutura, sem repasse aos municípios; contrato v0.6; aprovação pela pesquisa semanal; figurantes, dono OneSync, portas, restauração e entrega fatiada em VIS-02a e VIS-02b)
- Migração da implementação: **nenhum número reservado**. O §9 traz só o esquema proposto.
- Origem: pedido do usuário (03/12/2026), registrado em `docs/BACKLOG.md`, "Decisões de produto registradas": *as decisões do governador e as políticas públicas devem afetar diretamente a cidade; aumento populacional aumenta o trânsito*. O usuário pediu exemplos de efeitos e reações do mundo e que **não vire um monstro**: o MVP tem no máximo 6 efeitos.
- Encaixa em: ADR 0006 (regiões e coortes), ADR 0007 (a camada A e o ponto de extensão `PhysicalAmbient`), ADR 0008 (`cohort_consumption`), ADR 0009 (polícia; contrato v0.3 e v0.4), ADR 0010 (privacidade), **ADR 0011 (PR #73, ainda aberto)**: alíquotas, gasto por área, pesquisa semanal de opinião por município × faixa de renda e contrato v0.5. Municípios não têm tesouro no MVP do 0011, então este ADR não usa repasse a municípios. F3-08 (`engine/src/tasks/density.ts`, ADR 0004 §7.5).

## 1. Contexto

O ADR 0011 dá ao governador quatro alavancas: alíquota de renda, alíquota de consumo, gasto semanal total e a divisão do gasto por 4 áreas (`security`, `health`, `education`, `infrastructure`), mais o decreto de remanejamento. Hoje o efeito delas só aparece em números (tesouro, aprovação no painel). Na rua, a cidade fica igual: o trânsito e os pedestres são os do `qbx_density` (0,8 fixo), e a polícia de ambientação está desligada pelo `qbx_smallresources`.

O que existe e importa aqui:

| Peça | Onde | Observação |
|---|---|---|
| Teto de NPCs físicos por região, prioridade, adiamento e `PhysicalAmbient` | `engine/src/tasks/density.ts` (F3-08) | `LW_PHYS_MAX_PER_REGION` (15). A extensão `PhysicalAmbient` existe e está vazia (`NO_AMBIENT`). |
| `regionOf` ilustrativo | `density.ts` | ao norte de y = 1300 é `sandy_shores`; `paleto_bay` vem com o ADR 0011 |
| Multiplicadores de densidade a cada frame | `resources/[qbx]/qbx_density/client/main.lua` | loop `Wait(0)` com `Set*DensityMultiplierThisFrame`; valores de `config/client.lua` (0,8). Expõe o export público `SetDensity(type, value)` com `parked`, `vehicle`, `randomvehicles`, `peds`, `scenario`. |
| Polícia e lixeiros de ambientação desligados | `qbx_smallresources/qbx_ignore` | uma vez no start: `SetCreateRandomCops*(false)`, `SetGarbageTrucks(false)`; a cada 10 s desliga os cenários `WORLD_VEHICLE_POLICE*` |
| Despacho desligado | `qbx_smallresources/qbx_disableservices` | `EnableDispatchService(..., false)`, wanted level máximo 0 |

Pedestres e carros de ambientação do GTA **não são cidadãos** (documento §5.5): não têm `citizen_id`, não ocupam vaga no teto do F3-08 e não entram na simulação. Este ADR mexe na quantidade deles e acrescenta poucos objetos e figurantes em pontos fixos.

## 2. Decisões em uma frase cada

1. **Uma camada de apresentação no motor** (`AmbientPresenter`) traduz indicadores agregados em parâmetros físicos **por região e por faixa horária**, de forma determinística, com atraso e suavização.
2. **Via de mão única:** a camada só lê o estado da simulação e só grava a própria apresentação (`ambient_*`). Nada que a ponte mostra volta como causa de nada (§7.1).
3. **Um comando novo, `world.ambient`, no contrato v0.6**, com só números agregados e chaves de pontos de um catálogo. Sem nome, id ou posição de cidadão.
4. **A ponte aplica com natives do FiveM a partir do `lw_bridge`**, e conversa com recursos de terceiros só por export público (`qbx_density:SetDensity`). Nenhum arquivo do Qbox, ox ou npwd é editado.
5. **MVP com 6 efeitos:** trânsito e pedestres; polícia e rua; lojas; obras; protesto; limpeza (§4).
6. **Toda política do ADR 0011 tem pelo menos um efeito visível**, com atraso em dias virtuais (§5).
7. **O teto do F3-08 manda.** Figurantes ocupam vaga pela `PhysicalAmbient`, com a menor prioridade, e saem primeiro. Multiplicador de ambientação nunca passa de 1,0.
8. **Desempenho:** no máximo um `world.ambient` a cada `LW_AMBIENT_MIN_INTERVAL_S` (60 s reais). O cliente aplica só quando o valor muda, nunca recalcula nada por frame.
9. **Entrega fatiada:** VIS-02a (densidade, cenários, viaturas paradas e props, sem ped criado pela ponte e sem tocar no F3-08) vem antes de VIS-02b + VIS-03 (figurantes, operários e portas, depois de um spike de portas) (§12).

## 3. A camada de apresentação (motor)

### 3.1 Indicadores de entrada (lidos, nunca escritos)

Calculados por região `r` uma vez por dia virtual, no tick lento, depois do fechamento semanal do ADR 0008/0011 quando ele cair no mesmo dia. Todos são razões sem unidade em torno de 1,0, contra a referência gravada no seed (`ambient_refs`).

| Indicador | Fonte | Fórmula |
|---|---|---|
| `pop` — população | coortes + individualizados vivos da região (ADR 0006) | população / população de referência |
| `emp` — emprego | coortes `employed` e `unemployed` (ADR 0006) | `employed / (employed + unemployed)` |
| `com` — comércio | `cohort_consumption` (ADR 0008 §8), categorias `food` e `other`, per capita; alíquota de consumo vigente (ADR 0011 §6.2) | `consumo_pc / ref × (1 − e_cons × (alíq_consumo − ref) / 10.000) × (1 − e_renda × (alíq_renda − ref) / 10.000)` |
| `apr` — aprovação | `opinion_snapshots` (ADR 0011 §7): **pesquisa semanal** por município × faixa de renda (`low`, `mid`, `high`) | `apr(d)` = a pesquisa **vigente** (a da última semana fechada até o dia `d`), média das 3 faixas da região ponderada pela população de cada faixa de renda na região, em −100..100. Muda só uma vez por semana. |
| `sec`, `hea`, `edu`, `inf` — gasto por área | `fiscal_params` vigente × gasto semanal (ADR 0011 §6.2; lançado como `gov:spend:<area>:<semana>`) | gasto da área rateado pela população / ref per capita |
| `cri` — pressão de crime | as linhas acima | `1 + k_u × (1 − emp) + k_low × parcela_renda_none_low − k_sec × (sec − 1) − k_edu × (edu₂₈ − 1)` |

- **`com` e `cri` são índices de apresentação**, não indicadores macro. O consumo das coortes ainda não reage ao imposto (ADR 0008 §8), e o crime macro e as curvas de efeito defasado ficam para depois (ADR 0011 §11). As elasticidades `e_cons`, `e_renda` e os pesos `k_*` ficam em `ambient_rules_versions` e **não voltam para a simulação**. Quando o F4/F5 criar consumo e crime de verdade, o índice passa a ler o indicador real, numa nova versão das regras.
- **Escolha consciente do MVP:** o jogador vai ver crime na rua (traficantes em cenário) que a simulação **não tem**: não há crime macro, vítima, ocorrência nem caso por trás deles. É só apresentação, como o resto deste ADR, e some quando o crime de verdade existir (a nova versão das regras lê o indicador real).
- **Limpeza sem tesouro municipal:** municípios não têm tesouro no MVP do ADR 0011 (§6.1), então a limpeza (E6) sai do gasto estadual em `infrastructure` (`inf`), a mesma área das obras. Uma 5ª área (serviços urbanos) seria mudança do ADR 0011, não deste.
- `edu₂₈` é o `edu` de 28 dias antes: o efeito da educação na rua é lento de propósito.
- Sem `LW_GOV_ENABLED` (ADR 0011 desligado), os indicadores fiscais e a aprovação ficam na referência (1,0 e a `base`). Só `pop`, `emp` e `com` sem imposto mexem na cidade.

### 3.2 Atraso e suavização

Para cada efeito `e` e região `r`, por dia virtual `d`:

```
alvo_e(d)  = f_e(indicadores do dia d − L_e)                 -- atraso L_e em dias virtuais
valor_e(d) = valor_e(d−1) + clamp(alvo_e(d) − valor_e(d−1), −S_e⁻, +S_e⁺)   -- passo máximo por dia
nível_e(d) = degrau de valor_e(d) com histerese H_e           -- só para efeitos discretos
```

- `L_e`, `S_e` e `H_e` estão na tabela do §4. Subir e descer podem ter passos diferentes (o lixo acumula devagar e some rápido quando a limpeza volta).
- **Histerese:** um nível só muda quando `valor` cruza o limiar com folga `H_e`. Isso evita loja abrindo e fechando todo dia.
- **Determinismo:** a conta usa só linhas persistidas (`ambient_inputs` do dia e o `valor` do dia anterior). Rodar de novo o mesmo dia dá o mesmo resultado, e um replay reconstrói `ambient_inputs` e `ambient_state`.
- **Pedido × enviado:** `ambient_state` guarda o **pedido** (níveis, pontos e o tamanho desejado de protesto e de operários, `size_desired`), que é determinístico e reconstruível. O snapshot enviado (`ambient_snapshots`) traz o **enviado** (`size_sent`), que é o pedido cortado pelas vagas livres do F3-08 e pelo `figurants` informado pela ponte. O enviado é estado operacional: depende de tarefas vivas e não é reconstruível por replay. Os testes de determinismo comparam o pedido.
- **Escolha dos pontos:** quando um efeito liga `n` pontos de um catálogo (lojas, obras, lixo), a ordem é fixa por `hash(semente do mundo, chave do ponto)`. Os mesmos pontos ligam primeiro e desligam por último. Obra ativa fica no mínimo `LW_AMBIENT_WORKS_MIN_DAYS` (7) dias.

### 3.3 Faixa horária

O dia virtual tem 3 faixas fixas: `night` (20–6 h), `peak` (6–10 h e 17–20 h) e `day` (10–17 h). Cada efeito tem um perfil por faixa (tabela fixa versionada). A faixa usa a hora **virtual** do motor (`world_clock`), não o relógio do GTA. Sincronizar o relógio do jogo com o virtual fica para depois (§11).

### 3.4 Do valor ao comando

- O `AmbientPresenter` roda no tick lento (passo diário) e no tick médio (troca de faixa). Ele monta o snapshot de todas as regiões e compara com o último enviado.
- Emite `world.ambient` quando a faixa muda, quando algum valor contínuo muda mais que `LW_AMBIENT_EPSILON` (0,05), quando um nível ou um conjunto de pontos muda, ou no `player.loaded` (ressincronização). Nunca mais de um por `LW_AMBIENT_MIN_INTERVAL_S` (60 s reais): uma mudança dentro da janela espera o fim dela.
- **No máximo um `world.ambient` pendente.** Um novo snapshot finaliza o anterior **ainda não entregue** como `failed` `superseded`. Um já entregue segue até o resultado, e a ponte descarta o mais velho pelo `snapshot_seq` (§6).
- O snapshot vai sempre inteiro (estado, não diferença). Perder um comando nunca deixa a cidade num estado misto.

## 4. MVP: os 6 efeitos

| # | Efeito | Entra de | O que aparece | Atraso `L` | Passo `S` por dia | Natives e meios |
|---|---|---|---|---|---|---|
| E1 | Trânsito e pedestres | `pop`, `emp`, `com` | mais ou menos carros e pedestres; o pico da manhã e da tarde cresce com o emprego | 7 d | ±0,05 | `qbx_density:SetDensity` (`vehicle`, `randomvehicles`, `peds`, `scenario`); sem `qbx_density`, um loop próprio com `SetVehicleDensityMultiplierThisFrame`, `SetRandomVehicleDensityMultiplierThisFrame`, `SetPedDensityMultiplierThisFrame`, `SetScenarioPedDensityMultiplierThisFrame` |
| E2 | Polícia e rua | `sec` (polícia); `cri`, `hea` (rua) | viaturas paradas em pontos de patrulha; traficantes e moradores de rua em cenário | 7 d (polícia), 14 d (rua) | ±1 nível a cada 3 d | viaturas vazias por `CreateVehicleServerSetter` (servidor); cenários por `SetScenarioTypeEnabled` (`WORLD_HUMAN_DRUG_DEALER`, `WORLD_HUMAN_DRUG_DEALER_HARD`, `WORLD_HUMAN_BUM_*`) |
| E3 | Lojas abertas ou fechadas | `com` | parte das lojas do catálogo com a porta trancada e aviso "Fechado" | 14 d | ±0,05 na fração | `AddDoorToSystem` + `DoorSystemSetDoorState` (estado 1 = trancada) no cliente |
| E4 | Obras | `inf` | cones, barreiras e até 2 operários num ponto de obra | 7 d | +1 obra por semana, mínimo 7 d cada | `CreateObjectNoOffset` (servidor); operários: `CreatePed` + `TaskStartScenarioInPlace` (`WORLD_HUMAN_CONST_DRILL`, `WORLD_HUMAN_HAMMERING`) |
| E5 | Protesto | `apr` (pesquisa semanal) | 3 a 8 figurantes com cartazes num ponto fixo (perto da prefeitura ou do capitólio), nas faixas `day` e `peak` | 3 d depois da pesquisa que cruza o limiar | entra e sai pela histerese, uma vez por pesquisa | `CreatePed` + `CreateObjectNoOffset` + `AttachEntityToEntity` (cartaz na mão) + cenário de espera |
| E6 | Limpeza | `inf` | sacos de lixo e entulho em pontos do catálogo | 7 d | sobe 1 nível a cada 7 d, desce 1 a cada 3 d | `CreateObjectNoOffset` (servidor) |

Regras de cada efeito:

- **E1:** `trânsito = clamp(perfil_veic[faixa] × √pop × (0,5 + 0,5 × emp/emp_ref), 0,1, 1,0)`. `pedestres = clamp(perfil_ped[faixa] × √pop × (0,6 + 0,4 × com), 0,1, 1,0)`. Nos picos, o perfil pesa o emprego: desemprego alto esvazia o rush. A ponte multiplica pelo valor base do `qbx_density` (0,8 hoje) e limita a 1,0, que é o máximo documentado do native. Parados (`parked`) ficam no valor do `qbx_density`.
- **E2, polícia:** `nível_polícia` ∈ 0..3 pelos limiares de `sec` (< 0,7; 0,7–1,0; 1,0–1,3; > 1,3) → 0, 1, 2 ou 4 viaturas vazias e trancadas nos pontos `police` da região. Viatura parada é um veículo sem ped: não ocupa vaga do F3-08, mas entra no teto de objetos da ponte (§7.3). Os policiais a pé (`SetCreateRandomCops*`) **não** são ligados no MVP, porque o `qbx_ignore` os desliga de propósito.
- **E2, rua:** `nível_rua` ∈ 0..3 por `cri` → liga `WORLD_HUMAN_DRUG_DEALER` (≥ 2) e `WORLD_HUMAN_DRUG_DEALER_HARD` (3). `nível_abandono` ∈ 0..2 por `hea` baixo → liga `WORLD_HUMAN_BUM_SLUMPED`, `WORLD_HUMAN_BUM_STANDING` (≥ 1) e `WORLD_HUMAN_BUM_FREEWAY` (2). São peds de cenário do jogo, não figurantes: o GTA cria e apaga sozinho, e o multiplicador `scenario` do E1 limita a quantidade. Nenhum desses tipos está na lista do `qbx_ignore`.
- **E3:** `fechadas = clamp((1 − com) / 0,4, 0, 0,6)` × lojas do catálogo da região, no máximo 60%. A ponte só tranca portas registradas no catálogo (modelo e coordenada conferidos no jogo). Loja sem porta no catálogo não entra no MVP.
- **E4:** `obras = clamp(round((inf − 0,9) × 10), 0, obras_do_catálogo)`. Abaixo de 0,9 nenhuma obra nova começa; as que estão no prazo mínimo terminam no prazo.
- **E5:** a aprovação muda só uma vez por semana virtual (a pesquisa do ADR 0011 §7), então o gatilho segue essa cadência. Basta **uma pesquisa** com `apr` abaixo de `LW_AMBIENT_PROTEST_APPROVAL` (−20) para o protesto ligar, `LW_AMBIENT_PROTEST_DELAY_DAYS` (3) dias virtuais depois da publicação dela (o tempo de a insatisfação virar rua). Ele continua enquanto a pesquisa vigente ficar em −10 ou menos (histerese de 10 pontos) e desliga no dia da primeira pesquisa acima de −10. Tamanho pedido (`size_desired`) = `clamp(3 + ⌊(−20 − apr) / 10⌋, 3, 8)`; o enviado (`size_sent`) é cortado pelas vagas (§7.2). Com menos de 3 vagas, o protesto não aparece (e nada muda na simulação).
- **E6:** a limpeza urbana é paga pela área `infrastructure` (não há tesouro municipal no MVP). `nível_lixo` ∈ 0..3 por `inf` (≥ 1,0 → 0; 0,85–1,0 → 1; 0,7–0,85 → 2; < 0,7 → 3) → 0, 2, 4 ou 6 props por ponto `litter`. Lixeiro de ambientação (`SetGarbageTrucks`) fica fora do MVP, porque o `qbx_ignore` o desliga.

**Modelos de prop e ped** (cones, barreiras, sacos de lixo, cartazes, operários) ficam numa lista permitida da ponte (`lw_ambient_models`), como a dos NPCs do ADR 0002. Cada nome é conferido no jogo no PR da ponte. O motor nunca manda modelo.

## 5. Política → indicador → efeito visível → atraso

| Política (ADR 0011) | Indicador | Efeito visível | Atraso total (dias virtuais) |
|---|---|---|---|
| Sobe a alíquota de **consumo** | `com` cai; `apr` cai mais na faixa `low` | E3 lojas fecham → E1 menos pedestres no comércio; E5 protesto se a pesquisa ficar abaixo de −20 | 14 (lojas) + 7 (pedestres); protesto 3 dias depois da pesquisa |
| Sobe a alíquota de **renda** | `com` cai (menos que no consumo); `apr` cai mais em `mid`/`high` | E3 algumas lojas fecham; E5 protesto se a pesquisa ficar abaixo de −20. A receita maior só melhora o tesouro: o gasto é fixo por lei e não acompanha a receita | 14 (lojas); protesto 3 dias depois da pesquisa |
| Corta o **gasto total** | todos os `sec`, `hea`, `edu`, `inf` caem | E2 menos viaturas; E4 obras param; E6 lixo acumula; E2 mais traficantes e moradores de rua | 7 (polícia, obras, lixo), 14 (rua) |
| Mais **segurança** (lei ou decreto) | `sec` sobe; `cri` cai | E2 mais viaturas, depois menos traficantes | 7 (viaturas), 14 (rua) |
| Mais **saúde** | `hea` sobe | E2 menos moradores de rua | 14 |
| Mais **educação** | `edu₂₈` sobe; `cri` cai | E2 rua mais calma | 28 + 14 |
| Mais **infraestrutura** | `inf` sobe | E4 obras começam (cones, operários); E6 o lixo some | 7 |
| **Decreto** de remanejamento | as áreas mudam até 5 pontos | o efeito da área que ganhou ou perdeu | o da área |
| (simulação) **população cresce** (ADR 0006) | `pop` sobe | E1 mais trânsito e mais pedestres | 7 |
| (simulação) **desemprego sobe** | `emp` cai; `cri` sobe | E1 rush menor; E2 mais traficantes | 7, 14 |

**Cadeias de exemplo** (com os padrões; a calibração vem no PR de implementação):

1. **Imposto de consumo de 8% para 14%.** A lei entra em vigor na semana fiscal seguinte. `com` cai para cerca de 0,85 (com `e_cons` = 2,5). Em 14 dias virtuais, 37% das lojas do catálogo estão trancadas e, 7 dias depois, há menos pedestres no comércio. A aprovação da faixa `low` cai pelo ADR 0011 §7. Se a pesquisa semanal da região sair abaixo de −20, 3 dias depois aparece o protesto na frente da prefeitura de Los Santos. Revogar o imposto desfaz a cadeia com o mesmo atraso: as lojas reabrem aos poucos, na ordem inversa.
2. **Corte de 20% no gasto com segurança.** Em 7 dias, as viaturas paradas caem de 2 para 1 por ponto. Em 14, aparecem traficantes em cenário. A pesquisa seguinte cai um pouco pelo termo de gasto do ADR 0011 §7, conforme a preferência de cada faixa por segurança; só se ela sair abaixo de −20 há protesto.
3. **Pacote de infraestrutura.** O decreto tira 5 pontos de educação e põe em infraestrutura. Em 7 dias começam as obras (cones e operários). Em 28 + 14 dias, a rua fica um pouco mais agitada pela educação menor. É a troca que o jogador vê.
4. **Corte de infraestrutura para fechar as contas.** O decreto tira 5 pontos de infraestrutura e põe em segurança. Em 7 dias as obras novas param e o lixo começa a acumular (um nível a cada 7 dias); ao mesmo tempo aparecem mais viaturas. Recompor a infraestrutura limpa a cidade em poucos dias (um nível a cada 3 dias). Subir imposto **não** limpa a cidade: o gasto é fixo por lei.
5. **A cidade cresce sozinha.** Com migração líquida positiva (ADR 0006), `pop` sobe 10% e o trânsito sobe cerca de 5% em 7 dias, sem decisão do governador.

## 6. Contrato v0.6: `world.ambient`

Proposta. Entra em `docs/CONTRACT.md` no PR da ponte. O `main` está na v0.2; o ADR 0009 reserva a v0.3 (polícia, `player.jail`) e a v0.4 (`npc.transport_prisoner`, `npc.dismount`), e o ADR 0011 reserva a v0.5 (`gov.action`, `gov.panel`). O ambiente entra na **v0.6**, que pressupõe a v0.5. Se o PR da ponte do ambiente (VIS-02a) chegar antes da v0.5, o guardião decide no PR se troca a ordem, com nota neste ADR e no 0011.

| type | payload | data no resultado |
|---|---|---|
| `world.ambient` (v0.6) | `{ snapshot_seq, band, rules_version, regions: [ { region, traffic, pedestrians, police_level, street_level, neglect_level, litter_level, shops_closed: [key], works: [key], protest: { site, size } \| null } ] }` | `{ applied: bool, figurants: { <region>: n }, unknown_keys: [key] }` |

- `snapshot_seq`: inteiro crescente do motor. A ponte guarda o último aplicado e responde `ok` `{applied:false}` com `detail: "stale_snapshot"` para um menor ou igual.
- `traffic` e `pedestrians` são números de 0 a 1 com 2 casas. Os níveis são inteiros nas faixas do §4. `size` vai de 3 a 8. Fora da faixa → `rejected` `invalid_payload`.
- **Chaves, não coordenadas:** `shops_closed`, `works`, `protest.site` e os pontos `police` e `litter` são chaves do catálogo de pontos (`lw_ambient_sites`, arquivo de dados da ponte com chave, região, tipo, coordenadas e, nas lojas, o modelo e a posição da porta). O motor guarda só a lista de chaves, região e tipo (`ambient_sites`), sincronizada por um teste com fixture comum. Chave desconhecida vai para `unknown_keys` e é ignorada com log; o resto é aplicado.
- **Nada de pessoa:** nenhum `citizen_id`, `citizenid`, nome, telefone ou posição de cidadão ou do jogador. O payload tem **uma entrada por linha de `regions`** (hoje `los_santos` e `sandy_shores`; `paleto_bay` quando o ADR 0011 a criar). A ponte decide em que região está cada jogador por `lw_ambient_region_bounds`, espelho geométrico do `regionOf` vigente do motor, conferido pela mesma fixture de pontos nos dois lados.
- **Ponte antiga:** com `LW_BRIDGE_CONTRACT_VERSION` < 0.6, o motor calcula e grava os snapshots (painel admin e testes), **não emite** `world.ambient` e grava uma vez o alerta `ambient.bridge_unsupported`. Se mesmo assim uma ponte antiga receber o comando, ela responde `rejected unknown_command_type`, como hoje; o motor não reenvia e grava o mesmo alerta.
- `deadline` curto (`LW_AMBIENT_DEADLINE_S`, 120 s). Snapshot vencido não importa: o próximo o substitui.
- Startup da ponte: ela apaga os objetos e figurantes que criou (registro em KVP, como no ADR 0002) e espera o próximo snapshot, que o motor manda no `player.loaded`.

### 6.1 Como a ponte aplica

- **Servidor (`lw_bridge/server/ambient.lua`):** valida, guarda o snapshot e cria ou apaga as entidades de servidor (viaturas paradas, props, figurantes) com `CreateVehicleServerSetter`, `CreateObjectNoOffset`, `CreatePed` e `DeleteEntity`. Figurante e prop só **aparecem e somem fora da visão** do jogador, com a mesma regra de distância do `npc.materialize` (`lw_npc_min_spawn_m`). Um ponto à vista espera.
- **Cliente (`lw_bridge/client/ambient.lua`):** recebe da ponte só os valores da região onde o jogador está e aplica **quando mudam**:
  - densidade: `exports.qbx_density:SetDensity(tipo, base × valor)` se o `qbx_density` estiver rodando (`GetResourceState`); senão, um loop próprio com os natives `*ThisFrame`. Nunca os dois ao mesmo tempo, para não brigar pelo mesmo frame;
  - cenários: `SetScenarioTypeEnabled` só nos tipos da lista do §4;
  - portas: `AddDoorToSystem` (uma vez por porta do catálogo, com hash próprio `lw_shop_<key>`) e `DoorSystemSetDoorState` (regras do §6.3).
- A ponte **não decide** nada: não calcula nível, não escolhe loja, não liga protesto sozinha. Ela só traduz valores em natives e mede quantos figurantes existem.

### 6.2 Dono das entidades (OneSync)

- O servidor cria as entidades e grava nelas o state bag `lw_ambient` (`Entity(ent).state:set('lw_ambient', {kind, site, scenario?, prop?}, true)`). Só o servidor escreve esse state bag; um valor vindo de cliente é ignorado.
- Natives de cliente (`TaskStartScenarioInPlace`, `AttachEntityToEntity`) só valem no cliente **dono** da entidade, e a tarefa se perde quando o dono muda. Por isso o cliente reaplica o estado do state bag nas entidades de que é dono (`NetworkGetEntityOwner(ent) == PlayerId()`): no `AddStateBagChangeHandler('lw_ambient', ...)`, quando a entidade entra no escopo dele e numa conferência a cada 2 s, que reaplica o cenário se `IsPedUsingScenario` for falso e o cartaz se ele não estiver preso.
- Viaturas paradas: trancadas no servidor com `SetVehicleDoorsLocked(veh, 2)` e sem motorista.
- Persistência: `SetEntityOrphanMode` para a entidade não sumir quando o dono sai do escopo, e registro em KVP (chave do ponto → net id) como no ADR 0002. No startup, a ponte apaga tudo o que o KVP lista e espera o próximo snapshot.

### 6.3 Portas de loja

- O repositório roda o `ox_doorlock`. Uma porta registrada nele e também por `AddDoorToSystem` brigaria pelo estado. Por isso o catálogo **exclui** toda porta que o `ox_doorlock` controla. Se uma loja importante estiver nele, a ponte usa só o export público do `ox_doorlock` e nunca o edita. O spike do VIS-02b decide qual dos dois vale para cada loja.
- **Nunca tranca com o jogador dentro:** a ponte só tranca quando nenhum jogador está a menos de `lw_ambient_door_safe_m` (15 m) da porta e nenhum está no interior da loja (`GetInteriorFromEntity`). Se houver alguém, ela espera e tenta de novo na próxima conferência.
- Destrancar é sempre permitido e imediato.

### 6.4 Restauração

No `onResourceStop` do `lw_bridge`, com `lw_ambient_enabled` = `false` ou com `LW_AMBIENT_ENABLED` = `false` no motor (o motor manda um último snapshot neutro, com todos os valores no padrão), a ponte volta ao padrão:

- `SetDensity` de volta aos valores base (`lw_ambient_density_base`, espelho do `config/client.lua` do `qbx_density`, 0,8); sem `qbx_density`, o loop próprio para;
- `SetScenarioTypeEnabled(tipo, true)` para todos os tipos da lista do §4 (o padrão do jogo; nenhum deles está no `qbx_ignore`);
- todas as portas do catálogo destrancadas e removidas do sistema de portas;
- viaturas, props e figurantes apagados (fora da visão quando der; no stop do recurso, na hora).

Com `lw_ambient_enabled` = `false`, a ponte também responde `rejected` `ambient_disabled` aos snapshots seguintes.

## 7. Limites

### 7.1 Mão única

- O `AmbientPresenter` lê `regions`, coortes, `cohort_consumption`, `fiscal_params`, `opinion_snapshots` e o ledger. Ele grava **só** `ambient_inputs`, `ambient_state`, `ambient_snapshots` e `bridge_commands` do tipo `world.ambient`.
- O resultado de `world.ambient` não gera `world_events` de domínio e não muda cidadão, ledger, opinião nem tarefa. Um teste de arquitetura garante que nenhum módulo da simulação importa `ambient/`.
- Uma loja fechada **não** fecha empresa, não demite ninguém e não muda o consumo. O protesto **não** muda a aprovação. Os figurantes não têm memória nem viram cidadãos. Quando houver empresas (F4) e manifestação simulada, o sentido continua o mesmo: a simulação decide e a apresentação mostra.

### 7.2 O teto do F3-08 manda

- **Figurantes** (manifestantes e operários) ocupam vaga como os NPCs físicos. Eles entram pela extensão `PhysicalAmbient` com a **menor prioridade** (`distanceM` = infinito, sem tarefa, sem protagonista).
- **Ids sem cast para uuid:** o `AmbientOccupant` passa a ter `occupant_id: string` (texto livre, `fig:<region>:<site>:<n>` para figurante) e `citizen_id?: string` (uuid, só para NPC cidadão). Hoje o `withActiveMovement` do `density.ts` consulta `assignee_citizen_id = ANY($1::uuid[])` com os ids da extensão; ele passa a receber **só** os `citizen_id` presentes, e figurantes ficam fora dessa consulta (nunca têm tarefa). A ordem total do `comparePriority` usa `occupant_id` no desempate.
- **Release de figurante:** não é `npc.dematerialize`. O `release` de um `fig:` reduz o `size_sent` da região e marca um snapshot prioritário, fora da janela de 60 s. A ponte apaga o figurante excedente fora da visão. O `release` é idempotente: chamado de novo, não reduz duas vezes.
- O motor só envia figurantes até `min(LW_AMBIENT_MAX_FIGURANTS (6), vagas livres da região − LW_AMBIENT_RESERVED_SLOTS (5))`. As 5 vagas reservadas ficam para tarefas com jogador e para a polícia do ADR 0009.
- Quando uma tarefa precisa de vaga, o `release` da `PhysicalAmbient` reduz o tamanho no próximo snapshot (fora da janela de 60 s, por ser prioridade) e a ponte apaga o figurante **fora da visão**. Até sair, ele continua contado. O motor conta pelo maior entre o último `figurants` informado pela ponte e o último `size_sent`.
- Peds de ambientação do GTA (E1) e de cenário (E2) não são figurantes e não contam no teto, como hoje. Mas o **multiplicador nunca passa de 1,0** (máximo do native e do `qbx_density`), então o mundo nunca fica mais cheio que o padrão do jogo.
- O `lw_npc_max_physical` da ponte continua sendo o teto global e inclui os figurantes.

### 7.3 Desempenho do cliente

- No máximo um `world.ambient` a cada 60 s reais. Na prática, um por troca de faixa (4 trocas por dia virtual com as 3 faixas) mais o passo diário.
- O cliente não tem loop por frame quando o `qbx_density` está rodando. Sem ele, só o loop de densidade, igual ao do `qbx_density`.
- Teto de entidades de ambientação por região na ponte: `lw_ambient_max_objects` (40 props e viaturas) e `lw_ambient_max_figurants` (6). O que passar é cortado na ordem do catálogo, com log.
- Entidades criadas pela ponte usam `SetEntityDistanceCullingRadius` moderado e são apagadas quando o jogador sai da região (fora da visão).

### 7.4 Privacidade

- O payload só tem agregados por região e chaves de pontos (§6). O teste de contrato recusa campo fora do esquema (zod `strict`).
- `/metrics` só com contagens globais: `ambient_snapshots_total`, `ambient_figurants{region}`, `ambient_commands_total{result}`.

## 8. Configuração

| Env (motor) | Padrão | Uso |
|---|---|---|
| `LW_AMBIENT_ENABLED` | `false` | liga a camada; desligada, nada é calculado nem enviado |
| `LW_AMBIENT_MIN_INTERVAL_S` | `60` | intervalo mínimo entre `world.ambient` (s reais) |
| `LW_AMBIENT_EPSILON` | `0.05` | mudança mínima de valor contínuo que justifica um snapshot |
| `LW_AMBIENT_DEADLINE_S` | `120` | prazo do comando |
| `LW_AMBIENT_PROTEST_APPROVAL` / `_PROTEST_DELAY_DAYS` | `-20` / `3` | limiar da pesquisa e dias até o protesto aparecer |
| `LW_AMBIENT_MAX_FIGURANTS` / `_RESERVED_SLOTS` | `6` / `5` | figurantes por região e vagas guardadas para tarefas |
| `LW_AMBIENT_WORKS_MIN_DAYS` | `7` | duração mínima de uma obra |

| Convar (ponte) | Padrão | Uso |
|---|---|---|
| `lw_ambient_enabled` | `true` | desligada, restaura o padrão (§6.4) e responde `rejected` `ambient_disabled` |
| `lw_ambient_density_base` | `0.8` | base do `qbx_density`, usada no cálculo e na restauração |
| `lw_ambient_door_safe_m` | `15` | distância mínima de qualquer jogador para trancar uma porta |
| `lw_ambient_max_objects` / `lw_ambient_max_figurants` | `40` / `6` | tetos por região |
| `lw_ambient_models` | lista do PR | modelos permitidos de prop e figurante |
| `lw_ambient_region_bounds` | espelho do `regionOf` | região do jogador |

Pesos, perfis por faixa, limiares, elasticidades e atrasos ficam em `ambient_rules_versions` (como o `gov_rules_versions` do ADR 0011), e cada snapshot grava a versão.

## 9. Esquema proposto (sem número de migração)

```sql
ambient_rules_versions (version smallint PK, config_hash text UNIQUE, config jsonb)
ambient_refs     (region_code text PK REFERENCES regions, population int, consumption_pc_cents bigint,
                  spend_pc_cents jsonb, emp_ref numeric, caused_by text)                           -- seed
ambient_sites    (key text PK, region_code text REFERENCES regions,
                  kind text CHECK (kind IN ('shop','works','protest','police','litter')))           -- sem coordenadas
ambient_inputs   (region_code text, day date, inputs jsonb, rules_version smallint,
                  PRIMARY KEY (region_code, day))                                                   -- indicadores do §3.1
ambient_state    (region_code text, day date, effect text, value numeric, level smallint NULL,
                  sites text[] NULL, size_desired smallint NULL,
                  PRIMARY KEY (region_code, day, effect))                                           -- §3.2, o pedido
ambient_snapshots (seq bigint PK, virtual_time timestamptz, band text, payload jsonb,
                   command_id uuid NULL, rules_version smallint)                                    -- o enviado (operacional)
```

- Tudo só acréscimo. `ambient_inputs` e `ambient_state` são reconstruíveis a partir das tabelas da simulação; `ambient_snapshots` não (§3.2, pedido × enviado). Nenhuma tabela da simulação ganha coluna.
- `bridge_commands` aceita o tipo `world.ambient`.

## 10. Testes de aceitação

Motor (vitest, determinísticos, sem ponte):

| Id | Dado | Quando | Então |
|---|---|---|---|
| AMB-01 | os mesmos indicadores em dois bancos novos | o presenter roda 30 dias virtuais | `ambient_state` e o payload **pedido** (gerado do `ambient_state`, antes do corte por vagas) idênticos, byte a byte |
| AMB-02 | `pop` sobe de 1,0 para 1,2 no dia 0 | dias 0 a 14 | o trânsito não muda antes do dia 7 e depois sobe no máximo 0,05 por dia até o alvo |
| AMB-03 | lei que sobe o imposto de consumo de 800 para 1.400 bps | 21 dias | as primeiras lojas fecham no dia 14, sempre as mesmas para a mesma semente; revogar reabre na ordem inversa |
| AMB-04 | `com` oscilando ±0,02 em torno de um limiar todo dia | 30 dias | nenhuma loja muda de estado (histerese) |
| AMB-05 | pesquisas semanais da região: S1 = −15, S2 = −25, S3 = −15, S4 = −5 | 4 semanas virtuais | S1: nenhum protesto; S2: protesto com `size_desired` 3 a partir do 3º dia depois da S2; S3: continua (histerese, −15 ≤ −10); S4: desliga no dia da S4. O protesto nunca muda dentro de uma semana |
| AMB-06 | região com 12 de 15 vagas ocupadas por tarefas | protesto de tamanho 8 pedido | 0 figurantes (12 + 5 reservadas > 15) e o protesto não aparece; uma tarefa com jogador pede vaga e figurante presente sai no próximo snapshot |
| AMB-07 | snapshot de 10 cidadãos com nome, telefone e posição no banco | serialização do payload | o JSON não tem `citizen_id`, `citizenid`, nome, telefone nem coordenada; o esquema `strict` recusa campo extra |
| AMB-08 | `LW_BRIDGE_CONTRACT_VERSION` = 0.5 | o presenter roda | snapshots gravados, nenhum `world.ambient` em `bridge_commands`, um alerta `ambient.bridge_unsupported` |
| AMB-09 | mudanças de valor a cada 10 s reais | 5 minutos | no máximo 5 comandos e no máximo 1 pendente; o não entregue vira `failed` `superseded` |
| AMB-10 | o código do presenter | teste de arquitetura | nenhum módulo da simulação importa `ambient/`; o presenter não escreve fora das tabelas `ambient_*` e de `bridge_commands` |
| AMB-11 (VIS-03) | 2 figurantes `fig:los_santos:protest_cityhall:1..2` e 13 NPCs em tarefa na região | uma tarefa com jogador pede vaga | o `withActiveMovement` recebe só uuids de cidadão (nenhum erro de cast); o `release` do figurante de menor prioridade reduz `size_sent` de 2 para 1 num snapshot prioritário, sem `npc.dematerialize`; chamar o `release` de novo não reduz outra vez; o figurante conta até a ponte informar `figurants` = 1 |

Ponte (busted, com mocks dos natives e do `exports`):

| Id | Dado | Então |
|---|---|---|
| AMB-B1 | `qbx_density` rodando (mock de `GetResourceState` = `started`) | aplica por `SetDensity` com `base × valor`, limitado a 1,0, e não cria loop por frame; sem `qbx_density`, cria o loop próprio uma vez |
| AMB-B2 | dois snapshots iguais seguidos | o segundo não chama nenhum native |
| AMB-B3 | `snapshot_seq` menor que o aplicado | `ok` `{applied:false}`, `detail` `stale_snapshot`, nenhum native |
| AMB-B4 | chave de loja fora do catálogo; `traffic` = 1,5 | chave em `unknown_keys` e o resto aplicado; `traffic` fora da faixa → `rejected` `invalid_payload` |
| AMB-B5 | figurante a pedir com o jogador olhando o ponto | o spawn espera até o ponto sair da visão; o teto `lw_ambient_max_figurants` corta o excedente |
| AMB-B6 | fixture comum de pontos → região | `lw_ambient_region_bounds` dá a mesma região que o `regionOf` do motor para todos os pontos |
| AMB-B7 | código dos módulos `ambient` | o `detail_codes_spec.lua` aceita os códigos novos; nenhum `load` ou `ExecuteCommand` com dado do motor |
| AMB-B8 | `onResourceStop` e `lw_ambient_enabled` = `false` | `SetDensity` volta a `lw_ambient_density_base`, os cenários da lista voltam a `true`, as portas são destrancadas e as entidades apagadas |
| AMB-B9 (VIS-02b) | porta a fechar com um jogador a 5 m ou dentro do interior; porta controlada pelo `ox_doorlock` | não tranca enquanto houver jogador perto ou dentro; a porta do `ox_doorlock` não entra no catálogo (ou só passa pelo export dele) |
| AMB-B10 (VIS-02b) | figurante com cenário e cartaz; o dono da entidade muda | o novo dono reaplica o cenário e o cartaz a partir do state bag `lw_ambient`; um state bag escrito por cliente é ignorado |

## 11. O que fica para depois

- Mais efeitos: lixeiros de ambientação (`SetGarbageTrucks`), policiais a pé (`SetCreateRandomCops*`), ambulâncias e bombeiros, todos hoje desligados de propósito pelo `qbx_smallresources`; exige combinar com o usuário antes.
- Obra que fecha faixa e desvia o trânsito (`SetRoadsInArea`) e obra concluída que melhora o trânsito.
- Densidade por bairro com `AddPopMultiplierArea`/`AddPopMultiplierSphere` (existem, mas a documentação dos parâmetros é incompleta e há relatos de efeito fraco; precisa de spike).
- Sincronizar o relógio e o clima do GTA com o tempo virtual.
- Lojas com horário, compras bloqueadas em loja fechada (hook público do `ox_inventory`) e lojas ligadas a empresas de verdade (F4).
- Protesto com pauta, faixa escrita, marcha, greve e manifestação simulada com efeito próprio (sindicatos e grupos de pressão, ADR 0011 §11).
- Notícias que comentam o que o jogador vê na rua (ADR de imprensa).
- Indicadores macro de verdade (crime, PIB, desemprego) substituindo os índices de apresentação.
- Efeitos por distrito; `paleto_bay` só quando a região existir (ADR 0011).

## 12. Entrega fatiada

| Fatia | Conteúdo | Pré-requisito |
|---|---|---|
| VIS-01 (motor) | `AmbientPresenter`, indicadores, atraso, suavização, histerese, tabelas `ambient_*`, `world.ambient` com o portão `< 0.6`; AMB-01..10 | ADR 0011 implementado para os indicadores fiscais e a pesquisa; sem ele, só `pop`, `emp` e `com` |
| VIS-02a (ponte) | E1 (densidade), E2 (cenários e viaturas paradas), E4 só com props, E6; restauração (§6.4); AMB-B1..B4, B6..B8. **Nenhum ped criado pela ponte** e nada no F3-08 | contrato v0.6 no CONTRACT |
| VIS-02b + VIS-03 | E5 (figurantes), operários do E4, E3 (portas), dono OneSync (§6.2), `PhysicalAmbient` com `occupant_id` (§7.2); AMB-11, AMB-B5, B9, B10 | **spike de portas** (catálogo de lojas com porta conferida no jogo e cruzamento com o `ox_doorlock`) |
| VIS-04 | calibração em 8 semanas simuladas e teste manual em jogo dos 6 efeitos | VIS-02b |

## 13. Riscos

- **Calibração:** atrasos, passos e limiares são de partida. O PR de implementação roda 8 semanas simuladas com o seed e mostra as curvas antes de ligar `LW_AMBIENT_ENABLED`.
- **Conflito com o `qbx_density`:** se outro recurso também chamar os natives `*ThisFrame`, vence quem chamar por último no frame. Por isso a ponte usa o export e nunca roda o loop próprio com o `qbx_density` ativo.
- **Portas de loja:** muitas lojas do GTA não têm porta ou têm portas diferentes por interior. O catálogo do MVP fica só com as lojas conferidas no jogo; pode ser pequeno.
- **Nomes de cenário e de modelo** vêm de listas da comunidade, não da documentação oficial. Cada um é conferido no jogo antes de entrar na lista permitida.
- **Mão única vigiada por teste:** o maior risco é alguém usar a apresentação como atalho para a simulação ("loja fechada, então demite"). O AMB-10 e a revisão de PR barram isso.

## 14. Consequências

- O `PhysicalAmbient` do F3-08 ganha sua primeira implementação (figurantes) e o `AmbientOccupant` passa a ter `occupant_id`.
- O contrato ganha a v0.6 com `world.ambient`.
- O ADR 0011 ganha efeito visível para cada alavanca sem mudar nenhuma regra dele.
- Nenhum recurso de terceiros é editado; o `qbx_density` passa a ser controlado pelo export dele.

## Referências (natives e recursos)

Documentação oficial dos natives do FiveM (`https://docs.fivem.net/natives/`), conferida pelo `natives.json` publicado pelo Cfx.re:

| Native | Hash | Lado | Nota da documentação |
|---|---|---|---|
| `SET_VEHICLE_DENSITY_MULTIPLIER_THIS_FRAME` | `0x245A6883D966D537` | cliente | chamar em loop; 0,0 = nenhum veículo, 1,0 = normal e parece ser o máximo |
| `SET_RANDOM_VEHICLE_DENSITY_MULTIPLIER_THIS_FRAME` | `0xB3B3359379FE77D3` | cliente | por frame |
| `SET_PARKED_VEHICLE_DENSITY_MULTIPLIER_THIS_FRAME` | `0xEAE6DCC7EEE3DB1D` | cliente | por frame |
| `SET_PED_DENSITY_MULTIPLIER_THIS_FRAME` | `0x95E3D6257B166CF2` | cliente | chamar todo frame |
| `SET_SCENARIO_PED_DENSITY_MULTIPLIER_THIS_FRAME` | `0x7A556143A1C03898` | cliente | interior e exterior |
| `SET_SCENARIO_TYPE_ENABLED` | `0xEB47EC4E34FB7EE1` | cliente | liga ou desliga um tipo de cenário no mundo |
| `SET_SCENARIO_GROUP_ENABLED` / `DOES_SCENARIO_GROUP_EXIST` | `0x02C8E5B49848664E` / `0xF9034C136C9E00D3` | cliente | grupos de cenário (fora do MVP) |
| `ADD_DOOR_TO_SYSTEM` | `0x6F8838D03D1DC226` | cliente | registra a porta com hash próprio |
| `DOOR_SYSTEM_SET_DOOR_STATE` | `0x6BAB9442830C7F53` | cliente | 0 = destrancada, 1 = trancada |
| `TASK_START_SCENARIO_IN_PLACE` | `0x142A02425FF02BD9` | cliente (dono da entidade) | põe o ped no cenário |
| `ATTACH_ENTITY_TO_ENTITY` | `0x6B9BBD38AB0796DF` | cliente | cartaz na mão do figurante |
| `CREATE_OBJECT_NO_OFFSET` | `0x58040420` | servidor (CFX) | props de obra, lixo e cartaz |
| `CREATE_PED` | `0x389EF71` | servidor (CFX) | figurantes |
| `CREATE_VEHICLE_SERVER_SETTER` | `0x6AE51D4B` | servidor (CFX) | viaturas paradas |
| `DELETE_ENTITY` / `SET_ENTITY_DISTANCE_CULLING_RADIUS` | `0xFAA3D236` / `0xD3A183A3` | servidor (CFX) | limpeza e alcance |
| `SET_VEHICLE_DOORS_LOCKED` / `SET_ENTITY_ORPHAN_MODE` | `0x4CDD35D0` / `0x489E9162` | servidor (CFX) | viatura trancada; entidade não some sem dono |
| `NETWORK_GET_ENTITY_OWNER` | `0x526FEE31` | compartilhado (CFX) | quem reaplica o state bag |
| `IS_PED_USING_SCENARIO` / `GET_INTERIOR_FROM_ENTITY` | `0x1BF094736DD62C2E` / `0x2107BA504071A6BB` | cliente | reaplicar cenário; jogador dentro da loja |
| `SET_CREATE_RANDOM_COPS*`, `ENABLE_DISPATCH_SERVICE`, `SET_GARBAGE_TRUCKS` | `0x102E68B2024D536D`, `0xDC0F817884CDD856`, `0x2AFD795EEAC8D30D` | cliente | fora do MVP (§11) |
| `ADD_POP_MULTIPLIER_AREA` / `ADD_POP_MULTIPLIER_SPHERE` | `0x67F6413D3220E18D` / `0x32C7A7E8C43A1F80` | cliente | fora do MVP; parâmetros mal documentados |
| `SET_ROADS_IN_AREA` | `0xBF1A602B5BA52FEE` | cliente | fora do MVP |

Recursos locais lidos: `resources/[qbx]/qbx_density` (export `SetDensity`, só de cliente, loop por frame, valores de 0 a 1), `resources/[qbx]/qbx_smallresources/qbx_ignore` e `qbx_disableservices` (o que já vem desligado), `resources/[ox]/ox_doorlock` (portas que o catálogo exclui). Os nomes de cenário (`WORLD_HUMAN_*`) vêm da lista de cenários citada na própria documentação de `TASK_START_SCENARIO_IN_PLACE` e do `scenarios.meta` do jogo.
