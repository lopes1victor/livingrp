-- Segurança a pé ao lado do governador (Task E; CONTRACT.md, capacidade guards). Lógica pura.
-- Roda dentro da escolta (npc.escort_follow com protect_citizenid): o servidor amostra o mundo a cada
-- 1 s e chama :step(sentido); a resposta é a lista de ações que ele aplica.
--
-- Estados:
--   car       dirigindo na escolta (TaskVehicleEscort).
--   exiting   o governador ficou a pé perto do carro: o segurança desce (op exit).
--   on_foot   ao lado do governador (op bodyguard: seguir com deslocamento; nunca no grupo do jogador,
--             cujo membro o jogo embarca sozinho no carro do líder, pela porta da frente do oficial).
--   entering  o governador embarcou (ou se afastou demais): volta ao próprio carro (op enter).
-- Ações:
--   { 'exit' } | { 'bodyguard' } | { 'enter' } | { 'escort' } (republicar o comboio)
--   { 'seat' } (plano B: sentar pelo servidor depois de ENTER_TIMEOUT_MS; nunca com o segurança
--              sentado em OUTRO carro: o teleporte o tiraria de lá à vista. Antes, { 'exit' } dele.
--              O servidor só senta com ped e carro longe de jogadores e fora da vista de todos; se
--              não der, chama :defer_seat e o pedido volta em SEAT_RETRY_MS)
--   { 'warn' } ("Governador, não se afaste", a pé e longe demais)
--   { 'alert', intruder = { key, src? } } (alguém a menos de ALERT_RADIUS_M do governador)
local M = {}
M.__index = M

M.S = { CAR = 'car', EXITING = 'exiting', ON_FOOT = 'on_foot', ENTERING = 'entering' }

