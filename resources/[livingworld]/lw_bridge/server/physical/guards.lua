-- Segurança a pé ao lado do governador (Task E; CONTRACT.md, capacidade guards): o que o laço da escolta
-- (server/physical/escort.lua) lê do mundo a cada 1 s e o que ele faz com as ações da máquina pura
-- (modules/physical/guard.lua). A ponte não decide quem é o governador: vem do motor (protect_citizenid).
--   * descer / seguir / voltar ao carro: intenção 'lw:drive' (ops exit, bodyguard, enter), aplicada pelo dono;
--   * plano B para sentar: 'lw:seat' (o mesmo do spawn);
--   * alguém a menos de 3 m do governador: reação guard_alert (camada de expressão, server/expression.lua);
--   * governador a mais de 30 m: "Governador, não se afaste." com legenda e boca pela mesma camada.
local Guard = require 'modules.physical.guard'
local Speech = require 'modules.talk.speech'
local Expression = require 'modules.talk.expression'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'

local M = {}

M.WARN_TEXT = 'Governador, não se afaste.'
M.INTRUDER_SCAN_M = 6.0

local function coords(ent)
    local c = GetEntityCoords(ent)
    return { x = c.x, y = c.y, z = c.z }
end

---Camada de expressão (PR 97). Indireção para os testes.
function M.express(ped_net, spec)
    return require('server.expression').express(ped_net, spec)
end

---Pessoa a pé mais perto do governador (viva, que não é ele nem NPC da ponte), até INTRUDER_SCAN_M.
---@return { key: string, dist: number, src?: integer }?
function M.nearest_intruder(gov_ped, gc)
    local best, best_d
    for _, ped in ipairs(GetAllPeds()) do
        if ped ~= gov_ped and DoesEntityExist(ped) and GetEntityHealth(ped) > 0
            and GetVehiclePedIsIn(ped, false) == 0 and Entity(ped).state['lw:drive'] == nil then
            local d = geo.dist(gc, coords(ped))
            if d <= M.INTRUDER_SCAN_M and (best_d == nil or d < best_d) then best, best_d = ped, d end
        end
    end
    if not best then return nil end
    local src = IsPedAPlayer(best) and NetworkGetEntityOwner(best) or nil
    if src then return { key = 'player:' .. src, dist = best_d, src = src } end
    return { key = 'ped:' .. NetworkGetNetworkIdFromEntity(best), dist = best_d }
end

---Leitura do mundo para Guard:step.
---@param want_intruder boolean só a pé (a varredura de peds custa)
function M.sense(C, entry, p, now, want_intruder)
    local s = { now = now, gov_present = false, gov_on_foot = false, guard_in_car = false, guard_on_foot = false }
    local ped_ok, veh_ok = Spawn.exists(entry.ped), Spawn.exists(entry.veh)
    if ped_ok then
        local v = GetVehiclePedIsIn(entry.ped, false)
        s.guard_on_foot = v == 0
        -- sentado em outro carro (o oficial, ao lado do governador): Guard nunca senta pelo servidor assim
        s.guard_in_other_vehicle = v ~= 0 and (not veh_ok or v ~= entry.veh)
        s.guard_in_car = veh_ok and GetPedInVehicleSeat(entry.veh, -1) == entry.ped
    end
    local src = C.get_source(p.protect_citizenid)
    local gped = src and GetPlayerPed(src) or 0
    if gped and gped ~= 0 and DoesEntityExist(gped) then
        s.gov_present, s.gov_src, s.gov_ped = true, src, gped
        s.gov_on_foot = GetVehiclePedIsIn(gped, false) == 0
        local gc = coords(gped)
        if veh_ok then s.gov_dist_car = geo.dist(gc, coords(entry.veh)) end
        if ped_ok then s.gov_dist_guard = geo.dist(gc, coords(entry.ped)) end
        if want_intruder and s.gov_on_foot then s.intruder = M.nearest_intruder(gped, gc) end
    end
    return s
end

local function ped_net(entry)
    return Spawn.exists(entry.ped) and NetworkGetNetworkIdFromEntity(entry.ped) or nil
end

