-- lw_bridge (cliente): briga no mundo (capacidade confront; ADR 0013 §4.7, §6.1 e §7.2).
--  * Dono do ped do NPC: aplica o state bag lw:combat (só o servidor escreve) uma vez por revisão, pelo
--    handler do state bag, pela varredura a cada 2 s e de novo quando a posse do ped migra
--    (modules/physical/combat.lua). Avisa o empurrão; o servidor confere.
--  * Jogador alvo: cai no empurrão (SetPedToRagdoll no próprio ped, quando o servidor manda), relata os
--    golpes que levou e que deu, e manda ao servidor o atacante dos eventos do qbx_medical (last stand e
--    morte). A vida e a queda o servidor lê sozinho (ped replicado e o state bag isDead).
--  * Todos: a fala da cena (bark) em texto 3D por 4 s, perto do NPC.
-- Nada aqui mexe em arma ou inventário do jogador, nem edita recurso de terceiros.
local Combat = require 'modules.physical.combat'

local BAG = 'lw:combat'
local BARK_MS = 4000
local BARK_RANGE_M = 20.0

local applier = Combat.applier(_G)
local tracked = {} -- net id do ped -> true (com lw:combat)
local barks = {}   -- net id do ped -> { text, rev, until_ms }

local function entity_from_net(net)
    net = tonumber(net)
    if not net or not NetworkDoesEntityExistWithNetworkId(net) then return 0 end
    return NetworkGetEntityFromNetworkId(net)
end

local function bag_of(ped)
    if not ped or ped == 0 or not DoesEntityExist(ped) or not NetworkGetEntityIsNetworked(ped) then return nil end
    local st = Entity(ped).state[BAG]
    return Combat.valid_bag(st) and st or nil
end

AddStateBagChangeHandler(BAG, nil, function(bag, _, value)
    local net = tonumber(bag:match('^entity:(%d+)$'))
    if not net then return end
    if Combat.valid_bag(value) then
        tracked[net] = true
        if value.bark and (not barks[net] or barks[net].rev ~= value.rev) then
            barks[net] = { text = value.bark, rev = value.rev, until_ms = GetGameTimer() + BARK_MS }
        end
        return
    end
    -- fim da cena (ou valor que não é do servidor; ele reafirma): o dono para e devolve o grupo
    barks[net] = nil
    if tracked[net] then
        tracked[net] = nil
        local npc = entity_from_net(net)
        -- R1: o comando seguinte já pode ter gravado o lw:drive dele; a limpeza não apaga a tarefa nova
        local drive = npc ~= 0 and DoesEntityExist(npc) and Entity(npc).state['lw:drive'] or nil
        applier:release(net, npc, npc ~= 0 and NetworkGetEntityOwner(npc) == PlayerId(), type(drive) == 'table' and drive.op or nil)
    end
end)

CreateThread(function()
    local last_scan = 0
    while true do
        Wait(next(tracked) and 250 or 1000)
        local now = GetGameTimer()
        -- peds que entraram no escopo sem disparar o handler
        if now - last_scan >= 2000 then
            last_scan = now
            for _, ped in ipairs(GetGamePool('CPed')) do
                if bag_of(ped) then tracked[NetworkGetNetworkIdFromEntity(ped)] = true end
            end
        end
        for net in pairs(tracked) do
            local npc = entity_from_net(net)
            if npc == 0 or not DoesEntityExist(npc) then
                tracked[net] = nil
                applier:lost(net)
            elseif NetworkGetEntityOwner(npc) == PlayerId() then
                local st = bag_of(npc)
                if st and applier:tick(net, npc, entity_from_net(st.target_net), st) == 'shoved' then
                    TriggerServerEvent('lw_bridge:confront:shoved', net)
                end
            else
                applier:lost(net) -- outro dono aplica; se a posse voltar, aplica de novo
            end
        end
    end
end)