M.DISMOUNT_AFTER_MS = 2000  -- governador a pé há pelo menos isto
M.DISMOUNT_RADIUS_M = 40.0  -- e a até isto do carro do segurança
M.REMOUNT_AFTER_MS = 1000   -- governador num veículo há pelo menos isto
M.LOST_RADIUS_M = 80.0      -- a pé, governador mais longe que isto: o segurança volta ao carro
M.EXIT_TIMEOUT_MS = 8000    -- não conseguiu descer: volta a dirigir
M.ENTER_TIMEOUT_MS = 20000  -- não conseguiu entrar: senta pelo servidor (lw:seat)
M.SEAT_RETRY_MS = 3000      -- plano B adiado (alguém perto ou vendo): pede de novo depois disto
M.ENTER_EVERY_MS = 10000    -- voltando ao carro: pede 'enter' de novo (a tarefa nativa desiste sozinha)
M.WARN_RADIUS_M = 30.0      -- a pé, governador mais longe que isto: avisa
M.WARN_COOLDOWN_MS = 20000
M.ALERT_RADIUS_M = 3.0      -- alguém mais perto que isto do governador: alerta
M.ALERT_COOLDOWN_MS = 8000  -- por segurança
M.ALERT_SAME_MS = 30000     -- a mesma pessoa só de novo depois disto
M.ALERT_MAX_KEYS = 16
M.FOLLOW_OFFSET = { x = 1.5, y = -1.2 } -- metros: ao lado e um pouco atrás do governador
M.CREW_WAIT_MS = 15000      -- voltando ao carro: espera os ocupantes sentarem no máximo isto
-- Cerco do governador a pé (comboio em formação, fase C): um lugar por segurança, em metros relativos
-- a ele (x = direita, y = frente). 1 e 2 são os lados de antes (motoristas das SUVs); 3 a 6 os
-- ocupantes das SUVs; 7 o segurança do banco do passageiro do carro oficial.
M.RING = {
    { x = 1.5, y = -1.2 },  -- 1 motorista da SUV da frente: direita, atrás
    { x = -1.5, y = -1.2 }, -- 2 motorista da SUV de trás: esquerda, atrás
    { x = 1.6, y = 1.4 },   -- 3 SUV da frente, banco 1 (traseiro esquerdo): direita, à frente
    { x = 0.0, y = 2.4 },   -- 4 SUV da frente, banco 2 (traseiro direito): à frente
    { x = -1.6, y = 1.4 },  -- 5 SUV de trás, banco 1: esquerda, à frente
    { x = 0.0, y = -2.4 },  -- 6 SUV de trás, banco 2: atrás
    { x = 2.6, y = 0.0 },   -- 7 segurança do carro oficial: direita, colado à porta
}
M.RIDER_RING = 7
-- Embarque (revisão do #129, R1): com o carro oficial esperando o governador (lw:waiting) ou ele a
-- até BOARD_NEAR_M do carro, ninguém fica à frente dele (entre ele e a porta): o cerco passa para
-- trás e para os lados. Sai do modo embarque só a mais de BOARD_FAR_M (histerese) e sem a espera.
M.RING_BOARDING = {
    { x = 1.5, y = -1.2 },  -- 1 motorista da SUV da frente: direita, atrás
    { x = -1.5, y = -1.2 }, -- 2 motorista da SUV de trás: esquerda, atrás
    { x = 2.2, y = -2.6 },  -- 3 SUV da frente, banco 1: direita, mais atrás
    { x = 0.8, y = -3.4 },  -- 4 SUV da frente, banco 2: atrás
    { x = -2.2, y = -2.6 }, -- 5 SUV de trás, banco 1: esquerda, mais atrás
    { x = -0.8, y = -3.4 }, -- 6 SUV de trás, banco 2: atrás
    { x = 2.6, y = 0.0 },   -- 7 segurança do carro oficial: é ele quem abre a porta
}
M.BOARD_NEAR_M = 6.0
M.BOARD_FAR_M = 9.0

---Modo embarque do cerco, com histerese.
---@param prev boolean? modo anterior
---@param waiting boolean o carro oficial espera este governador (lw:waiting)
---@param dist number? distância do governador ao carro oficial
function M.boarding(prev, waiting, dist)
    if waiting then return true end
    if type(dist) ~= 'number' then return false end
    if dist <= M.BOARD_NEAR_M then return true end
    if dist > M.BOARD_FAR_M then return false end
    return prev == true
end

---Lugar no cerco: lado da SUV (1 frente, 2 trás) e banco do ocupante (nil = o motorista; os
---ocupantes vão atrás, bancos 1 e 2).
---@return integer
function M.ring_of(side, seat)
    local s = tonumber(side) == 2 and 2 or 1
    if seat == nil or seat == -1 then return s end
    local base = s == 1 and 3 or 5
    return base + ((tonumber(seat) or 0) >= 2 and 1 or 0)
end

-- Relationship group dos seguranças (local a cada cliente, criado pelo dono do ped): nada de
-- hostilidade com jogadores nem com a polícia (a patrulha). Valores do GTA: 1 = Respect, 2 = Like.
M.RELATIONSHIP_GROUP = 'LW_GUARDS'
M.RELATIONSHIPS = {
    { group = 'PLAYER', guards_to = 1, to_guards = 1 },
    { group = 'COP', guards_to = 1, to_guards = 2 },
}

-- Grupo do jogador (op bodyguard com o governador como dono): formação em volta do líder enquanto
-- houver segurança; quando o último sai, a formação volta ao padrão do jogo (0) e ao espaçamento padrão.
-- SetGroupSeparationRange não é usado: não há leitura do valor anterior nem padrão documentado para
-- restaurar, e SetPedNeverLeavesGroup já impede que o segurança saia do grupo pela distância.
M.GROUP_FORMATION = 1          -- em volta do líder
M.GROUP_DEFAULT_FORMATION = 0  -- padrão do jogo

---@param now integer
---@param resume_on_foot? boolean o comando anterior (escolta renovada) deixou o segurança a pé
function M.new(now, resume_on_foot)
    return setmetatable({
        state = resume_on_foot and M.S.ON_FOOT or M.S.CAR, since = now,
        resume = resume_on_foot == true or nil,
        foot_since = nil, car_since = nil,
        last_warn = -math.huge, last_alert = -math.huge, alerted = {},
    }, M)
end

---Fora do carro (descendo, a pé ou voltando): o comboio não é observado.
function M:busy()
    return self.state ~= M.S.CAR
end

function M:to(state, now)
    self.state, self.since = state, now
end

---O servidor não sentou (alguém perto ou vendo o ped ou o carro): o plano B volta em SEAT_RETRY_MS,
---e o 'enter' segue valendo até lá.
function M:defer_seat(now)
    if self.state == M.S.ENTERING then self.since = now - M.ENTER_TIMEOUT_MS + M.SEAT_RETRY_MS end
end

---Lado no cerco e se este segurança abre a porta do carro oficial.
---  * 'ahead' (formação, fase B): lado 1 e a porta;
---  * seguindo outro carro (fila de antes, o 2º): lado 2, sem porta;
---  * atrás do líder: lado 2 sem porta quando há um carro com segurança (protect) à frente do líder
---    (a SUV da frente da formação); sem ele (1º carro da fila, ou só a SUV de trás), lado 1 e a porta.
---Assim dois seguranças nunca ficam no mesmo lugar nem abrem a mesma porta.
---@param position string? 'ahead' | 'behind' | nil (nil = 'behind')
---@param first boolean segue o líder (follow_citizen_id == leader_citizen_id)
---@param guard_ahead boolean outro carro do comboio, à frente do líder, com segurança
---@param rider? boolean fase C: há segurança no banco do passageiro do carro oficial; é ele quem abre
---@return integer side, boolean door
function M.side_of(position, first, guard_ahead, rider)
    local side
    if position == 'ahead' then side = 1
    elseif not first or guard_ahead then side = 2
    else side = 1 end
    return side, side == 1 and not rider
end

local function forget_old(self, now)
    local n = 0
    for k, at in pairs(self.alerted) do
        if now - at >= M.ALERT_SAME_MS then self.alerted[k] = nil else n = n + 1 end
    end
    return n
end

---@param s { now: integer, gov_present: boolean, gov_on_foot: boolean, gov_dist_car?: number, gov_dist_guard?: number, guard_in_car: boolean, guard_on_foot: boolean, guard_in_other_vehicle?: boolean, intruder?: { key: any, dist: number, src?: integer } }
---@return table[] actions
function M:step(s)
    local now, out = s.now, {}
    -- quanto tempo o governador está a pé / num veículo (sumiu = nenhum dos dois)
    if s.gov_present and s.gov_on_foot then
        self.foot_since = self.foot_since or now
        self.car_since = nil
    elseif s.gov_present then
        self.car_since = self.car_since or now
        self.foot_since = nil
    else
        self.foot_since, self.car_since = nil, nil
    end
    local st = self.state

    if st == M.S.CAR then
        if self.foot_since and now - self.foot_since >= M.DISMOUNT_AFTER_MS
            and type(s.gov_dist_car) == 'number' and s.gov_dist_car <= M.DISMOUNT_RADIUS_M then
            self:to(M.S.EXITING, now)
            out[#out + 1] = { 'exit' }
        end
    elseif st == M.S.EXITING then
        if not self.foot_since then
            -- o governador voltou a embarcar antes de o segurança descer
            if s.guard_in_car then
                self:to(M.S.CAR, now)
                out[#out + 1] = { 'escort' }
            else
                self:to(M.S.ENTERING, now)
                out[#out + 1] = { 'enter' }
            end
        elseif s.guard_on_foot then
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif now - self.since >= M.EXIT_TIMEOUT_MS then
            self:to(M.S.CAR, now)
            out[#out + 1] = { 'escort' }
        end
    elseif st == M.S.ON_FOOT then
        local boarded = self.car_since and now - self.car_since >= M.REMOUNT_AFTER_MS
        local far = type(s.gov_dist_guard) == 'number' and s.gov_dist_guard > M.LOST_RADIUS_M
        if not s.gov_present or boarded or far then
            self.resume = nil
            self:to(M.S.ENTERING, now)
            if s.guard_in_other_vehicle then
                self.leaving = now
                out[#out + 1] = { 'exit' } -- desce do carro errado antes de ir para o próprio
            else
                out[#out + 1] = { 'enter' }
            end
        elseif self.resume then
            -- escolta renovada com o segurança a pé: republica o lado do governador
            self.resume = nil
            out[#out + 1] = { 'bodyguard' }
        elseif self.foot_since then
            if type(s.gov_dist_guard) == 'number' and s.gov_dist_guard > M.WARN_RADIUS_M
                and now - self.last_warn >= M.WARN_COOLDOWN_MS then
                self.last_warn = now
                out[#out + 1] = { 'warn' }
            end
            local i = s.intruder
            if i and type(i.dist) == 'number' and i.dist <= M.ALERT_RADIUS_M
                and now - self.last_alert >= M.ALERT_COOLDOWN_MS then
                local n = forget_old(self, now)
                if self.alerted[i.key] == nil and n < M.ALERT_MAX_KEYS then
                    self.alerted[i.key] = now
                    self.last_alert = now
                    out[#out + 1] = { 'alert', intruder = { key = i.key, src = i.src } }
                end
            end
        end
    elseif st == M.S.ENTERING then
        -- os ocupantes (fase C) também voltam: o carro espera eles sentarem, no máximo CREW_WAIT_MS
        if not s.guard_in_car then self.seated_at = nil end
        local crew_ok = s.crew_seated ~= false or (self.seated_at ~= nil and now - self.seated_at >= M.CREW_WAIT_MS)
        if s.guard_in_car and not crew_ok then
            self.seated_at = self.seated_at or now
        elseif s.guard_in_car then
            self.seated_at = nil
            self.leaving = nil
            self:to(M.S.CAR, now)
            -- prazo dos ocupantes vencido: quem não sentou fica para trás (revisão do #129, R2)
            out[#out + 1] = { 'escort', left_crew = s.crew_seated == false or nil }
        elseif s.guard_in_other_vehicle then
            -- sentado em outro carro (o oficial): desce dele, a pé e à vista; nunca o plano B (teleporte)
            if not self.leaving or now - self.leaving >= M.EXIT_TIMEOUT_MS then
                self.leaving = now
                out[#out + 1] = { 'exit' }
            end
        elseif self.leaving then
            -- desceu do carro errado: agora vai para o próprio (o prazo do plano B recomeça)
            self.leaving = nil
            self.since = now
            out[#out + 1] = { 'enter' }
        elseif self.foot_since and now - self.foot_since >= M.DISMOUNT_AFTER_MS
            and type(s.gov_dist_guard) == 'number' and s.gov_dist_guard <= M.DISMOUNT_RADIUS_M then
            -- o governador desceu de novo antes de o segurança sentar: volta para o lado dele
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif now - self.since >= M.ENTER_TIMEOUT_MS then
            self.since = now -- tenta o plano B de novo só depois de outro intervalo
            out[#out + 1] = { 'seat' }
        elseif now - (self.last_enter or self.since) >= M.ENTER_EVERY_MS then
            -- o TaskEnterVehicle pode ter desistido: sem isto o segurança ficava parado ao lado do carro
            out[#out + 1] = { 'enter' }
        end
    end
    for _, a in ipairs(out) do
        if a[1] == 'enter' then self.last_enter = now end
    end
    return out
end

---Como o cliente dono aplica o op bodyguard.
---@param governor_is_local boolean o governador é o jogador deste cliente
---@param side any 1 = direita (1º carro), 2 = esquerda (2º carro)
---Nunca 'group': membro do grupo do jogador é embarcado pelo próprio jogo no carro do líder (entrava
---no carro oficial pela porta da frente) antes de a ponte conseguir tirá-lo do grupo.
---@param governor_seated? boolean o governador (jogador local) já está/entrando num veículo: fica parado
---@return { mode: 'offset'|'hold', x: number, y: number }
---@param ring? integer lugar no cerco (M.RING; fase C); sem ele, o lado (side)
---@param boarding? boolean embarque: o cerco só atrás e dos lados (M.RING_BOARDING)
function M.follow_plan(governor_is_local, side, governor_seated, ring, boarding)
    local sign = (tonumber(side) == 2) and -1.0 or 1.0
    local x, y = sign * M.FOLLOW_OFFSET.x, M.FOLLOW_OFFSET.y
    local r = (boarding == true and M.RING_BOARDING or M.RING)[tonumber(ring) or 0]
    if r then x, y = r.x, r.y end
    if governor_is_local and governor_seated then
        return { mode = 'hold', x = x, y = y }
    end
    return { mode = 'offset', x = x, y = y }
end

---------------------------------------------------------------------------
-- Grupo do jogador e relationship group no cliente. As natives vêm injetadas (o cliente passa _G;
-- os testes, falsas). Quem decide se o ped fica no grupo é a intenção 'lw:drive' (state bag do ped):
-- só o op bodyguard com o governador como dono do ped. Qualquer dono, inclusive um novo depois de a
-- posse migrar, tira o ped do grupo olhando o próprio ped (IsPedInGroup), sem depender de lista
-- local; a lista `peds` serve só ao líder (o governador), para saber quando restaurar a formação.
local Group = {}
Group.__index = Group
M.Group = Group

function Group.new(natives)
    return setmetatable({ N = natives, peds = {}, formation_set = false, rel = nil }, Group)
end

---Hash do relationship group LW_GUARDS (criado uma vez por cliente; resiste a restart do recurso).
function Group:relationship()
    if self.rel then return self.rel end
    local N = self.N
    local _, hash = N.AddRelationshipGroup(M.RELATIONSHIP_GROUP)
    if not hash or hash == 0 then hash = N.GetHashKey(M.RELATIONSHIP_GROUP) end
    for _, r in ipairs(M.RELATIONSHIPS) do
        local other = N.GetHashKey(r.group)
        N.SetRelationshipBetweenGroups(r.guards_to, hash, other)
        N.SetRelationshipBetweenGroups(r.to_guards, other, hash)
    end
    self.rel = hash
    return hash
end

---Segurança no relationship group LW_GUARDS (nos dois modos do bodyguard).
function Group:protect(ped)
    self.N.SetPedRelationshipGroupHash(ped, self:relationship())
end

---Põe o segurança no grupo do líder (este jogador). A formação só muda se o grupo estava vazio
---(ninguém mais a usa); SetGroupSeparationRange não é usado (ver GROUP_*).
function Group:join(ped, leader_group)
    local N = self.N
    if not self.formation_set then
        local _, members = N.GetGroupSize(leader_group)
        if (tonumber(members) or 0) == 0 then
            N.SetGroupFormation(leader_group, M.GROUP_FORMATION)
            self.formation_set = true
        end
    end
    N.SetPedAsGroupMember(ped, leader_group)
    N.SetPedNeverLeavesGroup(ped, true) -- só a ponte tira do grupo
    N.SetPedCanTeleportToGroupLeader(ped, leader_group, false)
    self.peds[ped] = true
end

---Formação de volta ao padrão do jogo quando o último segurança deste cliente saiu.
function Group:restore(leader_group)
    if not self.formation_set or next(self.peds) ~= nil then return end
    self.formation_set = false
    self.N.SetGroupFormation(leader_group, M.GROUP_DEFAULT_FORMATION)
    self.N.ResetGroupFormationDefaultSpacing(leader_group)
end

---Tira do grupo (qualquer dono: olha o próprio ped, não a lista).
function Group:leave(ped, leader_group)
    local N = self.N
    self.peds[ped] = nil
    if N.DoesEntityExist(ped) and N.IsPedInGroup(ped) then N.RemovePedFromGroup(ped) end
    self:restore(leader_group)
end

---Líder: esquece quem sumiu ou saiu do grupo (a posse migrou e o novo dono tirou) e restaura.
function Group:sweep(leader_group)
    local N = self.N
    for ped in pairs(self.peds) do
        if not N.DoesEntityExist(ped) or not N.IsPedGroupMember(ped, leader_group) then self.peds[ped] = nil end
    end
    self:restore(leader_group)
end

function Group:any()
    return next(self.peds) ~= nil
end

---O cliente tira o segurança do grupo assim que o governador entra (ou tenta entrar) num veículo:
---membro de grupo entraria no carro do governador antes de a ponte mandar voltar ao próprio carro.
---@param in_vehicle boolean
---@param entering boolean
function M.should_ungroup(in_vehicle, entering)
    return in_vehicle == true or entering == true
end

return M
