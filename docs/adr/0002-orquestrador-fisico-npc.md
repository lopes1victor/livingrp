# ADR 0002 — Orquestrador físico do NPC motorista (materializar, dirigir, esperar, desmaterializar)

- **Status:** proposto
- **Data:** 2026-12-03
- **Tarefas:** F2-08 (BACKLOG B4, parte física) e F2-09 (BACKLOG C6)
- **Contexto do produto:** documento §3.2 (Carlos), §12 (camada física), §16 (slice e testes de física); PLAN §5 critérios 2, 6 e 7.
- **Base auditada (só leitura):** `D:\LivingWorld\server-data`, FXServer build 38435, `sv_enforceGameBuild 3258`, Qbox. Citações `arquivo:linha` abaixo são relativas a `server-data/resources/`.

## 1. Problema

O motor (engine) mantém Carlos como posição lógica que anda abstratamente pelo mapa. Quando ele precisa existir no GTA (buscar o jogador), a `lw_bridge` tem de:

1. criar ped + veículo **num lugar coerente com a posição lógica e o tempo de viagem**, sem o jogador ver o "pop";
2. dirigir até o jogador, estacionar, esperar o jogador entrar, levar ao destino;
3. detectar e reportar falhas (stuck, carro destruído, ped morto, jogador desconectado, rota bloqueada) sem deixar estado zumbi;
4. desmaterializar quando ninguém estiver vendo, devolvendo ao motor a última posição física.

Restrições: Lua não decide negócio (PLAN §3/§5.7); não editar recursos de terceiros; integração só por exports/eventos/state bags públicos; OneSync com escopo de ~424 unidades por jogador.

## 2. Fatos técnicos que guiam a decisão

### 2.1 OneSync, posse e escopo

