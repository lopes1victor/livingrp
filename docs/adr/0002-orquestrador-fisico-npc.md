# ADR 0002 — Orquestrador físico do NPC motorista (materializar, dirigir, esperar, desmaterializar)

- **Status:** proposto (rev. 2, após revisão do PR #4)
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

- **Só `CreateVehicleServerSetter` cria a entidade direto no estado do servidor** (existe mesmo sem cliente por perto). `CreatePed`, `CreatePedInsideVehicle`, `SetPedIntoVehicle` e `SetEntityCoords` chamados no servidor são **RPC natives** — `entity_rpc 'CREATE_PED'`, `entity_rpc 'CREATE_PED_INSIDE_VEHICLE'`, `context_rpc 'SET_PED_INTO_VEHICLE'`, `context_rpc 'SET_ENTITY_COORDS'` em [`ext/natives/rpc_spec_natives.lua`](https://github.com/citizenfx/fivem/blob/master/ext/natives/rpc_spec_natives.lua) — encaminhadas a um cliente com escopo; a [página de OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/) avisa que RPC natives "are fallible and are not guaranteed to be called on the client". Logo, **todo spawn de ped e todo reposicionamento exigem um cliente com escopo e confirmação com timeout**. Qualquer entidade só simula (física e IA) no cliente dono.
- Raio de culling padrão de **424 unidades**; fora do alcance de qualquer jogador a entidade é migrada ou fica sem dono (`NetworkGetEntityOwner == -1`). Os natives de culling (`SetEntityDistanceCullingRadius`) estão **depreciados com "known, unfixable issues"** — não usar ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/)).
- Sem dono, os getters do servidor que leem o estado sincronizado (`GetEntityCoords`, `GetEntityVelocity`, `GetVehicleEngineHealth`, `GetPedInVehicleSeat`...) devolvem o último estado conhecido, e context RPCs não têm em quem rodar — **inferência do modelo de sync, a validar no teste manual** (não é frase literal da doc). O padrão "state bag aplicado pelo cliente que assume a posse" é o que o próprio Qbox usa (`initVehicle`: `[qbx]/qbx_core/modules/lib.lua:365` + `[qbx]/qbx_core/client/events.lua:240`). O [cookbook de persistência](https://docs.fivem.net/docs/cookbook/2020/07/10/a-quick-note-about-onesync-server-side-persistence/) diz apenas que entidades fora de escopo deixam de ser controladas pelo dono original e são migradas ou ficam sem dono.
- `SetEntityOrphanMode(ent, 2)` (KeepEntity) impede o **servidor** de apagar a entidade quando fica órfã; um **cliente ainda pode apagá-la**, e a limpeza passa a ser nossa responsabilidade ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/)). Relatos do fórum: veículos server-setter ainda podem sumir quando o dono cai/teleporta ([fórum: CreateVehicleServerSetter despawning](https://forum.cfx.re/t/createvehicleserversetter-serverside-spawned-vehicles-despawning/5217679)). O convar `sv_protectServerEntities` mitigaria, mas é global e foi **descartado** (§3.1 item 5).
- Tarefas de IA de direção (`TaskVehicleDriveToCoordLongrange` etc.) **não existem no servidor** nem estão na RPC spec; precisam rodar no cliente dono ([fórum: substitute for TaskVehicleDriveToCoord on server](https://forum.cfx.re/t/substitute-for-taskvehicledrivetocoord-on-server/1595087)). Após migração de posse a tarefa pode se perder → **reaplicar no novo dono**. Migrações repetidas são fonte conhecida de dessincronia ([fórum: desync com migração repetida](https://forum.cfx.re/t/onesync-severe-vehicle-entity-desync-with-repeated-ownership-migration-and-invalid-uniqifier-reproducible-on-clean-server/5422910)).
- Routing buckets: jogadores/entidades só se veem no mesmo bucket ([OneSync](https://docs.fivem.net/docs/scripting-reference/onesync/)) → criar no bucket do jogador-alvo (`GetPlayerRoutingBucket`, `SetEntityRoutingBucket`).

### 2.2 Natives de direção e pathfind

- `TaskVehicleDriveToCoordLongrange(ped, veh, x, y, z, speed, drivingStyle, stopRange)` — rota longa usando a malha viária ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/TASK/TaskVehicleDriveToCoordLongrange.md)). Para o trecho final (estacionar) usar `TaskVehicleDriveToCoord`/`TaskVehiclePark` com raio curto.
- `SetDriveTaskDrivingStyle` e flags `eVehicleDrivingFlags` ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/TASK/SetDriveTaskDrivingStyle.md)). O preset `DrivingModeStopForVehicles = 786603` = `524288 (ChangeLanesAroundObstructions) + 262144 (UseShortCutLinks) + 128 (StopAtTrafficLights) + 32 (SteerAroundObjects) + 8 (SteerAroundStationaryVehicles) + 2 (StopForPeds) + 1 (StopForVehicles)` — já contém troca de faixa e semáforo. `DrivingModeStopForVehiclesStrict = 262275` (= 262144+128+2+1) **não** desvia de parados nem troca de faixa. `SetDriverAbility`/`SetDriverAggressiveness` (0.0–1.0) completam o perfil.
- `GetNthClosestVehicleNodeWithHeading(x,y,z,n,outPos,outHeading,outLanes,nodeFlags,zMeasureMult,zTolerance)` retorna `false` se o nó **não estiver carregado (streamed)** ([citizenfx/natives](https://github.com/citizenfx/natives/blob/master/PATHFIND/GetNthClosestVehicleNodeWithHeading.md)) → a busca de nós tem de rodar **num cliente perto do ponto**, ou seja, no cliente do jogador-alvo. `nodeFlags` segue `eGetClosestNodeFlags` de [GetClosestVehicleNode](https://github.com/citizenfx/natives/blob/master/PATHFIND/GetClosestVehicleNode.md): `1 = INCLUDE_SWITCHED_OFF_NODES`, `2 = INCLUDE_BOAT_NODES`, `4 = IGNORE_SLIPLANES`, `8 = IGNORE_SWITCHED_OFF_DEADENDS`. **Sem a flag 1, nós desligados (trilhas, vias fechadas, áreas sem tráfego) já são excluídos** — usamos `nodeFlags = 4` (só estradas ativas, sem alças/slip lanes).
- `GenerateDirectionsToCoord` é native **de cliente** (usado só no cliente dono, §3.4).
- Exemplos abertos usados só como referência conceitual (nenhum código copiado): [okriiza/autopilot](https://github.com/okriiza/autopilot) (drive style 447 com `TaskVehicleDriveToCoordLongrange`), [MSK AI Taxi](https://forum.cfx.re/t/free-msk-ai-taxi/5257890), [QBCore AI Taxi](https://forum.cfx.re/t/free-release-qbcore-ai-taxi-script-navigate-to-waypoint/5184165), escolha de spawn por nós com distância mínima ([gist alt:V](https://gist.github.com/tomatenbaumful/40b09e605363dc6f1fcb54a2815b5736)).

### 2.3 O que o Qbox instalado faz (auditado)

| Recurso | Fato | Onde |
|---|---|---|
| `qbx_core` | `qbx.spawnVehicle` usa `CreateVehicleServerSetter` (335), espera dono por 5 s (erro se ninguém assumir, 357), seta `initVehicle` (365), `SetEntityOrphanMode(veh, 2)` e `EnablePersistence` (400-401) | `[qbx]/qbx_core/modules/lib.lua:299-402` |
| `qbx_core` | Handler do state bag `initVehicle` **apaga peds não-jogadores** (do dono local) nos bancos do veículo | `[qbx]/qbx_core/client/events.lua:240-246` |
| `qbx_core` | `exports.qbx_core:CreateSessionId(entity)` | `[qbx]/qbx_core/server/main.lua:63-74` |
| `qbx_core` | Persistência de veículos desligada (`qbx:enableVehiclePersistence "false"`) | `server-data/server.cfg:39` |
| `qbx_vehiclekeys` 1.0.3 | `exports.qbx_vehiclekeys:SetLockState(veh, 'lock'\|'unlock')` → state bag `doorslockstate` (2/1); **não faz nada** se o veículo tiver `noLock`/`shared` na config | `[qbx]/qbx_vehiclekeys/server/main.lua:5-11` |
| `qbx_vehiclekeys` | `GiveKeys(source, vehicle, skipNotification)`, `RemoveKeys(...)`, `HasKeys(src, vehicle)`, `IsPlayerNearVehicle(...)` — chaves por `sessionId` no state bag `keysList` do jogador | `[qbx]/qbx_vehiclekeys/server/keys.lua:63-84, 89-106, 111-129, 137-144` |
| `qbx_vehiclekeys` | Cliente: se o veículo **não** tem `doorslockstate`, sorteia tranca ao tentar entrar (`spawnLockedIfDriven = 0.75`) | `[qbx]/qbx_vehiclekeys/client/main.lua:234-257`; `config/shared.lua:15` |
| `qbx_vehiclekeys` | Entrar no banco do motorista com motor ligado dá chaves (`getKeysWhenEngineIsRunning = true`) | `[qbx]/qbx_vehiclekeys/client/main.lua:66-70`; `config/client.lua:28` |
| `qbx_vehiclekeys` | Carjack mirando arma em motorista NPC cujo `GetEntityScript` é nil | `[qbx]/qbx_vehiclekeys/client/carjack.lua:116-150` |
| `qbx_vehicles` | `exports.qbx_vehicles:DoesPlayerVehiclePlateExist(plate)` (consulta `player_vehicles`) | `[qbx]/qbx_vehicles/server/main.lua:27-35` |
| `ox_fuel` | Combustível é o state bag `fuel`; o laço que aplica `SetVehicleFuelLevel` e mede consumo só roda com **jogador** no banco -1; `SetFuelConsumptionState(true)` é ligado globalmente | `[ox]/ox_fuel/server.lua:12-20`; `[ox]/ox_fuel/client/init.lua:5, 19-61` |
| Jobs Qbox | Criam veículos no servidor (`qbx.spawnVehicle`) e os apagam **no cliente** (`DeleteVehicle`) | `[qbx]/qbx_busjob/server/main.lua:37` → `client/main.lua:218`; `[qbx]/qbx_police/server/main.lua:109` → `client/job.lua:235,250,261`; `[qbx]/qbx_garbagejob/server/main.lua:159` → `client/main.lua:65` |

## 3. Decisão

### 3.1 Spawn no servidor com confirmação, IA no cliente dono, estado desejado por state bag

1. **O servidor da `lw_bridge` orquestra o spawn**, sempre dentro do escopo do jogador-alvo (§3.2 garante ≤ 350 m), no bucket dele, em etapas confirmadas:
   1. `veh = CreateVehicleServerSetter(model, 'automobile', ...)`; esperar `DoesEntityExist(veh)` e `NetworkGetEntityOwner(veh) ~= -1` (timeout 5 s) → senão `spawn_error:vehicle`.
   2. `ped = CreatePed(...)` (RPC); esperar `DoesEntityExist(ped)` (timeout 3 s) → senão `spawn_error:ped`.
   3. `SetPedIntoVehicle(ped, veh, -1)` (RPC); esperar `GetPedInVehicleSeat(veh, -1) == ped` (timeout 3 s), **1 nova tentativa**; se falhar, **alternativa via state bag**: `Entity(ped).state['lw:seat'] = { veh_net = ..., seat = -1 }` e o cliente dono do ped executa `SetPedIntoVehicle` local; esperar mais 3 s → senão `spawn_error:seat`.
   4. `SetEntityOrphanMode(veh, 2)` e `SetEntityOrphanMode(ped, 2)`; state bags de identidade em ambos: `lw:citizen_id`, `lw:task_id`, `lw:command_id` (servem para reconstrução após reinício da ponte, §3.4), mais `fuel` (§3.5) e `doorslockstate`.
   - Em qualquer `spawn_error`, **apaga o que já foi criado** (`DeleteEntity` no servidor) e responde `failed {detail:"spawn_error:<etapa>"}`.
   O servidor é a única fonte de verdade sobre "quais entidades do Living World existem" (`handles[citizen_id] = {ped, veh, task_id, command_id, ...}`), e só ele as apaga.
2. **Não usar `qbx.spawnVehicle`**: ele liga `initVehicle`, cujo handler apaga o ped motorista (`client/events.lua:240-246`), habilita persistência de veículo de jogador e lança erro se o dono demorar.
3. **Quem dirige é o cliente dono do ped.** O servidor publica a intenção no state bag do ped, `Entity(ped).state['lw:drive'] = { op, dest, style, speed, stop_range, rev }` (replicado). Todo cliente da `lw_bridge` tem um handler + laço de 500 ms que, **se `NetworkGetEntityOwner(ped) == PlayerId()`** e `rev` ainda não foi aplicada por ele, aplica: `SetBlockingOfNonTemporaryEvents`, `SetPedKeepTask`, `SetDriverAbility(1.0)`, `SetDriverAggressiveness(0.0)`, `SetPedCanBeDraggedOut(false)`, `SetPedConfigFlag(ped, 32, false)` (não sair pelo para-brisa), e a tarefa (`TaskVehicleDriveToCoordLongrange` / `TaskVehiclePark` / `TaskVehicleTempAction` / `TaskVehicleDriveWander`). Isso resolve migração de posse: o novo dono vê `rev` não aplicada e reaplica.
4. **Ninguém escolhe o dono à força.** Como só materializamos dentro do escopo do jogador-alvo, ele (ou outro jogador mais próximo) assumirá a posse. Se `owner == -1` por mais de `lw_npc_orphan_grace_ms` (padrão 10 s), a entidade está fora do escopo de todos → reportamos `left_relevance` e ela fica congelada até o motor mandar desmaterializar (seguro: ninguém vê).
5. **Não ligar `sv_protectServerEntities`.** Ele impediria clientes de apagar entidades criadas pelo servidor **em todo o servidor**, quebrando os jobs que criam via `qbx.spawnVehicle` e apagam no cliente (`qbx_busjob`, `qbx_police`, `qbx_garbagejob`, §2.3). Em vez disso: `SetEntityOrphanMode(2)` + handler `entityRemoved` no servidor — se uma entidade nossa some sem termos apagado, reportamos `vehicle_destroyed`/`ped_dead` com `detail:"entity_lost"` e o motor decide. Se o teste manual mostrar sumiço frequente, avaliar em ADR próprio ligar o convar **junto com** a verificação de cada recurso que apaga veículos no cliente.

Alternativa descartada — **spawn no cliente do jogador**: posse inicial mais fácil, mas o cliente poderia mentir sobre net IDs, a entidade morre com o cliente (crash = Carlos some sem evento) e o servidor perde a autoridade de limpeza. Alternativa descartada — `SetEntityDistanceCullingRadius` para dirigir de longe: depreciado; além disso o documento §12 manda que fora do raio de relevância o deslocamento seja abstrato.

### 3.2 Onde materializar (sem teleporte visível)

O motor decide **quando** materializar (ETA/distância da posição lógica até o jogador) e manda `npc.materialize` com a **âncora lógica** (`coords`, posição na rota abstrata) e o jogador relevante. A ponte decide **onde exatamente** (física), sob regras fixas:

1. Servidor pede ao cliente do jogador-alvo (`lib.callback`, timeout 3 s) candidatos: a partir da âncora, `GetNthClosestVehicleNodeWithHeading(anchor, n = 1..30, nodeFlags = 4 /* só nós ativos, sem slip lanes; sem a flag 1 os desligados já ficam de fora */, 3.0, 0.0)`.
2. Cliente filtra cada candidato (lógica pura `spawnpick.lua`, testável):
   - distância ao jogador-alvo entre `min_spawn_m` (padrão **120 m**) e `max_spawn_m` (padrão **350 m**, < 424 para cair no escopo);
   - fora do cone de visão da câmera: ângulo entre a direção da câmera (`GetGameplayCamRot`) e o ponto > FOV/2 + 20°, **ou** linha de visão bloqueada (`StartShapeTestLosProbe` da câmera até o ponto + 1,5 m) **e** `not IsSphereVisible(pt, 3.0)`;
   - distância ≤ `max_snap_m` (padrão **250 m**) da âncora (coerência com a posição lógica);
   - sem veículo/ped num raio de 6 m, não submerso, heading do nó alinhado ao sentido "para o jogador".
   - Ordenação: menor distância à âncora primeiro.
3. Servidor revalida com **todos os jogadores do bucket** (nenhum a menos de `min_spawn_m`, coords dentro dos limites do mapa) e executa o spawn confirmado (§3.1). Se nenhum candidato serve: `failed {detail:"no_hidden_spawn"}` — o motor tenta de novo com outra âncora/tempo. **A ponte nunca relaxa a regra de invisibilidade por conta própria.**
4. Resultado inclui as coordenadas reais e o desvio da âncora (`snapped_m`), para o motor corrigir a posição lógica.

### 3.3 Dirigir, estacionar, esperar, levar, desmaterializar

- **Estilos** (`style.lua`, puro): ambos usam o preset `786603` (já inclui troca de faixa, semáforo e desvio de parados); diferem por **velocidade e perfil**: `normal` = 17 m/s, `SetDriverAggressiveness(0.25)`; `careful` = 11 m/s, `SetDriverAggressiveness(0.0)`, `stopRange` maior. Não usamos `262275` (Strict) porque, sem desviar de parados, gera mais stuck.
- **Ir até o jogador (`npc.drive_to` com `target_citizenid`)**: destino = posição atual do jogador (servidor atualiza a cada 5 s; se mudou > 30 m, `rev++`). `TaskVehicleDriveToCoordLongrange`. Ao entrar em `arrive_radius_m` (≈ 25 m): se `park == true`, fase de estacionar; senão `arrived` e resultado.
- **Estacionar** (`park: true`, padrão quando há `target_citizenid`): `GetClosestVehicleNodeWithHeading` perto do destino, desloca 3 m para o acostamento (direita do heading) e `TaskVehiclePark`/`TaskVehicleDriveToCoord` com `stopRange` 3 m; ao parar (vel < 0,5 m/s por 2 s) liga pisca-alerta e `arrived`. Se não estacionar em 30 s, para onde está e reporta `arrived {detail:"double_parked"}`.
- **Esperar o jogador (`npc.wait_for_player`)**: servidor destranca com `exports.qbx_vehiclekeys:SetLockState(veh, 'unlock')` (evita o sorteio do cliente, `client/main.lua:247-257`; não vale para modelos `noLock`/`shared`, que já ficam abertos). Opção `ox_target` no veículo "Entrar como passageiro" chama `TaskEnterVehicle(cache.ped, veh, 10000, 1 /* traseiro esq. */, 1.0, 1, 0)` no cliente; detecção é **no servidor** a cada 500 ms: `GetVehiclePedIsIn(GetPlayerPed(src), false) == veh` e banco ≠ -1. Ao entrar → `player_entered_vehicle` + resultado `ok {entered: true, seat}`. Timeout → `ok {entered: false}` (não é falha física; o motor decide).
- **Levar ao destino**: `npc.drive_to` com `passenger_citizenid` (estado `CARRYING`). Saída do passageiro → `player_left_vehicle` (o motor decide se aborta).
- **Desmaterializar (`npc.dematerialize`)**, aceito em **qualquer** estado com entidade viva: se nenhum jogador do bucket está a menos de `min_spawn_m` **e** o cliente dono confirma que não está visível, apaga ped e veículo (`DeleteEntity` no servidor) e responde `{coords, heading, hidden:true, vehicle_condition}`. Caso contrário, aplica `op = "wander"` ou segue para `away_hint` e tenta de novo a cada 1 s até `timeout_s` (padrão 120 s); se estourar, apaga quando o critério de distância passar e marca `detail:"forced"`. Se órfão (`owner == -1`) ou se o veículo já foi destruído, apaga direto (`mode` irrelevante).

### 3.4 Detecção e recuperação

Amostragem a cada 1 s **no servidor** (funciona com qualquer dono; valores de entidades órfãs são o último estado conhecido): posição, velocidade, `GetVehicleEngineHealth`, `GetVehicleBodyHealth`, `GetEntityHealth(ped)`, `DoesEntityExist`, dono, ocupantes. O cliente dono complementa com sondas que só existem no cliente (`GenerateDirectionsToCoord`, `IsPedDeadOrDying`), enviadas por net event; o servidor só aceita a sonda se `source` for o dono atual da entidade. O módulo puro `health.lua` recebe a janela de amostras + sondas e devolve um veredito.

| Situação | Detecção | Recuperação (escada) | Reporte |
|---|---|---|---|
| **Stuck** | progresso (distância ao destino) < 5 m em 20 s **e** velocidade média < 1 m/s (tolerância 45 s se parado em semáforo) | 1) `rev++` reaplica a tarefa; 2) `TaskVehicleTempAction` ré 2 s + reaplica; 3) **se nenhum jogador vê** (checagem §3.2), reposicionar no próximo nó da rota 40–80 m à frente com `SetEntityCoords` no servidor (context RPC: só roda com dono; **confirmar** a nova posição em 2 s, senão conta como falha do degrau); 4) desistir | a cada degrau: `stuck {detail:"recover:N"}`; o salto reporta `stuck {detail:"recover:3", jump:{from, to, distance_m}}` para o motor contabilizar o tempo de deslocamento; ao desistir: resultado `failed {detail:"stuck"}` |
| **Rota bloqueada** | 3 escadas de stuck em 3 min no mesmo raio de 50 m, **ou** sonda do cliente dono: `GenerateDirectionsToCoord` sem rota | nenhuma além da escada | `stuck {detail:"route_blocked"}` + resultado `failed {detail:"route_blocked"}` |
| **Veículo destruído** | `GetVehicleEngineHealth <= -3500`, submerso, ou `entityRemoved` sem termos apagado (`detail:"entity_lost"`) | nenhuma (motor decide) | `vehicle_destroyed` + `failed {detail:"vehicle_destroyed"}`; ped mantido até `dematerialize` |
| **Veículo inutilizado** | motor < 100 ou ≥ 2 pneus estourados com progresso zero | seguir devagar 30 s; depois desistir | `stuck {detail:"vehicle_disabled"}` + `failed {detail:"vehicle_disabled"}` |
| **Ped morto/ausente** | `GetEntityHealth(ped) <= 0` ou sonda `IsPedDeadOrDying` do dono (confirmar limiar no teste manual), ou ped fora do banco -1 por > 10 s | nenhuma | `ped_dead` (ou `detail:"ped_left_vehicle"`) + `failed` |
| **Jogador desconectado** | `playerDropped` com `citizenid` = alvo/passageiro | para (pisca-alerta) e aguarda o motor | `player_unreachable {detail:"dropped"}` + `failed {detail:"player_dropped"}` |
| **Jogador inalcançável** | alvo em outro bucket, em interior sem estrada a < 60 m, ou longe demais antes da materialização | — | `player_unreachable` com `detail` |
| **Saiu do escopo** | `owner == -1` por > 10 s | — (congelado) | `left_relevance` |
| **Prazo** | `deadline` ou `timeout_s` vencido | — | `failed {detail:"deadline"}` |
| **Ponte reiniciada** | `onResourceStart`: varre `GetAllVehicles/GetAllPeds` por state bag `lw:citizen_id` | apaga tudo | `dematerialized {detail:"bridge_restart"}` com `task_id`/`command_id` lidos dos state bags `lw:task_id`/`lw:command_id` |
| **Safety TTL** | entidade sem comando ativo por > `lw_npc_idle_ttl_s` (padrão 300 s) | desmaterializa quando escondido | `dematerialized {detail:"safety_ttl"}` |

A ponte **só reporta**; abortar, trocar de carro, cobrar ou não é decisão do motor (PLAN §5.7). O salto sem testemunha, `forced` e `safety_ttl` são decisões **físicas de segurança**, sempre reportadas com coordenadas.

### 3.5 Chaves, combustível e persistência do veículo

- **Veículo efêmero, não em `qbx_vehicles`.** Carlos não é jogador Qbox; `player_vehicles` exige `citizenid` de jogador e o `qbx_vehiclekeys` daria posse automática a quem tivesse esse `citizenid` (`server/keys.lua:120-124`, `152-158`). A autoridade sobre o carro de Carlos (modelo, placa, cor, condição, combustível) é o **motor**; a ponte só o representa enquanto materializado. A persistência do Qbox está desligada (`server.cfg:39`) e não deve ser ligada para essas entidades.
- **Placa**: vem do motor; a ponte rejeita (`rejected {detail:"plate_conflict"}`) se `DoesPlayerVehiclePlateExist(plate)` for verdadeiro.
- **Chaves**: o jogador viaja como **passageiro** e não precisa de chave. A ponte **não chama `GiveKeys`**; só `SetLockState(veh,'unlock')` durante a espera e a viagem, e `'lock'` quando o passageiro sai. Chamar `exports.qbx_core:CreateSessionId(veh)` para o veículo ter `sessionId`. Risco: se o jogador tirar o NPC e sentar no banco do motorista com o motor ligado, ganha a chave (`client/main.lua:66-70`). A mitigação é `SetPedCanBeDraggedOut(false)`. Se acontecer, vira `ped_left_vehicle` e o motor trata como roubo.
- **Combustível**: ao criar, o servidor seta `Entity(veh).state:set('fuel', vehicle.condition.fuel_pct or 60.0, true)`, que é a interface do `ox_fuel` (`server.lua:12-20`). Com NPC no volante, o laço do `ox_fuel` não roda (`client/init.lua:35`), então o state bag não acompanha o consumo. Mas `SetFuelConsumptionState(true)` está ligado globalmente (`client/init.lua:5`), e o motor do jogo pode gastar o combustível **nativo** no cliente dono. Para isso o cliente dono aplica `SetVehicleFuelLevel(veh, state.fuel)` junto com cada `rev`, e o teste manual 12 mede se o carro fica sem combustível numa viagem longa. O consumo "verdadeiro" é simulado pelo motor e volta no `dematerialize`.

### 3.6 Divisão server/client na `lw_bridge`

```
resources/[livingworld]/lw_bridge/
  server/npc_orchestrator.lua   comandos npc.* → FSM por citizen_id; amostragem; eventos; results
  server/npc_spawn.lua          spawn em etapas confirmadas (§3.1), orphan mode, bucket, state bags, fuel, locks
  client/npc_driver.lua         aplica 'lw:drive' e 'lw:seat' quando dono; reaplica por rev
  client/npc_probe.lua          callbacks: candidatos de spawn, "está visível?", sondas (rota, ped morto)
  shared/npc/fsm.lua            PURO: (estado, evento) → (estado, ações)
  shared/npc/spawnpick.lua      PURO: filtra/ordena candidatos
  shared/npc/health.lua         PURO: amostras + sondas → ok | stuck(n) | route_blocked | destroyed | disabled | ped_dead
  shared/npc/style.lua          PURO: "normal"/"careful" → flags, velocidade, agressividade
  tests/npc_*_spec.lua          busted (Docker) cobrindo os módulos PUROS
```

### 3.7 Máquina de estados (esboço)

Invariantes: **todo comando recebe exatamente um `result`**. Um comando que não faz sentido no estado atual vira `rejected`, nunca é ignorado. Um comando físico novo para o mesmo cidadão encerra o anterior com `failed "superseded"`. `GONE` é igual a `IDLE`.

```lua
-- shared/npc/fsm.lua  (puro, testável com busted)
local S = { IDLE='idle', SPAWNING='spawning', STOPPED='stopped', DRIVING='driving', PARKING='parking',
            WAITING='waiting', CARRYING='carrying', DESPAWNING='despawning', FAILED='failed' }
-- GONE ≡ IDLE: depois de apagar, a FSM volta a IDLE e aceita npc.materialize de novo.

local ALIVE = { stopped=true, driving=true, parking=true, waiting=true, carrying=true, failed=true }
-- FAILED = entidade viva mas inutilizável (veículo destruído, ped morto, stuck definitivo).
-- Aceita apenas npc.dematerialize; outros comandos → rejected "invalid_state".

-- res() emite o result do comando corrente e zera ctx.cmd (um result por comando).
-- Nas ações, `ctx.cmd and res(...)` vira false quando não há comando; o executor ignora ações false.
local function res(ctx, status, detail, data)
  local id = ctx.cmd; ctx.cmd = nil
  return {'result', id, status, detail, data}
end
local M, T = {}, {}

T[S.IDLE] = {
  cmd_materialize = function(ctx, c) ctx.cmd = c.id
    return S.SPAWNING, { {'probe_spawn', c.anchor, c.relevant_citizenid} } end,
  cmd_dematerialize = function(ctx, c) ctx.cmd = c.id   -- já não existe: idempotente
    return S.IDLE, { res(ctx, 'ok', 'already_gone') } end,
  -- drive_to / wait_for_player em IDLE → rejected 'not_materialized' (ver M.step)
}
T[S.SPAWNING] = {
  spawned     = function(ctx, p) return S.STOPPED, { {'emit','materialized'}, res(ctx,'ok',nil,p) } end,
  probe_none  = function(ctx)    return S.IDLE,    { res(ctx,'failed','no_hidden_spawn') } end,
  spawn_error = function(ctx, e) return S.IDLE,    { {'delete_partial'}, res(ctx,'failed','spawn_error:'..e) } end,
}
T[S.STOPPED] = {
  cmd_drive_to = function(ctx, c) ctx.cmd, ctx.park = c.id, c.park
    local next = c.passenger_citizenid and S.CARRYING or S.DRIVING
    return next, { {'set_drive', {op='longrange', dest=c.destination, style=c.driving_style}}, {'emit','en_route'} } end,
  cmd_wait_for_player = function(ctx, c) ctx.cmd = c.id
    return S.WAITING, { {'unlock'}, {'start_timer', c.timeout_s} } end,
}
local function moving() return {
  near_destination = function(ctx)
    if ctx.park then return S.PARKING, { {'set_drive', {op='park'}} } end
    return S.STOPPED, { {'emit','arrived'}, res(ctx,'ok') } end,
  verdict_stuck = function(ctx, n)
    if n <= 3 then return nil, { {'recover', n}, {'emit','stuck','recover:'..n} } end  -- nil = mesmo estado
    return S.FAILED, { {'hazard'}, {'emit','stuck'}, res(ctx,'failed','stuck') } end,
  verdict_route_blocked    = function(ctx) return S.FAILED, { {'hazard'}, {'emit','stuck','route_blocked'},    res(ctx,'failed','route_blocked') } end,
  verdict_vehicle_disabled = function(ctx) return S.FAILED, { {'hazard'}, {'emit','stuck','vehicle_disabled'}, res(ctx,'failed','vehicle_disabled') } end,
} end
T[S.DRIVING]  = moving()
T[S.CARRYING] = moving()
T[S.CARRYING].player_left = function(ctx) return nil, { {'emit','player_left_vehicle'} } end
T[S.PARKING] = {
  parked       = function(ctx) return S.STOPPED, { {'hazard'}, {'emit','arrived'}, res(ctx,'ok') } end,
  park_timeout = function(ctx) return S.STOPPED, { {'hazard'}, {'emit','arrived','double_parked'}, res(ctx,'ok') } end,
}
T[S.WAITING] = {
  player_entered = function(ctx, seat) return S.STOPPED, { {'emit','player_entered_vehicle'}, res(ctx,'ok',nil,{entered=true, seat=seat}) } end,
  timer          = function(ctx)       return S.STOPPED, { res(ctx,'ok',nil,{entered=false}) } end,
}
T[S.DESPAWNING] = {
  hidden  = function(ctx) return S.IDLE, { {'delete'}, {'emit','dematerialized'}, res(ctx,'ok',nil,{hidden=true}) } end,
  timeout = function(ctx) return nil,    { {'delete_when_far'} } end,  -- depois emite 'hidden' com detail 'forced'
}

-- Eventos globais: valem em qualquer estado ALIVE (inclusive FAILED quando faz sentido).
local GLOBAL = {
  cmd_dematerialize = function(ctx, c, st)      -- cancela o comando em curso e limpa (resolve FAILED)
    local acts = {}
    if ctx.cmd then acts[#acts+1] = res(ctx,'failed','superseded') end
    ctx.cmd = c.id
    acts[#acts+1] = {'drive_away_until_hidden', c.mode, c.timeout_s}
    return S.DESPAWNING, acts end,
  vehicle_destroyed = function(ctx) return S.FAILED, { {'emit','vehicle_destroyed'}, ctx.cmd and res(ctx,'failed','vehicle_destroyed') } end,
  ped_dead          = function(ctx) return S.FAILED, { {'emit','ped_dead'},          ctx.cmd and res(ctx,'failed','ped_dead') } end,
  player_dropped    = function(ctx) return S.STOPPED,{ {'hazard'}, {'emit','player_unreachable','dropped'}, ctx.cmd and res(ctx,'failed','player_dropped') } end,
  orphaned          = function(ctx) return nil,      { {'emit','left_relevance'} } end,
  deadline          = function(ctx) return S.STOPPED,{ {'hazard'}, ctx.cmd and res(ctx,'failed','deadline') } end,
  idle_ttl          = function(ctx) return S.DESPAWNING, { {'drive_away_until_hidden','when_hidden',120}, {'mark','safety_ttl'} } end,
}

local function is_cmd(ev) return ev:sub(1,4) == 'cmd_' end

function M.step(state, ctx, event, arg)
  if is_cmd(event) and ctx.seen[arg.id] then return state, {} end            -- id repetido: no-op (já teve result)
  if is_cmd(event) then ctx.seen[arg.id] = true end
  local h = (T[state] or {})[event] or (ALIVE[state] and GLOBAL[event])
  if not h and is_cmd(event) and ALIVE[state] and state ~= S.FAILED and T[S.STOPPED][event] then
    -- comando físico novo no meio de outro: supersede o atual e reexecuta como se estivesse parado
    local acts = { res(ctx,'failed','superseded') }
    local ns, more = T[S.STOPPED][event](ctx, arg)
    for _, a in ipairs(more) do acts[#acts+1] = a end
    return ns, acts
  end
  if not h then
    if is_cmd(event) then
      local detail = (state == S.IDLE) and 'not_materialized' or 'invalid_state'
      return state, { {'result', arg.id, 'rejected', detail} }                -- nunca descarta comando sem result
    end
    return state, { {'log','ignored', state, event} }                         -- eventos físicos fora de contexto
  end
  local ns, acts = h(ctx, arg, state)
  return ns or state, acts
end
return M
```

Testes busted da FSM:
- toda sequência de comandos produz exatamente um `result` por `id` (gerador aleatório de sequências);
- `npc.drive_to` durante `DRIVING` resulta em `superseded` + novo destino;
- `npc.materialize` em estado vivo → `rejected invalid_state`;
- `npc.drive_to` em `IDLE` (após `bridge_restart`) → `rejected not_materialized`;
- `FAILED` + `npc.dematerialize` → `IDLE`;
- `CARRYING` é alcançado com `passenger_citizenid`;
- a escada de stuck termina em `FAILED`;
- `id` repetido é no-op.

## 4. Riscos

| Risco | Prob. | Mitigação |
|---|---|---|
| RPC de spawn (`CreatePed`/`SetPedIntoVehicle`) não executa | média | etapas com confirmação e timeout, 1 nova tentativa, alternativa por state bag, `spawn_error` com limpeza |
| Tarefa perdida em migração de posse | alta | `rev` em state bag + laço de reaplicação no dono; detector de stuck pega o resto |
| Entidade server-setter some com crash do dono ou apagada por cliente | média | `SetEntityOrphanMode(2)` + `entityRemoved` → `entity_lost`; **sem** `sv_protectServerEntities` (quebraria `qbx_busjob`/`qbx_police`/`qbx_garbagejob`) |
| Nós viários não carregados → sem candidatos | média | busca no cliente do jogador; âncora ≤ 350 m; `no_hidden_spawn` devolve ao motor |
| Jogador vê o "pop" (câmera livre, espelho) | baixa/média | 120 m mínimos + LOS + cone; teste manual |
| IA de direção boba | alta | perfil conservador, ability 1.0, escada de recuperação, salto só sem testemunha e reportado |
| Salto anti-stuck distorce o tempo de viagem | média | reporte com `jump.distance_m` para o motor contabilizar |
| Combustível nativo acaba em viagem longa | média | reaplicar `SetVehicleFuelLevel` a cada `rev`; teste 12 |
| `qbx_vehiclekeys` carjack/chaves em ped server-side | média | validar no teste 11; tratar como evento físico; não editar o recurso |
| `qbx_core` `initVehicle` apagar o motorista | alta se usar `qbx.spawnVehicle` | não usar `qbx.spawnVehicle` |
| Limite de 10–20 NPCs físicos (doc §16) | — | contador global; acima do limite `rejected "capacity"` |

## 5. Plano de teste manual (servidor de dev, 1–2 clientes)

Pré-requisito: motor com simulador de comandos (ou `curl` no motor) e `lw_debug 1` desenhando marcadores de âncora e candidatos.

1. **Materializar oculto**: jogador parado olhando a rua, âncora a 300 m atrás dele. As entidades devem aparecer fora da tela, sem pop ao girar a câmera. Repetir com a âncora à frente: espera-se um candidato atrás de obstáculo ou `no_hidden_spawn`. Medir quantas vezes cada etapa do spawn (§3.1) falha ou cai na alternativa.
2. **Dirigir até o jogador** (avenida, bairro, Sandy Shores), com `normal` e `careful`: medir o tempo, conferir que estaciona no acostamento com pisca-alerta e que `arrived` chega ao motor.
3. **Migração de posse**: o 2º jogador fica perto da rota e o 1º se afasta. O carro deve continuar dirigindo.
4. **Entrar**: porta destrancada sem sorteio; "Entrar como passageiro"; `player_entered_vehicle` com o banco certo. Timeout → `entered:false`.
5. **Levar** com `passenger_citizenid` (`CARRYING`). Sair no meio → `player_left_vehicle`.
6. **Stuck**: bloquear a rua. Sem testemunha, ver os degraus `recover:1..3`, com `jump{from,to,distance_m}` confirmado. Com testemunha, `failed stuck`. Destino em ilha/rota impossível → `route_blocked`.
7. **Destruído / ped morto**: explodir o carro → `vehicle_destroyed`; matar o motorista → `ped_dead`. Conferir o limiar de vida no servidor. Depois mandar `npc.dematerialize`: deve sair de `FAILED` e limpar.
8. **Desconectar** o jogador → `player_unreachable dropped`; o `dematerialize` só apaga fora de vista.
9. **Escopo**: o jogador teleporta 2 km → `left_relevance`; o `dematerialize` apaga na hora.
10. **Reiniciar a `lw_bridge`** com Carlos materializado → não sobra entidade; chega `dematerialized bridge_restart` com `task_id`/`command_id`; um `npc.drive_to` reentregue → `rejected not_materialized`.
11. **Carjack e chaves**: mirar arma no Carlos; tentar puxá-lo do carro; `/givekeys`.
12. **Combustível**: `Entity(veh).state.fuel` igual ao valor do comando. Numa viagem de 5+ min, medir `GetVehicleFuelLevel` no cliente dono e verificar se o carro chega a parar por falta de combustível.
13. **Recursos do Qbox intactos**: com a ponte ativa, rodar um ciclo de `qbx_busjob` (pegar e devolver o ônibus) para confirmar que nada mudou na deleção de veículos dos jobs.

Automatizado (busted/Docker): `fsm`, `spawnpick`, `health`, `style`. No motor (D1): o simulador de ponte reproduz as sequências acima.

## 6. Ajustes ao contrato (proposta — não aplicada a `docs/CONTRACT.md`)

1. **`npc.materialize`**:
   - `coords`/`heading` passam a ser a **âncora lógica**.
   - Novos campos: `relevant_citizenid` (obrigatório), `max_snap_m` (padrão 250) e `vehicle.condition?: { fuel_pct, engine_health, body_health }`.
   - Resultado `data`: `{ ped_net_id, vehicle_net_id?, coords, heading, snapped_m }`.
   - Falhas (`failed`): `no_hidden_spawn`, `spawn_error:<vehicle|ped|seat>`, `player_unreachable`.
   - Recusas (`rejected`): `capacity`, `plate_conflict`, `invalid_state` (cidadão já materializado).
2. **`npc.drive_to`**:
   - Novos campos: `passenger_citizenid?`, `park: bool` (padrão `true` quando há `target_citizenid`) e `timeout_s`. `target_citizenid` passa a significar "seguir a posição atual do jogador".
   - Resultado `data`: `{ coords, heading, parked: bool, distance_m }`.
   - `detail` de falha: `stuck`, `route_blocked`, `vehicle_disabled`, `vehicle_destroyed`, `ped_dead`, `player_dropped`, `superseded`, `deadline`.
   - Recusa: `not_materialized` / `invalid_state`.
3. **`npc.wait_for_player`**: novo campo `seats?: number[]` (padrão `[1,2,0]`). Resultado `{ entered, seat? }`; `entered:false` por timeout é `ok`. Recusa: `not_materialized` / `invalid_state`.
4. **`npc.dematerialize`**:
   - Novos campos: `mode: "when_hidden" | "now"` (padrão `when_hidden`), `timeout_s` (padrão 120) e `away_hint?: {x,y,z}`.
   - Aceito em qualquer estado com entidade viva (inclusive após falha). Se já não há entidade, `ok {detail:"already_gone"}`.
   - Resultado `data`: `{ coords, heading, hidden: bool, vehicle_condition?: { fuel_pct, engine_health, body_health } }`.
5. **Concorrência e result**:
   - No máximo **um comando físico ativo por `citizen_id`**. Um novo `npc.*` encerra o anterior com `failed {detail:"superseded"}`.
   - Todo comando recebe exatamente um resultado. Comando inválido no estado atual → `rejected` (`not_materialized`, `invalid_state`).
   - Comandos físicos são de longa duração: o resultado só sai no fim, e o progresso vai por `npc.entity.state`.
   - Não há comando `npc.abort`. Para cancelar, o motor envia outro comando (ex.: `npc.dematerialize`).
6. **`npc.entity.state`**:
   - Novo estado `left_relevance`.
   - `detail` padronizado: `recover:N`, `route_blocked`, `vehicle_disabled`, `double_parked`, `dropped`, `entity_lost`, `bridge_restart`, `safety_ttl`, `forced`.
   - Campos opcionais: `jump?: { from:{x,y,z}, to:{x,y,z}, distance_m }` (no salto anti-stuck), `speed_mps?`, `distance_remaining_m?`.
   - Novo campo **`state_seq`**: inteiro crescente por `citizen_id`, para ordenar os eventos; o motor ignora `state_seq` menor que o último. O nome evita conflito com o `seq` de comandos do §2.
   - `en_route` sai no máximo a cada `lw_position_interval_ms`.
   - `task_id` continua obrigatório; depois de reiniciar, a ponte o lê do state bag `lw:task_id`.
7. **Startup da ponte**: ao iniciar, a ponte apaga as entidades remanescentes e emite `dematerialized {detail:"bridge_restart"}` para cada cidadão. O motor trata isso como volta ao deslocamento abstrato e reemite os comandos se ainda precisar; os pendentes reentregues recebem `rejected not_materialized`.
8. **Convars novos da ponte** (`lw_npc_min_spawn_m`, `lw_npc_max_spawn_m`, `lw_npc_orphan_grace_ms`, `lw_npc_idle_ttl_s`, `lw_npc_max_physical`), listados como parâmetros físicos, não de negócio.

## 7. Consequências

- F2-08 implementa §3.1, §3.2, a desmaterialização de §3.3, `fsm`/`spawnpick` e os eventos. F2-09 implementa direção, estilos, estacionamento, espera, `health` e a escada de recuperação.
- O motor (C3/C4) precisa:
  - decidir o momento da materialização pela ETA e aceitar `snapped_m`;
  - tratar `no_hidden_spawn`, `left_relevance` e `bridge_restart` como volta ao deslocamento abstrato;
  - contabilizar `jump.distance_m`;
  - persistir `vehicle_condition`;
  - tratar `rejected not_materialized`.
- Nenhum recurso de terceiros é editado e nenhum convar global muda. Dependências: `ox_lib`, `ox_target`, `qbx_core` (export `CreateSessionId`), `qbx_vehiclekeys` (export `SetLockState`), `qbx_vehicles` (export `DoesPlayerVehiclePlateExist`) e o state bag `fuel` do `ox_fuel`.