---"Governador, não se afaste.": legenda para o governador e boca, rosto e gesto do segurança.
function M.warn(C, entry, s)
    if not s.gov_src then return end
    local name = C.name_of and C.name_of(entry.citizen_id) or nil
    local plan = Speech.plan({ text = M.WARN_TEXT, tone = 'neutro' }, name)
    local net = ped_net(entry)
    local expressed = net ~= nil and M.express(net, {
        tone = 'neutro', mood = 'serio', context = 'guarda', speech = plan.speech,
        target_src = s.gov_src, duration_ms = plan.total_ms + Expression.TAIL_MS, talking = true, captioned = 'target',
    }) or false
    TriggerClientEvent('lw_bridge:talk:say', s.gov_src, {
        ped_net_id = net, name = name, parts = plan.parts, speech = plan.speech, tone = 'neutro', context = 'guarda',
        mood = 'serio', expressed = expressed == true,
    })
end

---Alguém perto demais do governador: o segurança reage (guard_alert) olhando para a pessoa, se for jogador.
function M.alert(entry, intruder)
    local net = ped_net(entry)
    if not net then return end
    M.express(net, { kind = 'guard_alert', context = 'guarda', target_src = intruder and intruder.src or nil })
end

---Lado no cerco e porta (Guard.side_of), olhando os outros carros do comboio deste líder.
function M.side_of(C, entry, p)
    local guard_ahead = false
    for _, e in ipairs(C.convoy_of and C.convoy_of(p.leader_citizen_id) or {}) do
        if e ~= entry and e.convoy and e.convoy.position == 'ahead' and e.convoy.protect then guard_ahead = true end
    end
    return Guard.side_of(p.position, p.follow_citizen_id == p.leader_citizen_id, guard_ahead)
end

---O ped e o carro estão longe de jogadores e fora da vista de todos (o mesmo critério do apagamento)?
---Sem as sondas no contexto (testes antigos), vale como livre.
function M.unseen(C, entry)
    if not (C.nobody_near and C.visible_to_someone) then return true end
    for _, ent in ipairs({ entry.ped, entry.veh }) do
        if Spawn.exists(ent) then
            local pt = coords(ent)
            if not C.nobody_near(entry, pt) or C.visible_to_someone(entry, pt) then return false end
        end
    end
    return true
end

---Aplica as ações de Guard:step. true = voltou ao volante (o laço republica o comboio).
function M.apply(C, entry, p, actions, s)
    local back, deferred = false, false
    for _, a in ipairs(actions) do
        local k = a[1]
        if k == 'exit' then
            entry.on_foot = true -- o monitor não trata como "saiu do banco do motorista"
            C.set_drive(entry, { op = 'exit' })
        elseif k == 'bodyguard' and s.gov_ped then
            entry.on_foot = true
            local side, door = M.side_of(C, entry, p)
            local leader = C.entry_of and C.entry_of(p.leader_citizen_id) or nil
            C.set_drive(entry, {
                op = 'bodyguard', target = NetworkGetNetworkIdFromEntity(s.gov_ped),
                side = side,
                gov_cid = p.protect_citizenid, -- o cliente compara com o citizenid de lw:waiting do carro
                -- carro oficial (líder do comboio): um segurança só abre a porta dele (Guard.side_of)
                door_veh = (door and leader and Spawn.exists(leader.veh)) and NetworkGetNetworkIdFromEntity(leader.veh) or nil,
            })
        elseif k == 'enter' then
            entry.on_foot = true
            C.set_drive(entry, { op = 'enter' })
        elseif k == 'seat' and Spawn.exists(entry.ped) and Spawn.exists(entry.veh) then
            if M.unseen(C, entry) then
                Entity(entry.ped).state:set('lw:seat', { veh = NetworkGetNetworkIdFromEntity(entry.veh), seat = -1 }, true)
            else
                deferred = true -- alguém perto ou vendo: o salto para o banco espera (Guard:defer_seat)
            end
        elseif k == 'escort' then
            entry.on_foot = nil
            if Spawn.exists(entry.ped) and Entity(entry.ped).state['lw:seat'] ~= nil then
                Entity(entry.ped).state:set('lw:seat', nil, true)
            end
            back = true
        elseif k == 'warn' then
            M.warn(C, entry, s)
        elseif k == 'alert' then
            M.alert(entry, a.intruder)
        end
    end
    return back, deferred
end

---Um passo: lê, decide e aplica.
---@return boolean back voltou ao volante
function M.tick(C, entry, p, guard, now)
    local s = M.sense(C, entry, p, now, guard.state == Guard.S.ON_FOOT)
    local back, deferred = M.apply(C, entry, p, guard:step(s), s)
    if deferred then guard:defer_seat(now) end
    return back
end

return M