- O servidor pode criar entidades com `CreateVehicleServerSetter` e `CreatePed`; elas existem no estado do servidor mesmo sem cliente por perto, mas **só simulam (física e IA) no cliente dono** ([OneSync — docs Cfx.re](https://docs.fivem.net/docs/scripting-reference/onesync/)).
- Raio de culling padrão de **424 unidades**; fora do alcance de qualquer jogador a entidade é migrada ou fica sem dono (`NetworkGetEntityOwner == -1`). Os natives de culling (`SetEntityDistanceCullingRadius`) estão **depreciados com "known, unfixable issues"** — não usar ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/)).
- Sem dono, getters do servidor funcionam (`GetEntityCoords`, `GetEntityVelocity`, `GetVehicleEngineHealth`, `GetPedInVehicleSeat`...), mas **RPC natives não executam**; o padrão recomendado é um state bag de inicialização aplicado pelo cliente que assume a posse ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/); [cookbook: server-side persistence](https://docs.fivem.net/docs/cookbook/2020/07/10/a-quick-note-about-onesync-server-side-persistence/)).
- `SetEntityOrphanMode(ent, 2)` (KeepEntity) impede o servidor de apagar a entidade quando fica órfã; a limpeza passa a ser **nossa responsabilidade**. Relatos do fórum: veículos server-setter ainda podem sumir quando o dono cai/teleporta; `sv_protectServerEntities` ajuda ([fórum: CreateVehicleServerSetter despawning](https://forum.cfx.re/t/createvehicleserversetter-serverside-spawned-vehicles-despawning/5217679)).
- Tarefas de IA de direção (`TaskVehicleDriveToCoordLongrange` etc.) **não existem no servidor**; precisam rodar no cliente dono ([fórum: substitute for TaskVehicleDriveToCoord on server](https://forum.cfx.re/t/substitute-for-taskvehicledrivetocoord-on-server/1595087)). Após migração de posse a tarefa pode se perder → **reaplicar no novo dono**. Migrações repetidas são fonte conhecida de dessincronia ([fórum: desync com migração repetida](https://forum.cfx.re/t/onesync-severe-vehicle-entity-desync-with-repeated-ownership-migration-and-invalid-uniqifier-reproducible-on-clean-server/5422910)).
- Routing buckets: jogadores/entidades só se veem no mesmo bucket ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/)) → criar no bucket do jogador-alvo (`GetPlayerRoutingBucket`, `SetEntityRoutingBucket`).

### 2.2 Natives de direção e pathfind

- `TaskVehicleDriveToCoordLongrange(ped, veh, x, y, z, speed, drivingStyle, stopRange)` — rota longa usando a malha viária ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/TASK/TaskVehicleDriveToCoordLongrange.md)). Para o trecho final (estacionar) usar `TaskVehicleDriveToCoord`/`TaskVehiclePark` com raio curto.
- `SetDriveTaskDrivingStyle` e flags `eVehicleDrivingFlags`; presets úteis: `DrivingModeStopForVehicles = 786603` ("normal"), `DrivingModeAvoidVehiclesObeyLights = 786597`; flags `ChangeLanesAroundObstructions = 524288`, `StopAtTrafficLights = 128`, `SteerAroundStationaryVehicles = 8`, `UseWanderFallbackInsteadOfStraightLine = 2048` ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/TASK/SetDriveTaskDrivingStyle.md)). `SetDriverAbility`/`SetDriverAggressiveness` (0.0–1.0) completam o perfil.
- `GetNthClosestVehicleNodeWithHeading(x,y,z,n,...)` retorna `false` se o nó **não estiver carregado (streamed)** ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/PATHFIND/GetNthClosestVehicleNodeWithHeading.md)) → a busca de nós tem de rodar **num cliente perto do ponto**, ou seja, no cliente do jogador-alvo.
- Exemplos abertos usados só como referência conceitual (nenhum código copiado; licenças não verificadas): [okriiza/autopilot](https://github.com/okriiza/autopilot) (drive style 447 com `TaskVehicleDriveToCoordLongrange`), [MSK AI Taxi](https://forum.cfx.re/t/free-msk-ai-taxi/5257890), [QBCore AI Taxi](https://forum.cfx.re/t/free-release-qbcore-ai-taxi-script-navigate-to-waypoint/5184165), escolha de spawn por nós com distância mínima ([gist alt:V](https://gist.github.com/tomatenbaumful/40b09e605363dc6f1fcb54a2815b5736)).

### 2.3 O que o Qbox instalado faz (auditado)

| Recurso | Fato | Onde |
|---|---|---|
| `qbx_core` | `qbx.spawnVehicle` usa `CreateVehicleServerSetter`, espera dono por 5 s (erro se ninguém assumir), seta `initVehicle`, `SetEntityOrphanMode(veh, 2)` e `EnablePersistence` | `[qbx]/qbx_core/modules/lib.lua:299-402` (357, 365, 400-401) |
| `qbx_core` | Handler do state bag `initVehicle` **apaga peds não-jogadores nos bancos** do veículo | `[qbx]/qbx_core/client/events.lua:240-246` |
| `qbx_core` | `exports.qbx_core:CreateSessionId(entity)` | `[qbx]/qbx_core/server/main.lua:63-74` |
| `qbx_core` | Persistência de veículos desligada (`qbx:enableVehiclePersistence "false"`) | `server-data/server.cfg:39` |
| `qbx_vehiclekeys` 1.0.3 | `exports.qbx_vehiclekeys:SetLockState(veh, 'lock'\|'unlock')` → state bag `doorslockstate` (2/1) | `[qbx]/qbx_vehiclekeys/server/main.lua:5-11` |
| `qbx_vehiclekeys` | `GiveKeys(source, vehicle, skipNotification)`, `RemoveKeys(...)`, `HasKeys(src, vehicle)`, `IsPlayerNearVehicle(...)` — chaves por `sessionId` no state bag `keysList` do jogador | `[qbx]/qbx_vehiclekeys/server/keys.lua:63-84, 89-106, 111-129, 137-144` |
| `qbx_vehiclekeys` | Cliente: se o veículo **não** tem `doorslockstate`, sorteia tranca ao tentar entrar (75% se dirigido) | `[qbx]/qbx_vehiclekeys/client/main.lua:234-257`; `config/shared.lua` (`spawnLockedIfDriven = 0.75`) |
| `qbx_vehiclekeys` | Entrar no banco do motorista com motor ligado dá chaves (`getKeysWhenEngineIsRunning = true`) | `[qbx]/qbx_vehiclekeys/client/main.lua:66-70`; `config/client.lua:28` |
| `qbx_vehiclekeys` | Carjack mirando arma em motorista NPC cujo `GetEntityScript` é nil | `[qbx]/qbx_vehiclekeys/client/carjack.lua:116-150` |
| `qbx_vehicles` | `exports.qbx_vehicles:DoesPlayerVehiclePlateExist(plate)` | `[qbx]/qbx_vehicles/server/main.lua:28-35` |
| `ox_fuel` | Combustível é o state bag `fuel` da entidade; consumo só roda com **jogador** no banco do motorista | `[ox]/ox_fuel/server.lua:12-20`; `[ox]/ox_fuel/client/init.lua:19-61` |

## 3. Decisão

### 3.1 Spawn no servidor, IA no cliente dono, estado desejado por state bag

1. **O servidor da `lw_bridge` cria as entidades** com `CreateVehicleServerSetter` + `CreatePed` + `SetPedIntoVehicle(ped, veh, -1)`, no routing bucket do jogador-alvo, e chama `SetEntityOrphanMode(…, 2)` nos dois. O servidor é a única fonte de verdade sobre "quais entidades do Living World existem" (tabela `handles[citizen_id] = {ped, veh, task_id, ...}`), e só ele as apaga.
   - **Não usar `qbx.spawnVehicle`**: ele liga `initVehicle`, cujo handler apaga o ped motorista (`client/events.lua:240-246`), habilita persistência de veículo de jogador e lança erro se o dono demorar. Escrevemos nosso spawn (~40 linhas) seguindo o mesmo padrão de espera por existência/placa.
2. **Quem dirige é o cliente dono do ped.** O servidor publica a intenção no state bag do ped, `Entity(ped).state['lw:drive'] = { op, dest, style, speed, stop_range, rev }` (replicado). Todo cliente da `lw_bridge` tem um handler + um laço de 500 ms que, **se `NetworkGetEntityOwner(ped) == PlayerId()`** e `rev` ainda não foi aplicada por ele, aplica: `SetBlockingOfNonTemporaryEvents`, `SetPedKeepTask`, `SetDriverAbility(1.0)`, `SetDriverAggressiveness(0.0)`, `SetPedCanBeDraggedOut(false)`, `SetPedConfigFlag(ped, 32, false)` (não sair voando pelo para-brisa), e a tarefa (`TaskVehicleDriveToCoordLongrange` / `TaskVehiclePark` / `TaskVehicleTempAction`). Isso resolve migração de posse: o novo dono vê `rev` não aplicada e reaplica.
3. **Ninguém escolhe o dono à força.** Como só materializamos dentro do escopo do jogador-alvo (§3.2), ele (ou outro jogador mais próximo) assumirá a posse naturalmente. Se `owner == -1` por mais de `lw_npc_orphan_grace_ms` (padrão 10 s), a entidade está fora do escopo de todos → reportamos `left_relevance` (proposto em §6) e ela fica congelada até o motor mandar desmaterializar (é seguro: ninguém vê).
4. Recomendar `set sv_protectServerEntities true` no cfg do servidor (não versionado) para impedir clientes de apagar entidades server-setter; validar no teste manual.

Alternativa descartada — **spawn no cliente do jogador**: mais confiável para posse inicial, mas o cliente poderia mentir sobre net IDs, a entidade morre com o cliente (crash do jogador = Carlos some sem evento) e o servidor perde a autoridade de limpeza. Alternativa descartada — `SetEntityDistanceCullingRadius` para dirigir de longe: depreciado e com problemas conhecidos; além disso o documento §12 manda que fora do raio de relevância o deslocamento seja abstrato.

### 3.2 Onde materializar (sem teleporte visível)

O motor decide **quando** materializar (ETA/distância da posição lógica até o jogador) e manda `npc.materialize` com a **âncora lógica** (`coords`, posição na rota abstrata) e o jogador relevante. A ponte decide **onde exatamente** (física), sob regras fixas:

1. Servidor pede ao cliente do jogador-alvo (`lib.callback`, timeout 3 s) candidatos: a partir da âncora, `GetNthClosestVehicleNodeWithHeading(anchor, n = 1..30, nodeFlags = 1 /* só estradas ativas */)`.
2. Cliente filtra cada candidato (lógica pura `spawnpick.lua`, testável):
   - distância ao jogador-alvo entre `min_spawn_m` (padrão **120 m**) e `max_spawn_m` (padrão **350 m**, < 424 para cair no escopo);
   - fora do cone de visão da câmera: ângulo entre `GetGameplayCamRot`/direção e o ponto > FOV/2 + 20°, **ou** linha de visão bloqueada (`StartShapeTestLosProbe` da câmera até o ponto + 1,5 m, flags mundo) **e** `not IsSphereVisible(pt, 3.0)`;
   - distância ≤ `max_snap_m` (padrão **250 m**) da âncora (coerência com a posição lógica);
   - sem veículo/ped num raio de 6 m (`IsPositionOccupied`/`GetClosestVehicle`), não submerso, heading do nó alinhado ao sentido "para o jogador" (prefere nós cuja direção reduz a distância).
   - Ordenação: menor `|dist(anchor)|` primeiro.
3. Servidor revalida com **todos os jogadores do bucket** (só distância: nenhum jogador a menos de `min_spawn_m`, coords dentro dos limites do mapa) e cria as entidades. Se nenhum candidato serve: resultado `failed` com `detail: "no_hidden_spawn"` — o motor tenta de novo com outra âncora/tempo (avançando o deslocamento abstrato). **A ponte nunca relaxa a regra de invisibilidade por conta própria.**
4. Resultado inclui as coordenadas reais e o desvio da âncora (`snapped_m`), para o motor corrigir a posição lógica.

### 3.3 Dirigir, estacionar, esperar, levar, desmaterializar

- **Ir até o jogador (`npc.drive_to` com `target_citizenid`)**: destino = posição atual do jogador (atualizada a cada 5 s pelo servidor; se mudou > 30 m, `rev++`). `TaskVehicleDriveToCoordLongrange`, velocidade 15–20 m/s, estilo `normal = 786603 | 524288` (para para veículos, muda de faixa em obstrução), `careful = 786603 | 128` com velocidade menor. A `arrive_radius_m` (≈ 25 m) troca para a fase de estacionar.
- **Estacionar**: busca `GetClosestVehicleNodeWithHeading` perto do jogador, desloca 3 m para o acostamento (direita do heading) e `TaskVehiclePark`/`TaskVehicleDriveToCoord` com `stopRange` 3 m; ao parar (vel < 0,5 m/s por 2 s), `SetVehicleIndicatorLights` (pisca-alerta) e estado `arrived`. Se não conseguir estacionar em 30 s, para onde está (pisca-alerta) e reporta `arrived` com `detail: "double_parked"`.
- **Esperar o jogador (`npc.wait_for_player`)**: servidor destranca com `exports.qbx_vehiclekeys:SetLockState(veh, 'unlock')` (evita o sorteio de tranca do cliente, `client/main.lua:247-257`). Opção `ox_target` no veículo "Entrar como passageiro" chama `TaskEnterVehicle(cache.ped, veh, 10000, 1 /* traseiro esq. */, 1.0, 1, 0)` no cliente; detecção é **no servidor** a cada 500 ms: `GetVehiclePedIsIn(GetPlayerPed(src), false) == veh` e banco ≠ -1 via `GetPedInVehicleSeat`. Ao entrar → `player_entered_vehicle` + resultado `ok {entered: true, seat}`. Timeout → `ok {entered: false}` (não é falha física; o motor decide).
- **Levar ao destino**: novo `npc.drive_to` (sem `target_citizenid`, com `passenger_citizenid`). Saída do passageiro detectada pelo mesmo laço → `player_left_vehicle` (o motor decide se aborta).
- **Desmaterializar (`npc.dematerialize`)**: se nenhum jogador do bucket está a menos de `min_spawn_m` **e** o cliente dono confirma que não está visível (mesma checagem do spawn, invertida), apaga ped e veículo (`DeleteEntity` no servidor) e responde `{coords, heading, vehicle_condition}`. Caso contrário, aplica `op = "wander"` (`TaskVehicleDriveWander`, estilo normal) ou segue para `away_hint` e tenta de novo a cada 1 s até `timeout_s` (padrão 120 s); se estourar, apaga quando o primeiro critério (distância) passar e marca `detail: "forced"`. Se o veículo está órfão (`owner == -1`), apaga direto: ninguém vê.

### 3.4 Detecção e recuperação (no servidor, lógica pura)

Amostragem a cada 1 s no servidor (funciona com qualquer dono): posição, velocidade, `GetVehicleEngineHealth`, `GetVehicleBodyHealth`, `GetEntityHealth(ped)`, `DoesEntityExist`, dono, ocupantes. Um módulo puro `health.lua` recebe a janela de amostras e devolve um veredito.

| Situação | Detecção | Recuperação (escada) | Reporte |
|---|---|---|---|
| **Stuck** | progresso (distância ao destino) < 5 m em 20 s **e** velocidade média < 1 m/s, fora de semáforo (tolerância 45 s se parado com `StopAtTrafficLights`) | 1) `rev++` reaplica a tarefa com `SwerveAroundAllVehicles`/`ChangeLanes`; 2) `TaskVehicleTempAction` ré 2 s + reaplica; 3) **se nenhum jogador vê** (checagem §3.2), reposicionar no próximo nó da rota 40–80 m à frente (`SetEntityCoords` no servidor) — é o único "salto" permitido e só sem testemunha; 4) desistir | a cada degrau: `stuck` com `detail: "recover:N"`; ao desistir: `stuck` + resultado `failed {detail:"stuck"}` |
| **Rota bloqueada** | 3 recuperações de stuck em 3 min na mesma área (raio 50 m) ou `GenerateDirectionsToCoord` sem rota | nenhuma automática além da escada | `stuck` `detail:"route_blocked"` + `failed {detail:"route_blocked"}` |
| **Veículo destruído** | `GetVehicleEngineHealth <= -3500` (pegando fogo/explodido) ou `DoesEntityExist(veh) == false` sem termos apagado, ou submerso | nenhuma (motor decide: outro carro, táxi, recusar) | `vehicle_destroyed` + `failed {detail:"vehicle_destroyed"}`; ped é mantido até `dematerialize` |
| **Veículo inutilizado** | motor < 100 ou ≥ 2 pneus estourados com progresso zero | tentar seguir devagar 30 s; depois desistir | `stuck` `detail:"vehicle_disabled"` |
| **Ped morto/ausente** | `GetEntityHealth(ped) <= 0` (confirmar limiar no teste manual; alternativa: cliente dono reporta `IsPedDeadOrDying`) ou ped fora do banco -1 por > 10 s (arrancado do carro) | nenhuma | `ped_dead` (ou `detail:"ped_left_vehicle"`) + `failed` |
| **Jogador desconectado** | `playerDropped` com `citizenid` = alvo/passageiro | para (pisca-alerta) e aguarda o motor | `player_unreachable` `detail:"dropped"` + `failed {detail:"player_dropped"}` no comando pendente |
| **Jogador inalcançável** | jogador-alvo em outro bucket, em interior sem estrada a < 60 m, ou se afastando > `max_spawn_m` antes da materialização | — | `player_unreachable` com `detail` |
| **Saiu do escopo** | `owner == -1` por > 10 s | — (congelado) | `left_relevance` (novo) |
| **Prazo** | `deadline` ou `timeout_s` do comando vencido | — | `failed {detail:"deadline"}` |
| **Ponte reiniciada** | `onResourceStart`: varre `GetAllVehicles/GetAllPeds` por state bag `lw:citizen_id` | apaga tudo (com `SetEntityOrphanMode` não somem sozinhos) | `dematerialized {detail:"bridge_restart"}` por cidadão; motor reemite |
| **Safety TTL** | entidade sem comando ativo por > `lw_npc_idle_ttl_s` (padrão 300 s) | desmaterializa quando escondido | `dematerialized {detail:"safety_ttl"}` |

