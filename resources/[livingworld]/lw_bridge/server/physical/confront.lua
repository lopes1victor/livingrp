-- Briga no mundo (capacidade confront; ADR 0013 §4.7, §6.1 e §7, docs/CONTRACT.md): o comando
-- npc.confront, os eventos npc.combat, npc.perceived (witnessed_act) e player.health_state, e o state bag
-- lw:combat (só o servidor escreve). A ponte só executa e reporta: o degrau, o alvo e o que vem depois
-- são do motor.
--
-- npc.confront, por degrau:
--   * verbal: o NPC vira para o jogador, gesticula e fala (bark); ~4 s.
--   * shove:  o NPC vai até o jogador e empurra; o cliente do jogador derruba o próprio ped. O empurrão
--             conta como um golpe do NPC (hits_dealt 1). Sem empurrão até o timeout_s, termina sem contato.
--   * brawl:  briga sem arma até o freio (vida do ped do jogador <= stop_hp; armadura não conta), a queda
--             (`isDead` do qbx_medical), o NPC machucado, o alvo longe ou o timeout_s.
-- Resultado `ok { outcome, hits_dealt, hits_taken, first_hit_by, npc_health }`.
--
-- Modelo de ameaça (B2 da revisão do #133; ADR 0013 §12.3): o servidor confere o REMETENTE de cada relato,
-- a DISTÂNCIA (4 m) e o RITMO (um relato por lado a cada 750 ms, 3 golpes por relato; um downed por
-- jogador a cada 500 ms). A vida do ped do jogador é a replicada pelo cliente dono, o deathState do
-- qbx_medical é escrito pelo cliente do jogador e os golpes são relatados por clientes, que podem omitir
-- os seus: tudo isso tem a autoridade do cliente, como no resto do Qbox. A queda só é atribuída ao NPC
-- de cena com empurrão ou briga em que o NPC bateu, com ele a até 4 m no relato (B1).
--
-- player.health_state: ponto único de emissão (modules/physical/downstate.lua). Escuta o state bag
-- qbx_medical:deathState, o qbx_medical:server:playerRespawned e o atacante que o cliente do jogador manda
-- (onPlayerLaststand/onPlayerDied). Nada do qbx_medical, do qbx_ambulancejob ou do inventário é editado.
--
-- Convars: lw_agr_enabled (padrão true; desligada responde rejected aggression_disabled e limpa
-- lw:combat) e lw_agr_speech_codes (lista fechada de falas ambientes, vírgulas).
local Confront = require 'modules.physical.confront'
local DownState = require 'modules.physical.downstate'
local geo = require 'modules.physical.geo'
local Time = require 'modules.time'
local Spawn = require 'server.physical.spawn'

local M = {}

M.BAG = 'lw:combat'
M.VERBAL_MS = 4000
M.SHOVE_SETTLE_MS = 1500 -- depois do empurrão, o tempo de o jogador cair
M.TICK_MS = 250
M.CHECK_MS = 1000        -- reafirma lw:combat e confere o alvo online
M.RECENT_MS = 10000      -- o NPC ainda é o atacante até 10 s depois da cena (ADR 0013 §6.1)
M.SHOVE_MAX_M = 3.0
M.HIT_MAX_M = 4.0
M.HIT_REPORT_MS = 750
M.WITNESS_M = 40.0
M.WITNESS_MAX = 8
M.LOS_TIMEOUT_MS = 1500
M.SCENE_KEEP_MS = 3600000

local deps = {}
local scenes = {}  -- citizen_id do NPC -> cena do comando em curso
local recent = {}  -- citizen_id do NPC -> { ped_net, target_src, ended_ms }
local per_scene = {} -- scene_id -> { seen = { [observer] = true }, gate, at } (vale entre os degraus)
local expected = {} -- net id do ped -> valor de lw:combat gravado pelo servidor
local speech_codes = Confront.parse_speech_codes('')
local tracker = DownState.new()
local UNARMED = 0
local last_downed = {} -- src -> GetGameTimer() do último lw_bridge:confront:downed aceito (R6)
M.DOWNED_MIN_MS = 500

local function log(level, msg)
    if deps.log then deps.log(level, '[briga] ' .. msg) end
end

local function pos(e)
    local c = GetEntityCoords(e)
    return { x = c.x, y = c.y, z = c.z }
end

local function round3(c)
    return { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) }
