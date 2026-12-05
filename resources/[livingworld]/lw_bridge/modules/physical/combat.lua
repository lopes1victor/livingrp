-- Briga no mundo, lado do cliente dono do ped (capacidade confront; ADR 0013 §4.7 e §7.2). Aplica o
-- state bag `lw:combat` que só o servidor escreve, uma vez por revisão e por dono: se a posse do ped
-- migra, o novo dono aplica de novo a partir do state bag (as tarefas são natives de cliente e se perdem
-- com o dono). As natives vêm injetadas (o cliente passa _G; os testes, falsas), como no guard.lua.
--
-- Nunca no jogador: aqui só há natives no ped do NPC (`npc`). Arma, inventário e vida do jogador ficam
-- de fora; o empurrão (SetPedToRagdoll) é feito pelo cliente do próprio jogador, no ped dele.
local M = {}

M.GROUP = 'LW_CONFRONT'
M.HATE = 5
-- CA_ALWAYS_FIGHT, CA_CAN_FIGHT_ARMED_PEDS_WHEN_NOT_ARMED, CA_DISABLE_FLEE_FROM_COMBAT
M.COMBAT_ATTRIBUTES = { 5, 46, 58 }
M.GESTURE = { dict = 'gestures@m@standing@casual', anim = 'gesture_damn', ms = 2500 }
M.SHOVE = { dict = 'reaction@shove', anim = 'shove_var_a', ms = 1200 }
M.SPEECH_PARAM = 'SPEECH_PARAMS_FORCE_SHOUTED'
-- O empurrão sai com o NPC colado no jogador (o servidor confere de novo, com folga).
M.SHOVE_REACH_M = 1.4
M.STEPS = { verbal = true, shove = true, brawl = true }

---O valor do state bag tem o formato que o servidor escreve? (o resto é ignorado)
function M.valid_bag(v)
    return type(v) == 'table' and type(v.scene_id) == 'string' and M.STEPS[v.step] == true
        and math.tointeger(v.target_net) ~= nil and math.tointeger(v.stop_hp) ~= nil and math.tointeger(v.rev) ~= nil
end

local Applier = {}
Applier.__index = Applier

---@param N table natives (o cliente passa _G)
function M.applier(N)
    return setmetatable({ N = N, scenes = {}, orig = {}, armed = {}, rel = nil }, Applier)
end

---Hash do relationship group LW_CONFRONT: ódio (5) com o grupo dos jogadores, nos dois sentidos.
function Applier:relationship()
    if self.rel then return self.rel end
    local N = self.N
    local _, hash = N.AddRelationshipGroup(M.GROUP)
    if not hash or hash == 0 then hash = N.GetHashKey(M.GROUP) end
    local player = N.GetHashKey('PLAYER')
    N.SetRelationshipBetweenGroups(M.HATE, hash, player)
    N.SetRelationshipBetweenGroups(M.HATE, player, hash)
    self.rel = hash
    return hash
end

local function distance(N, a, b)
    local ca, cb = N.GetEntityCoords(a), N.GetEntityCoords(b)
    local dx, dy, dz = ca.x - cb.x, ca.y - cb.y, ca.z - cb.z
    return math.sqrt(dx * dx + dy * dy + dz * dz)
end

---Começo do degrau (uma vez por revisão e por dono).
local function start(self, net, npc, target, st)
    local N = self.N
    N.SetBlockingOfNonTemporaryEvents(npc, true)
    if st.step == 'verbal' then
        N.TaskTurnPedToFaceEntity(npc, target, 1500)
        if st.speech then N.PlayPedAmbientSpeechNative(npc, st.speech, M.SPEECH_PARAM) end
        N.RequestAnimDict(M.GESTURE.dict)
        return 'gesture'
    elseif st.step == 'shove' then
        if st.speech then N.PlayPedAmbientSpeechNative(npc, st.speech, M.SPEECH_PARAM) end
        N.RequestAnimDict(M.SHOVE.dict)
        N.TaskGoToEntity(npc, target, -1, 1.0, 2.0, 1073741824, 0)
        return 'approach'
    end
    -- brawl: sem arma, sem fugir, ódio só do jogador (o grupo, a arma e a fuga voltam no fim; R7)
    if self.orig[net] == nil then
        local cur = N.GetPedRelationshipGroupHash(npc)
        if cur ~= self:relationship() then self.orig[net] = cur end
    end
    if self.armed[net] == nil then
        -- a arma principal do ped (policial da patrulha, segurança) e a munição dela, para devolver
        local w = N.GetBestPedWeapon(npc, false)
        self.armed[net] = (w and w ~= 0 and w ~= N.GetHashKey('WEAPON_UNARMED')) and { hash = w, ammo = N.GetAmmoInPedWeapon(npc, w) or 0 } or false
    end
    N.RemoveAllPedWeapons(npc, true)
    for _, a in ipairs(M.COMBAT_ATTRIBUTES) do N.SetPedCombatAttributes(npc, a, true) end
    N.SetPedFleeAttributes(npc, 0, false)
    N.SetPedRelationshipGroupHash(npc, self:relationship())
    N.TaskCombatPed(npc, target, 0, 16)
    return 'fighting'