A ponte **só reporta**; decidir abortar, trocar de carro, cobrar ou não é do motor (PLAN §5.7). As exceções são de segurança física (apagar entidade órfã/zumbi), sempre reportadas.

### 3.5 Chaves, combustível e persistência do veículo

- **Veículo efêmero, não em `qbx_vehicles`.** Carlos não é jogador Qbox; `player_vehicles` exige `citizenid` de jogador e o `qbx_vehiclekeys` daria posse automática a quem tivesse esse `citizenid` (`server/keys.lua:120-124`, `152-158`). A autoridade sobre o carro de Carlos (modelo, placa, cor, condição, combustível) é o **motor**; a ponte só o representa enquanto materializado. Persistência Qbox está desligada (`server.cfg:39`) e não deve ser ligada para essas entidades.
- **Placa**: vem do motor; a ponte rejeita (`rejected`) se `DoesPlayerVehiclePlateExist(plate)` (`qbx_vehicles/server/main.lua:35`) para não colidir com veículo de jogador.
- **Chaves**: o jogador viaja como **passageiro**, não precisa de chave. A ponte **não chama `GiveKeys`** para o jogador; só `SetLockState(veh,'unlock')` durante a espera/viagem e `'lock'` ao sair o passageiro. `exports.qbx_core:CreateSessionId(veh)` é chamado para o veículo ter `sessionId` (keys são por sessão; com veículo efêmero morrem com ele). Risco: se o jogador arrancar o NPC e sentar no banco do motorista com motor ligado ganha chaves (`client/main.lua:66-70`) — mitigado por `SetPedCanBeDraggedOut(false)`; o evento vira `ped_dead/ped_left_vehicle` e o motor trata como roubo.
- **Combustível**: ao criar, servidor seta `Entity(veh).state:set('fuel', vehicle.fuel_pct or 60.0, true)` — é a mesma interface que o `ox_fuel` lê (`server.lua:12-20`; `client/init.lua:26-31`). Com NPC dirigindo não há consumo do `ox_fuel` (o laço só roda com jogador no banco -1, `client/init.lua:35`); o consumo é simulado pelo motor e devolvido no `dematerialize`.