end

local function player_ped(src)
    local ped = src and GetPlayerPed(src)
    if not ped or ped == 0 or not DoesEntityExist(ped) then return nil end
    return ped
end

---lw_agr_enabled (lida a cada comando e a cada passo: desligar no meio encerra a cena).
function M.enabled()
    local v = tostring(GetConvar('lw_agr_enabled', 'true')):lower()
    return v ~= 'false' and v ~= '0' and v ~= 'off'
end

local function scene_state(scene_id, now)
    local s = per_scene[scene_id]
    if not s then
        s = { seen = {}, gate = Confront.combat_gate() }
        per_scene[scene_id] = s
    end
    s.at = now
    return s
end

---------------------------------------------------------------------------
-- State bag lw:combat (só o servidor escreve; o cliente dono aplica e reaplica)
---------------------------------------------------------------------------
local function write_bag(ped, value)
    local net = NetworkGetNetworkIdFromEntity(ped)
    expected[net] = value
    Entity(ped).state:set(M.BAG, value, true)
end

---Mudança de lw:combat: o que não foi o servidor que escreveu volta ao valor dele (AGR-TB3).
function M.on_bag_change(bag_name, value)
    local net = math.tointeger(tonumber(tostring(bag_name):match('^entity:(%d+)$')))
    if not net then return end
    if Confront.same_bag(value, expected[net]) then return end
    local ent = NetworkGetEntityFromNetworkId(net)
    if not ent or ent == 0 or not DoesEntityExist(ent) then return end
    log('warn', ('lw:combat escrito fora do servidor no ped %d: valor do servidor reafirmado'):format(net))
    -- dentro do handler o valor novo ainda não foi aplicado: reafirma no próximo tick
    SetTimeout(0, function()
        if DoesEntityExist(ent) then Entity(ent).state:set(M.BAG, expected[net], true) end
    end)
end

local function reassert(sc)
    if not Spawn.exists(sc.ped) then return end
    local cur = Entity(sc.ped).state[M.BAG]
    if not Confront.same_bag(cur, expected[sc.ped_net]) then
        Entity(sc.ped).state:set(M.BAG, expected[sc.ped_net], true)
    end
end

---Limpa todos os lw:combat (lw_agr_enabled desligada). A cena em curso fecha no próximo passo.
function M.clear_all()
    for _, sc in pairs(scenes) do
        if Spawn.exists(sc.ped) then write_bag(sc.ped, nil) end
    end
end

---------------------------------------------------------------------------
-- Eventos para o motor
---------------------------------------------------------------------------
local function combat_event(sc, kind, by, weapon, now)
    if not scene_state(sc.p.scene_id, now).gate:allow(kind, now) then return end
    local c = Spawn.exists(sc.ped) and pos(sc.ped) or sc.entry.last_coords or { x = 0.0, y = 0.0, z = 0.0 }
    deps.emit('npc.combat', {
        citizen_id = sc.cid, task_id = sc.p.task_id, scene_id = sc.p.scene_id,
        kind = kind, by = by, weapon_code = weapon, coords = round3(c), at = Time.iso_utc(),
    })
end