---------------------------------------------------------------------------
-- Fala da cena (texto já aprovado pelo motor e conferido pela ponte: sem marcação do GTA)
---------------------------------------------------------------------------
local function draw_text3d(x, y, z, text)
    SetDrawOrigin(x, y, z, 0)
    SetTextScale(0.35, 0.35)
    SetTextFont(4)
    SetTextCentre(true)
    SetTextOutline()
    SetTextColour(255, 255, 255, 215)
    BeginTextCommandDisplayText('STRING')
    AddTextComponentSubstringPlayerName(text)
    EndTextCommandDisplayText(0.0, 0.0)
    ClearDrawOrigin()
end

CreateThread(function()
    while true do
        if next(barks) then
            local now = GetGameTimer()
            local me = GetEntityCoords(cache.ped)
            for net, b in pairs(barks) do
                local npc = entity_from_net(net)
                if now > b.until_ms or npc == 0 or not DoesEntityExist(npc) then
                    barks[net] = nil
                else
                    local c = GetEntityCoords(npc)
                    if #(c - me) <= BARK_RANGE_M then draw_text3d(c.x, c.y, c.z + 1.05, b.text) end
                end
            end
            Wait(0)
        else
            Wait(500)
        end
    end
end)

---------------------------------------------------------------------------
-- Jogador alvo
---------------------------------------------------------------------------
-- Empurrão: o servidor conferiu a distância; o ped deste jogador cai aqui, no cliente dele.
RegisterNetEvent('lw_bridge:confront:ragdoll', function(net)
    local st = bag_of(entity_from_net(net))
    if not st or st.step ~= 'shove' or st.target_net ~= NetworkGetNetworkIdFromEntity(cache.ped) then return end
    SetPedToRagdoll(cache.ped, 1500, 2000, 0, false, false, false)
end)

-- Golpes: o NPC em cena bateu neste jogador ('npc'), ou o jogador alvo bateu no NPC ('target'; relata o
-- próprio jogador ou o dono do ped do NPC). O servidor confere quem manda, a distância e o ritmo.
AddEventHandler('gameEventTriggered', function(name, args)
    if name ~= 'CEventNetworkEntityDamage' or type(args) ~= 'table' then return end
    local victim, attacker = args[1], args[2]
    if not victim or not attacker or victim == 0 or attacker == 0 then return end
    local my_net = NetworkGetNetworkIdFromEntity(cache.ped)
    if victim == cache.ped then
        local st = bag_of(attacker)
        if st and st.target_net == my_net then
            TriggerServerEvent('lw_bridge:confront:hit', NetworkGetNetworkIdFromEntity(attacker), 'npc')
        end
        return
    end
    local st = bag_of(victim)
    if st and attacker == entity_from_net(st.target_net)
        and (attacker == cache.ped or NetworkGetEntityOwner(victim) == PlayerId()) then
        TriggerServerEvent('lw_bridge:confront:hit', NetworkGetNetworkIdFromEntity(victim), 'target')
    end
end)

-- Atacante do qbx_medical (só escuta): entidade -> net id. O servidor só aceita um ped da ponte em cena
-- contra este jogador (ou até 10 s depois) e junta à transição do state bag deathState.
local function report_down(state, attacker, weapon)
    local net
    if attacker and attacker ~= 0 and DoesEntityExist(attacker) and IsEntityAPed(attacker)
        and NetworkGetEntityIsNetworked(attacker) then
        net = NetworkGetNetworkIdFromEntity(attacker)
    end
    TriggerServerEvent('lw_bridge:confront:downed', state, net, tonumber(weapon))
end

AddEventHandler('qbx_medical:client:onPlayerLaststand', function(attacker, weapon) report_down('last_stand', attacker, weapon) end)
AddEventHandler('qbx_medical:client:onPlayerDied', function(attacker, weapon) report_down('dead', attacker, weapon) end)

---------------------------------------------------------------------------
-- Testemunhas: linha de visão de um NPC da ponte (de quem este cliente é dono) para o NPC em cena
---------------------------------------------------------------------------
lib.callback.register('lw_bridge:confront:los', function(observer_net, npc_net)
    local o, n = entity_from_net(observer_net), entity_from_net(npc_net)
    if o == 0 or n == 0 or not DoesEntityExist(o) or not DoesEntityExist(n) then return false end
    if NetworkGetEntityOwner(o) ~= PlayerId() then return false end
    return HasEntityClearLosToEntity(o, n, 17) and true or false
end)