### 3.6 Divisão server/client na `lw_bridge`

```
resources/[livingworld]/lw_bridge/
  server/npc_orchestrator.lua   comandos npc.* → máquina de estados por citizen_id; spawn/delete; amostragem; eventos
  server/npc_spawn.lua          CreateVehicleServerSetter/CreatePed, orphan mode, bucket, state bags, fuel, locks
  client/npc_driver.lua         aplica state bag 'lw:drive' quando dono; vigia migração (rev)
  client/npc_probe.lua          callbacks: candidatos de spawn (pathfind + visibilidade), "está visível?"
  shared/npc/fsm.lua            PURO: transições (estado, evento) → (estado, ações)
  shared/npc/spawnpick.lua      PURO: filtra/ordena candidatos (distâncias, ângulo de câmera, âncora)
  shared/npc/health.lua         PURO: janela de amostras → ok | stuck(n) | destroyed | ped_dead | ...
  shared/npc/style.lua          PURO: "normal"/"careful" → flags + velocidade
  tests/npc_*_spec.lua          busted (Docker) cobrindo os módulos PUROS
```

Os módulos puros recebem números/tabelas (sem natives) e devolvem decisões; os arquivos de cliente/servidor são adaptadores finos.

### 3.7 Máquina de estados (esboço)