---Testemunhas: cidadãos materializados a até 40 m do NPC com linha de visão para ele (medida pelo cliente
---dono de cada um), uma vez por observador e por cena. Só o witnessed_act: o resto do npc.perceived é da
---polícia física (ADR 0009).
local function witnesses(C, sc)
    if not Spawn.exists(sc.ped) then return end
    local now = GetGameTimer()
    local st = scene_state(sc.p.scene_id, now)
    local at = pos(sc.ped)
    local bucket = sc.entry.bucket or 0
    local cands = {}
    for cid, e in pairs(C.entries()) do
        -- R3: só quem está no mesmo routing bucket da cena
        if cid ~= sc.cid and not st.seen[cid] and e.ped and Spawn.exists(e.ped) and (e.bucket or 0) == bucket then
            local d = geo.dist(pos(e.ped), at)
            if d <= M.WITNESS_M then cands[#cands + 1] = { cid = cid, ped = e.ped, d = d } end
        end
    end
    table.sort(cands, function(a, b) return a.d < b.d end)
    for i = 1, math.min(#cands, M.WITNESS_MAX) do
        local w = cands[i]
        local owner = NetworkGetEntityOwner(w.ped)
        if owner and owner > 0 then
            local los = C.client_call('lw_bridge:confront:los', owner, M.LOS_TIMEOUT_MS,
                NetworkGetNetworkIdFromEntity(w.ped), sc.ped_net)
            if C.stale(sc.job) then return end
            if los == true and not st.seen[w.cid] then
                st.seen[w.cid] = true
                deps.emit('npc.perceived', {
                    observer_citizen_id = w.cid, subject_citizen_id = sc.cid, kind = 'witnessed_act',
                    scene_id = sc.p.scene_id, coords = round3(at), at = Time.iso_utc(),
                })
            end
        end
    end
end

---R2 da revisão do #133: a procura (até 8 client_call de 1,5 s) roda numa thread própria, sem travar o
---juiz nem o freio do stop_hp. Uma por vez por cena; o laço segue.
---@return boolean started false quando a procura anterior ainda roda (R8: a vez não é gasta)
local function witnesses_async(C, sc)
    if sc.scanning then return false end
    sc.scanning = true
    CreateThread(function()
        local ok, err = pcall(witnesses, C, sc)
        sc.scanning = false
        if not ok then log('warn', 'testemunhas: ' .. tostring(err)) end
    end)
    return true
end

---------------------------------------------------------------------------
-- npc.confront
---------------------------------------------------------------------------
---Validação do payload (dispatcher). Com lw_agr_enabled desligada: rejected aggression_disabled.
function M.validate(payload)
    if not M.enabled() then
        M.clear_all()
        return nil, 'aggression_disabled'
    end
    return Confront.validate(payload, { speech_codes = speech_codes })
end

---Conferências antes de aceitar (o comando anterior segue se esta falhar): NPC a pé, alvo online no
---mesmo bucket e a até max_distance_m.
---@return integer? src, string? detail
function M.precheck(C, entry, p)
    if not Spawn.exists(entry.ped) then return nil, 'not_materialized' end
    if GetVehiclePedIsIn(entry.ped, false) ~= 0 then return nil, 'in_vehicle' end
    local src = C.get_source(p.target_citizenid)
    local tped = player_ped(src)
    if not tped then return nil, 'target_not_found' end
    if GetPlayerRoutingBucket(src) ~= (entry.bucket or 0) then return nil, 'target_not_found' end
    if geo.dist(pos(entry.ped), pos(tped)) > p.max_distance_m then return nil, 'too_far' end
    return src
end

local function observe(sc, now)
    local obs = { now_ms = now }
    local npc_ok = Spawn.exists(sc.ped)
    -- ped que já nasceu fraco não vira npc_hurt na hora: só conta o que ele perdeu na cena
    if npc_ok and sc.npc_hp0 > Confront.NPC_HURT_HP then obs.npc_health = GetEntityHealth(sc.ped) end
    if sc.gone then return obs end
    local tped = player_ped(sc.src)
    if tped then
        obs.health = GetEntityHealth(tped)
        obs.dead = Player(sc.src).state.isDead == true
        if npc_ok then obs.dist = geo.dist(pos(sc.ped), pos(tped)) end
    end
    return obs
end

local function conclude(C, sc, outcome)
    local now = GetGameTimer()
    if outcome == 'target_down' then
        combat_event(sc, 'target_down', sc.tally.dealt > 0 and 'npc' or 'other', 'unarmed', now)
    elseif sc.p.step ~= 'verbal' then
        combat_event(sc, 'disengaged', 'npc', 'unarmed', now)
    end
    C.apply_event(sc.entry, 'confront_done')
    local data = {
        outcome = outcome,
        hits_dealt = sc.tally.dealt,
        hits_taken = sc.tally.taken,
        first_hit_by = sc.tally.first, -- ausente = null (contrato)
    }
    if Spawn.exists(sc.ped) then data.npc_health = math.max(0, math.floor(GetEntityHealth(sc.ped))) end
    C.finish(sc.entry, sc.job, 'ok', nil, data)
end

local function loop(C, sc)
    local p, entry, job = sc.p, sc.entry, sc.job
    local tped = player_ped(sc.src)
    if not tped then return conclude(C, sc, 'target_left') end
    sc.target_net = NetworkGetNetworkIdFromEntity(tped)
    write_bag(sc.ped, Confront.bag(p, sc.target_net, sc.rev))
    C.set_drive(entry, { op = 'confront' })
    local step_end = p.step == 'verbal' and sc.started + M.VERBAL_MS or nil
    local last_check, scans = -math.huge, 0
    while not C.stale(job) do
        local now = GetGameTimer()
        if not M.enabled() then
            C.apply_event(entry, 'confront_done')
            return C.finish(entry, job, 'failed', 'aggression_disabled')
        end
        if now - last_check >= M.CHECK_MS then
            last_check = now
            reassert(sc)
            if C.get_source(p.target_citizenid) ~= sc.src then sc.gone = true end
            -- R3: o alvo entrou noutro routing bucket (apartamento, shell): saiu da cena (target_left)
            if not sc.gone and GetPlayerRoutingBucket(sc.src) ~= (entry.bucket or 0) then sc.gone = true end
        end
        -- testemunhas: um segundo depois do começo do degrau e de novo no primeiro contato
        -- R8: a vez só conta quando a procura sai; com a anterior ainda rodando, tenta na próxima volta
        if ((scans == 0 and now - sc.started >= 1000) or (scans == 1 and sc.contact)) and witnesses_async(C, sc) then
            scans = scans + 1
        end
        local outcome = Confront.judge(observe(sc, now), p, sc.started)
        if not outcome and sc.shoved_at and now - sc.shoved_at >= M.SHOVE_SETTLE_MS then outcome = 'done' end
        if not outcome and step_end and now >= step_end then outcome = 'done' end
        if outcome then return conclude(C, sc, outcome) end
        Wait(M.TICK_MS)
    end
end

local function close(sc)
    local now = GetGameTimer()
    if scenes[sc.cid] == sc then scenes[sc.cid] = nil end
    recent[sc.cid] = { ped_net = sc.ped_net, ped = sc.ped, target_src = sc.src, ended_ms = now, step = sc.p.step, dealt = sc.tally.dealt }
    local cur = expected[sc.ped_net]
    if type(cur) == 'table' and cur.rev == sc.rev and cur.scene_id == sc.p.scene_id then
        -- o cliente dono vê lw:combat sumir: ClearPedTasks e o grupo de antes
        if Spawn.exists(sc.ped) then write_bag(sc.ped, nil) else expected[sc.ped_net] = nil end
    end
    for id, s in pairs(per_scene) do
        if now - (s.at or now) > M.SCENE_KEEP_MS then per_scene[id] = nil end
    end
end

---Executa um degrau (thread do orquestrador). p.target_src vem do precheck.
function M.run(C, entry, job, p)
    entry.combat_rev = (entry.combat_rev or 0) + 1
    local sc = {
        entry = entry, job = job, p = p, cid = entry.citizen_id, src = p.target_src,
        ped = entry.ped, ped_net = NetworkGetNetworkIdFromEntity(entry.ped), rev = entry.combat_rev,
        tally = Confront.tally(), started = GetGameTimer(), last_report = {},
        npc_hp0 = math.floor(GetEntityHealth(entry.ped)),
    }
    -- o playerDropped do alvo não falha a briga com player_dropped: o juiz vê o alvo sumir (target_left)
    entry.target_src = nil
    -- com carro, o NPC está fora dele: o monitor não trata como "saiu do carro"
    if entry.has_vehicle then entry.on_foot = true end
    scenes[sc.cid] = sc
    local ok, err = pcall(loop, C, sc)
    close(sc)
    if not ok then error(err, 0) end
end

---------------------------------------------------------------------------
-- Relatos dos clientes (conferidos aqui)
---------------------------------------------------------------------------
local function scene_by_net(net)
    net = math.tointeger(tonumber(net))
    if not net then return nil end
    for _, sc in pairs(scenes) do
        if sc.ped_net == net and not sc.job.done then return sc end
    end
    return nil
end

local function close_enough(sc, max_m)
    local tped = player_ped(sc.src)
    if tped == nil or not Spawn.exists(sc.ped) then return false end
    if GetPlayerRoutingBucket(sc.src) ~= (sc.entry.bucket or 0) then return false end -- R3
    return geo.dist(pos(sc.ped), pos(tped)) <= max_m
end

---O dono do ped do NPC avisa que o empurrão saiu: conta como golpe e o ped do jogador cai no cliente dele.
function M.on_shoved(src, net)
    local sc = scene_by_net(net)
    if not sc or sc.p.step ~= 'shove' or sc.shoved_at then return end
    if NetworkGetEntityOwner(sc.ped) ~= src or not close_enough(sc, M.SHOVE_MAX_M) then return end
    local now = GetGameTimer()
    sc.shoved_at, sc.contact = now, true
    sc.tally:hit('npc', 1)
    TriggerClientEvent('lw_bridge:confront:ragdoll', sc.src, sc.ped_net)
    combat_event(sc, 'hit_dealt', 'npc', 'unarmed', now)
end

---Golpe: side 'npc' = o NPC bateu no jogador (só o cliente do jogador relata, só na briga); side 'target'
---= o jogador bateu no NPC (relata o dono do ped do NPC ou o próprio jogador, em qualquer degrau).
function M.on_hit(src, net, side)
    local sc = scene_by_net(net)
    if not sc or (side ~= 'npc' and side ~= 'target') then return end
    if side == 'npc' then
        if src ~= sc.src or sc.p.step ~= 'brawl' then return end
    elseif src ~= sc.src and src ~= NetworkGetEntityOwner(sc.ped) then
        return
    end
    local now = GetGameTimer()
    if now - (sc.last_report[side] or -math.huge) < M.HIT_REPORT_MS then return end
    if not close_enough(sc, M.HIT_MAX_M) then return end
    sc.last_report[side], sc.contact = now, true
    sc.tally:hit(side, 1)
    if side == 'npc' then
        combat_event(sc, 'hit_dealt', 'npc', 'unarmed', now)
    else
        local w = Confront.weapon_code(GetSelectedPedWeapon(player_ped(sc.src)), UNARMED)
        combat_event(sc, 'hit_taken', 'target', w, now)
    end
end

---------------------------------------------------------------------------
-- player.health_state (ADR 0013 §6.1)
---------------------------------------------------------------------------
---B1 da revisão do #133: a queda só é do NPC numa cena com contato físico (empurrão ou briga) em que ele
---bateu, com o ped dele a até 4 m do jogador no momento do relato.
local function attributable(ped, src, step, dealt)
    if step ~= 'shove' and step ~= 'brawl' then return false end
    if (dealt or 0) <= 0 then return false end
    local tped = player_ped(src)
    if tped == nil or not Spawn.exists(ped) then return false end
    return geo.dist(pos(ped), pos(tped)) <= M.HIT_MAX_M
end

---citizen_id do NPC atacante: um ped da ponte numa cena npc.confront contra este jogador, em curso ou
---encerrada há até 10 s, com contato (attributable). Qualquer outro ped (do GTA, da ponte fora de cena,
---de cena só de fala, sem golpe do NPC ou longe) = nil.
function M.attacker_for(src, net, now)
    net = math.tointeger(tonumber(net))
    if not net then return nil end
    for cid, sc in pairs(scenes) do
        if sc.ped_net == net and sc.src == src then
            return attributable(sc.ped, src, sc.p.step, sc.tally.dealt) and cid or nil
        end
    end
    for cid, r in pairs(recent) do
        if r.ped_net == net and r.target_src == src and now - r.ended_ms <= M.RECENT_MS then
            return attributable(r.ped, src, r.step, r.dealt) and cid or nil
        end
    end
    return nil
end

local function player_pos(src)
    local ped = player_ped(src)
    return ped and pos(ped) or nil
end

function M.flush()
    for _, tr in ipairs(tracker:flush(GetGameTimer())) do
        tr.coords = round3(tr.coords or { x = 0.0, y = 0.0, z = 0.0 })
        deps.emit('player.health_state', DownState.payload(tr, Time.iso_utc(tr.wall_ms // 1000)))
    end
end

function M.on_death_state(src, value)
    src = math.tointeger(tonumber(src))
    local cid = src and src > 0 and deps.get_citizenid(src)
    local state = DownState.state_of(value)
    if not cid or not state then return end
    -- R5: com a agressão desligada nada sai; o estado fica como base para religar sem transição falsa
    if not M.enabled() then return tracker:base(cid, state) end
    if tracker:on_state(cid, state, GetGameTimer(), os.time() * 1000, player_pos(src)) then M.flush() end
end

---O atacante que o cliente do jogador manda. R6: na v1 o NPC briga sem arma, então o weapon_code do
---atacante é sempre `unarmed` (o valor do cliente é ignorado), e um relato por jogador a cada 500 ms.
function M.on_downed(src, state, net, _weapon)
    if not M.enabled() then return end
    if state ~= 'last_stand' and state ~= 'dead' then return end
    local cid = deps.get_citizenid(src)
    if not cid then return end
    local now = GetGameTimer()
    if now - (last_downed[src] or -math.huge) < M.DOWNED_MIN_MS then return end
    last_downed[src] = now
    local attacker = M.attacker_for(src, net, now)
    tracker:on_attacker(cid, state, attacker, attacker and 'unarmed' or nil, now)
    M.flush()
end

function M.on_respawned(src)
    src = math.tointeger(tonumber(src))
    local cid = src and deps.get_citizenid(src)
    if not cid then return end
    if not M.enabled() then return tracker:base(cid, 'respawned') end
    local fee = GetResourceState('qbx_ambulancejob') == 'started' and 'qbx_ambulancejob' or nil
    if tracker:on_respawned(cid, GetGameTimer(), os.time() * 1000, player_pos(src), fee) then M.flush() end
end

---------------------------------------------------------------------------
-- Início
---------------------------------------------------------------------------
---R5 e B3 da revisão do #133: quando a ponte passa a conhecer o jogador (o player.loaded do login, ou a
---ressincronização de quem já estava dentro depois de um restart da ponte), a base é o valor atual do
---deathState. A próxima mudança é uma transição real; quem entra já morto não gera `dead`. Antes disso
---o get_citizenid ainda não resolve o jogador, então semear no start não alcança ninguém.
function M.on_player_known(src)
    src = math.tointeger(tonumber(src))
    local cid = src and deps and deps.get_citizenid(src)
    local state = cid and DownState.state_of(Player(src).state['qbx_medical:deathState'])
    if state then tracker:seed(cid, state) end
end

---@param d { emit: function, log: function, store: table, get_citizenid: fun(src: integer): string? }
function M.start(d)
    deps = d
    speech_codes = Confront.parse_speech_codes(GetConvar('lw_agr_speech_codes', ''))
    UNARMED = GetHashKey('WEAPON_UNARMED')
    tracker = DownState.new({ store = d.store })
    scenes, recent, per_scene, expected, last_downed = {}, {}, {}, {}, {}

    AddStateBagChangeHandler(M.BAG, nil, function(bag_name, _, value) M.on_bag_change(bag_name, value) end)
    RegisterNetEvent('lw_bridge:confront:shoved', function(net) M.on_shoved(tonumber(source), net) end)
    RegisterNetEvent('lw_bridge:confront:hit', function(net, side) M.on_hit(tonumber(source), net, side) end)
    RegisterNetEvent('lw_bridge:confront:downed', function(state, net, weapon)
        M.on_downed(tonumber(source), state, net, weapon)
    end)
    -- qbx_medical: só escuta (state bag, evento de servidor); nada é editado
    AddStateBagChangeHandler('qbx_medical:deathState', nil, function(bag_name, _, value)
        M.on_death_state(GetPlayerFromStateBagName(bag_name), value)
    end)
    AddEventHandler('qbx_medical:server:playerRespawned', function(src) M.on_respawned(src) end)
    CreateThread(function()
        while true do
            Wait(M.TICK_MS)
            M.flush()
        end
    end)
    log('info', ('capacidade confront: lw_agr_enabled=%s'):format(tostring(M.enabled())))
end

return M