end

---Um passo do dono do ped (a cada ~250 ms). Devolve 'shoved' quando o empurrão acabou de sair (o
---cliente avisa o servidor, que confere a distância e manda o ped do jogador cair no cliente dele).
---@param net integer net id do ped do NPC
---@param npc integer ped do NPC (este cliente é o dono)
---@param target integer ped do jogador alvo (0 = fora do escopo deste cliente)
---@param st table valor de lw:combat (já validado)
---@return string? event
function Applier:tick(net, npc, target, st)
    local N = self.N
    if target == 0 or not N.DoesEntityExist(target) then return nil end -- tenta de novo no próximo ciclo
    local s = self.scenes[net]
    if not s or s.rev ~= st.rev or s.scene_id ~= st.scene_id then
        s = { rev = st.rev, scene_id = st.scene_id, step = st.step }
        self.scenes[net] = s
        s.phase = start(self, net, npc, target, st)
        return nil
    end
    if s.phase == 'gesture' and N.HasAnimDictLoaded(M.GESTURE.dict) then
        N.TaskPlayAnim(npc, M.GESTURE.dict, M.GESTURE.anim, 8.0, -8.0, M.GESTURE.ms, 48, 0.0, false, false, false)
        s.phase = 'idle'
    elseif s.phase == 'approach' and distance(N, npc, target) <= M.SHOVE_REACH_M and N.HasAnimDictLoaded(M.SHOVE.dict) then
        N.TaskPlayAnim(npc, M.SHOVE.dict, M.SHOVE.anim, 8.0, -8.0, M.SHOVE.ms, 48, 0.0, false, false, false)
        s.phase = 'idle' -- um empurrão por degrau
        return 'shoved'
    end
    return nil
end

---Este cliente perdeu a posse do ped: o próximo dono aplica; se a posse voltar, aplica de novo.
function Applier:lost(net)
    self.scenes[net] = nil
end

---Fim da cena (o servidor apagou lw:combat, ou trocou de cena): para o combate e devolve o ped ao grupo
---de antes (sem o grupo guardado, um dono novo usa o civil padrão do sexo do ped).
---R1 da revisão do #133: só limpa as tarefas se o lw:drive vigente ainda é o da briga (ou não há
---nenhum). Um comando que chegou no meio do degrau (npc.dematerialize, drive_to) já gravou o dele, e o
---ClearPedTasks apagaria a tarefa nova, que só é reaplicada quando a revisão do lw:drive muda.
---R7: os atributos de combate 5/46/58 voltam a desligados (o padrão do ped da ponte; o jogo não tem
---leitura deles), a fuga volta a ligada e a arma principal guardada no começo é devolvida. Com a posse
---migrada no meio, o dono novo não tem a arma guardada: só a fuga e os atributos voltam.
---@param owner boolean este cliente é o dono do ped agora
---@param drive_op string? o op do lw:drive vigente do ped
function Applier:release(net, npc, owner, drive_op)
    local N = self.N
    local s = self.scenes[net]
    self.scenes[net] = nil
    local orig, armed = self.orig[net], self.armed[net]
    self.orig[net], self.armed[net] = nil, nil
    if not owner or not npc or npc == 0 or not N.DoesEntityExist(npc) then return end
    if drive_op == nil or drive_op == 'confront' then N.ClearPedTasks(npc) end
    if (s and s.step == 'brawl') or N.GetPedRelationshipGroupHash(npc) == self:relationship() then
        for _, a in ipairs(M.COMBAT_ATTRIBUTES) do N.SetPedCombatAttributes(npc, a, false) end
        N.SetPedFleeAttributes(npc, 0, true)
        if orig == nil or orig == 0 then
            orig = N.GetHashKey(N.IsPedMale(npc) and 'CIVMALE' or 'CIVFEMALE')
        end
        N.SetPedRelationshipGroupHash(npc, orig)
        if armed then N.GiveWeaponToPed(npc, armed.hash, armed.ammo, false, false) end
    end
end

return M