```lua
-- shared/npc/fsm.lua  (puro, testável com busted)
local S = { IDLE='idle', SPAWNING='spawning', DRIVING='driving', PARKING='parking',
            WAITING='waiting', CARRYING='carrying', STOPPED='stopped',
            DESPAWNING='despawning', GONE='gone', FAILED='failed' }

-- cada transição devolve: novo estado, lista de ações (efeitos) e eventos npc.entity.state
local T = {}

T[S.IDLE] = {
  cmd_materialize = function(ctx, c)
    return S.SPAWNING, { {'probe_spawn', c.anchor, c.relevant_citizenid} }
  end,
}
T[S.SPAWNING] = {
  probe_ok     = function(ctx, p) return S.STOPPED, { {'spawn', p}, {'emit','materialized'}, {'result', ctx.cmd, 'ok'} } end,
  probe_none   = function(ctx)    return S.GONE,    { {'result', ctx.cmd, 'failed', 'no_hidden_spawn'} } end,
  spawn_error  = function(ctx, e) return S.GONE,    { {'result', ctx.cmd, 'failed', e} } end,
}
T[S.STOPPED] = {
  cmd_drive_to = function(ctx, c)
    return S.DRIVING, { {'set_drive', {op='longrange', dest=c.destination, style=c.driving_style}}, {'emit','en_route'} }
  end,
  cmd_wait_for_player = function(ctx, c) return S.WAITING, { {'unlock'}, {'start_timer', c.timeout_s} } end,
  cmd_dematerialize   = function(ctx, c) return S.DESPAWNING, { {'drive_away_until_hidden', c.timeout_s} } end,
}
T[S.DRIVING] = {
  near_destination = function(ctx) return ctx.target and S.PARKING or S.STOPPED,
                                     ctx.target and { {'set_drive', {op='park'}} } or { {'emit','arrived'}, {'result', ctx.cmd, 'ok'} } end,
  verdict_stuck    = function(ctx, n)
    if n <= 3 then return S.DRIVING, { {'recover', n}, {'emit','stuck','recover:'..n} } end
    return S.STOPPED, { {'hazard'}, {'emit','stuck'}, {'result', ctx.cmd, 'failed', 'stuck'} }
  end,
}
T[S.PARKING] = {
  parked = function(ctx) return S.STOPPED, { {'hazard'}, {'emit','arrived'}, {'result', ctx.cmd, 'ok'} } end,
  park_timeout = function(ctx) return S.STOPPED, { {'hazard'}, {'emit','arrived','double_parked'}, {'result', ctx.cmd, 'ok'} } end,
}
T[S.WAITING] = {
  player_entered = function(ctx, seat) return S.STOPPED, { {'lock_for_others'}, {'emit','player_entered_vehicle'}, {'result', ctx.cmd, 'ok', {entered=true, seat=seat}} } end,
  timer          = function(ctx)       return S.STOPPED, { {'result', ctx.cmd, 'ok', {entered=false}} } end,
}
T[S.DESPAWNING] = {
  hidden  = function(ctx) return S.GONE, { {'delete'}, {'emit','dematerialized'}, {'result', ctx.cmd, 'ok'} } end,
  timeout = function(ctx) return S.DESPAWNING, { {'delete_when_far'} } end,
}

-- eventos globais, válidos em qualquer estado com entidade viva (DRIVING, PARKING, WAITING, CARRYING, STOPPED):
--   vehicle_destroyed → STOPPED/FAILED + emit vehicle_destroyed + result failed (se há comando pendente)
--   ped_dead          → FAILED + emit ped_dead + result failed
--   player_dropped    → STOPPED + hazard + emit player_unreachable('dropped') + result failed('player_dropped')
--   orphaned          → (mesmo estado) + emit left_relevance
--   deadline          → result failed('deadline')
--   cmd_abort         → STOPPED + result do comando anterior failed('superseded')

function M.step(state, ctx, event, arg)
  local h = T[state] and T[state][event] or GLOBAL[event]
  if not h then return state, { {'log','ignored', state, event} } end
  return h(ctx, arg)
end
```

Testável: transições, escada de recuperação, que todo caminho termina com exatamente um `result` por comando, que `GONE` não emite nada, e que comandos repetidos (`id` já visto) são no-op.

## 4. Riscos

| Risco | Prob. | Mitigação |
|---|---|---|
| Tarefa perdida em migração de posse (carro para no meio da rua) | alta | `rev` em state bag + laço de reaplicação no dono; detector de stuck pega o resto |
| Entidade server-setter some com crash do dono | média | `SetEntityOrphanMode(2)` + `sv_protectServerEntities`; `entityRemoved` sem termos apagado → `vehicle_destroyed`/`ped_dead` com `detail:"entity_lost"` |
| Nós viários não carregados → sem candidatos | média | busca no cliente do jogador; âncora dentro de 350 m; `no_hidden_spawn` devolve ao motor |
| Jogador vê o "pop" mesmo assim (câmera livre, drone, espelho) | baixa/média | distância mínima 120 m + LOS + cone; teste manual dirigido |
| IA de direção boba (contramão, bater, travar em cruzamento) | alta | estilo conservador, ability 1.0, escada de recuperação, salto só sem testemunha |
| `qbx_vehiclekeys` carjack/chaves em NPC (`carjack.lua:116-150`) | média | validar se ped server-side é alvo; se for, reportar como evento físico; não editar o recurso |
| `qbx_core` `initVehicle` apagar o motorista | alta se usar `qbx.spawnVehicle` | não usar `qbx.spawnVehicle` (decisão §3.1) |
| Dois comandos físicos simultâneos para o mesmo cidadão | média | um comando físico ativo por `citizen_id`; novo comando substitui com `failed "superseded"` (ajuste de contrato) |
| Limite de 10–20 NPCs físicos (doc §16) | — | contador global na ponte; acima do limite `rejected "capacity"` |

## 5. Plano de teste manual (servidor de dev, 1–2 clientes)

Pré: motor com simulador de comandos (ou `curl` no motor), `lw_debug 1` desenhando marcadores de âncora/candidatos.

1. **Materializar oculto**: jogador parado olhando para a rua; âncora a 300 m atrás dele → entidades aparecem fora da tela; girar a câmera rapidamente durante o spawn não revela pop. Repetir com âncora à frente → espera-se candidato atrás de obstáculo ou `no_hidden_spawn`.
2. **Dirigir até o jogador** em 3 cenários (avenida, bairro, Sandy Shores); medir tempo e se para no acostamento com pisca-alerta; `arrived` chega ao motor.
3. **Migração de posse**: 2º jogador fica perto da rota e o 1º se afasta → carro continua dirigindo (reaplicação `rev`).
4. **Entrar**: porta destrancada sem sorteio; "Entrar como passageiro" pelo ox_target; `player_entered_vehicle` com banco correto; timeout sem entrar → `entered:false`.
5. **Levar ao destino**, sair no meio → `player_left_vehicle`.
6. **Stuck**: bloquear a rua com 2 carros → ver degraus `recover:1..3` e, sem testemunha, o salto; com testemunha, `failed stuck`.
7. **Destruído**: explodir o carro → `vehicle_destroyed` + `failed`. **Ped morto**: matar o motorista → `ped_dead`.
8. **Desconectar** o jogador no meio da viagem → `player_unreachable dropped`; motor manda `dematerialize`; entidade some só fora de vista.
9. **Escopo**: jogador teleporta 2 km → `left_relevance`; `dematerialize` apaga imediato (órfão).
10. **Reiniciar a `lw_bridge`** com Carlos materializado → nenhuma entidade órfã sobra; `dematerialized bridge_restart`.
11. **Carjack/chaves**: mirar arma no Carlos; tentar puxá-lo do carro; tentar `/givekeys` — registrar comportamento.
12. **Combustível**: `Entity(veh).state.fuel` = valor do comando; HUD mostra corretamente.

Automatizado (busted/Docker): `fsm`, `spawnpick`, `health`, `style`. No motor (D1): simulador de ponte reproduz as sequências de estados acima.

## 6. Ajustes ao contrato (proposta — não aplicada a `docs/CONTRACT.md`)

1. **`npc.materialize`**: `coords`/`heading` passam a ser **âncora lógica**; adicionar `relevant_citizenid` (jogador cujo escopo/bucket usar, obrigatório), `max_snap_m` (padrão 250), `vehicle.condition?: { fuel_pct, engine_health, body_health }`. Resultado `data`: `{ ped_net_id, vehicle_net_id?, coords, heading, snapped_m }`. Novos `detail` de falha: `no_hidden_spawn`, `player_unreachable`, `capacity`, `plate_conflict` (este como `rejected`).
2. **`npc.drive_to`**: adicionar `passenger_citizenid?`, `park: bool` (padrão `true` quando há `target_citizenid`), `timeout_s`; `target_citizenid` significa "seguir a posição atual do jogador". Resultado `data`: `{ coords, heading, parked: bool, distance_m }`. `detail` de falha: `stuck`, `route_blocked`, `vehicle_destroyed`, `ped_dead`, `player_dropped`, `superseded`, `deadline`.
3. **`npc.wait_for_player`**: adicionar `seats?: number[]` (padrão `[1,2,0]`); resultado `{ entered, seat? }`. `entered:false` por timeout é `ok`, não `failed`.
4. **`npc.dematerialize`**: adicionar `mode: "when_hidden" | "now"` (padrão `when_hidden`), `timeout_s` (padrão 120), `away_hint?: {x,y,z}`. Resultado `data`: `{ coords, heading, hidden: bool, vehicle_condition?: { fuel_pct, engine_health, body_health } }`.
5. **Concorrência**: no máximo **um comando físico ativo por `citizen_id`**; um novo comando `npc.*` para o mesmo cidadão encerra o anterior com `failed {detail:"superseded"}`. Comandos físicos são **de longa duração**: o resultado só é enviado ao terminar; progresso vai por `npc.entity.state`.
6. **`npc.entity.state`**: novo estado `left_relevance` (entidade fora do escopo de todos os jogadores, congelada; falha de spawn não vira estado, já está no resultado do `npc.materialize`); padronizar `detail` (`recover:N`, `route_blocked`, `vehicle_disabled`, `double_parked`, `dropped`, `entity_lost`, `bridge_restart`, `safety_ttl`, `forced`); adicionar `vehicle_coords?`, `speed_mps?`, `distance_remaining_m?` e `seq` (inteiro crescente por `citizen_id`, para ordenar eventos; o motor ignora `seq` menor que o último). `en_route` é emitido no máximo a cada `lw_position_interval_ms`.
7. **Startup da ponte**: documentar que, ao iniciar, a ponte apaga entidades remanescentes e emite `dematerialized {detail:"bridge_restart"}` para cada cidadão — o motor deve tratar como "volta ao deslocamento abstrato" e reemitir se ainda precisar.
8. **Convars novos da ponte** (`lw_npc_min_spawn_m`, `lw_npc_max_spawn_m`, `lw_npc_orphan_grace_ms`, `lw_npc_idle_ttl_s`, `lw_npc_max_physical`) listados no contrato como parâmetros físicos, não de negócio.

## 7. Consequências

- F2-08 implementa §3.1, §3.2, desmaterialização de §3.3, `fsm`/`spawnpick` e os eventos; F2-09 implementa direção, estacionamento, espera, `health` e a escada de recuperação.
- O motor (C3/C4) precisa: decidir o momento da materialização pela ETA, aceitar `snapped_m`, tratar `no_hidden_spawn`/`left_relevance`/`bridge_restart` como retorno ao deslocamento abstrato, e persistir `vehicle_condition`.
- Nenhum recurso de terceiros é editado; dependências: `ox_lib`, `ox_target`, `qbx_core` (export `CreateSessionId`), `qbx_vehiclekeys` (export `SetLockState`), `qbx_vehicles` (export `DoesPlayerVehiclePlateExist`), state bag `fuel` do `ox_fuel`.
