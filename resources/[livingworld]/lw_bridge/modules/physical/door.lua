-- Segurança abre a porta traseira do carro oficial para o governador (capacidade guards). Lógica pura:
-- escolha da porta e máquina de estados. O cliente dono do segurança mede o mundo a cada ~250 ms,
-- chama :step(sentido) e aplica as ações (natives em client/physical/main.lua). Nunca bloqueia o embarque:
-- qualquer falha (não chegou, sem porta, governador desistiu) termina em 'release' e o segurança volta
-- ao que já fazia (ficar ao lado do governador).
--
-- Estados:
--   approach  caminhando até o ponto ao lado da porta.
--   opening   chegou: vira para o carro e abre (anim + SetVehicleDoorOpen); abre depois de OPEN_MS.
--   waiting   porta aberta, espera o governador entrar.
--   closing   governador sentado: fecha a porta (SetVehicleDoorShut) depois de CLOSE_MS.
--   done      terminou (liberar o segurança para voltar ao carro/posição); 'failed' no estado = fallback.
-- Ações: { 'go' } { 'open' } { 'close' } { 'release', reason = 'ok'|'timeout'|'gave_up'|'no_door' }
--
-- Modo 'alight' (comboio em formação, fase C): a mesma cerimônia para o governador DESCER no destino.
-- O segurança do banco do passageiro desce, abre a porta traseira do lado do governador, espera ele
-- sair do carro e fecha (ALIGHT_CLOSE_MS depois, para não fechar a porta nele).
local M = {}
M.__index = M

M.S = { APPROACH = 'approach', OPENING = 'opening', WAITING = 'waiting', CLOSING = 'closing', DONE = 'done' }

M.TRIGGER_M = 6.0        -- governador a pé a até isto do carro oficial: começa
M.MAX_SPEED = 1.5        -- m/s: carro parado (senão não há porta para abrir)
M.GUARD_MAX_M = 15.0     -- segurança mais longe que isto do carro nem tenta
M.REACH_M = 1.3          -- chegou ao ponto da porta
M.APPROACH_TIMEOUT_MS = 6000 -- mínimo; cresce com a distância (APPROACH_MS_PER_M)
M.APPROACH_MS_PER_M = 700    -- trote (~2 m/s) com folga para contornar o carro
M.APPROACH_TIMEOUT_MAX_MS = 14000

---Timeout da aproximação proporcional à distância inicial (sem distância: o mínimo).
function M.approach_timeout(dist)
    if type(dist) ~= 'number' then return M.APPROACH_TIMEOUT_MS end
    return math.min(M.APPROACH_TIMEOUT_MAX_MS, math.max(M.APPROACH_TIMEOUT_MS, 3000 + dist * M.APPROACH_MS_PER_M))
end
M.OPEN_MS = 700          -- virar + anim antes de abrir a porta
M.WAIT_TIMEOUT_MS = 12000 -- governador não entrou: fecha e sai da frente
M.CLOSE_MS = 600         -- depois de sentado, antes de fechar
M.ALIGHT_CLOSE_MS = 1500 -- desembarque: depois de ele sair, antes de fechar (sai da frente da porta)
M.GAVE_UP_M = 12.0       -- governador se afastou do carro: desiste
M.COOLDOWN_MS = 30000    -- depois de uma cerimônia (ok ou não), nenhuma outra por este tempo
M.STAND_OFFSET_M = 0.9   -- ponto do segurança: a tanto da porta, para fora do carro

-- Portas traseiras do GTA: índice do SetVehicleDoorOpen e osso.
M.DOORS = {
    right = { index = 3, bone = 'door_pside_r' },
    left = { index = 2, bone = 'door_dside_r' },
}

---Lado do carro mais perto do governador. heading em graus do GTA (0 = norte, anti-horário):
---frente = (-sin h, cos h), direita = (cos h, sin h).
---@return 'right'|'left'
function M.side_of(veh, heading, gov)
    local h = math.rad(heading or 0.0)
    local dot = (gov.x - veh.x) * math.cos(h) + (gov.y - veh.y) * math.sin(h)
    return dot >= 0 and 'right' or 'left'
end

---Porta traseira do lado do governador.
---@return { side: string, index: integer, bone: string }
function M.choose(veh, heading, gov)
    local side = M.side_of(veh, heading, gov)
    local d = M.DOORS[side]
    return { side = side, index = d.index, bone = d.bone }
end

---Ponto em que o segurança espera: da porta, para fora do carro (horizontal), STAND_OFFSET_M.
function M.stand_point(door, veh)
    local dx, dy = door.x - veh.x, door.y - veh.y
    local len = math.sqrt(dx * dx + dy * dy)
    if len < 0.01 then return { x = door.x, y = door.y, z = door.z } end
    return { x = door.x + dx / len * M.STAND_OFFSET_M, y = door.y + dy / len * M.STAND_OFFSET_M, z = door.z }
end

M.REARM_M = 10.0         -- depois de uma cerimônia, só rearma com o governador a mais disto do carro
M.SEAT_DOOR = { [1] = 2, [2] = 3 } -- banco traseiro (SetPedIntoVehicle/TaskEnterVehicle) -> porta (SetVehicleDoorOpen)
M.DOOR_OPEN_RATIO = 0.1

---Histerese: `armed` nil conta como armado; depois de uma cerimônia o chamador grava false e só
---volta a true quando o governador passa de REARM_M do carro (não dispara na chegada nem em quem fica perto).
---@return boolean
function M.next_armed(armed, gov_dist_veh)
    if type(gov_dist_veh) == 'number' and gov_dist_veh > M.REARM_M then return true end
    return armed ~= false
end

---Banco para "Entrar como passageiro": o primeiro livre cuja porta traseira já está aberta; senão o
---primeiro livre (ordem de `seats`, padrão 1, 2, 0).
---@param is_free fun(seat: integer): boolean
---@param is_open fun(door: integer): boolean
---@return integer?
function M.pick_seat(seats, is_free, is_open)
    local first
    for _, s in ipairs(type(seats) == 'table' and seats or { 1, 2, 0 }) do
        if is_free(s) then
            first = first or s
            local door = M.SEAT_DOOR[s]
            if door and is_open(door) then return s end
        end
    end
    return first
end

---Deve começar? Só com intenção de embarcar (carro esperando por este governador, `waiting`), o governador
---a pé e sem já estar entrando, perto do carro parado, segurança perto, armado e fora de cooldown.
---@param s { now: integer, waiting?: boolean, armed?: boolean, gov_entering?: boolean, bad_model?: boolean, gov_on_foot: boolean, gov_dist_veh?: number, veh_speed?: number, guard_dist_veh?: number, last_end?: integer }
function M.should_start(s)
    if s.waiting ~= true or s.armed == false or s.gov_entering or s.bad_model then return false end
    if not s.gov_on_foot then return false end
    if type(s.gov_dist_veh) ~= 'number' or s.gov_dist_veh > M.TRIGGER_M then return false end
    if type(s.veh_speed) ~= 'number' or s.veh_speed > M.MAX_SPEED then return false end
    if type(s.guard_dist_veh) ~= 'number' or s.guard_dist_veh > M.GUARD_MAX_M then return false end
    if s.last_end and s.now - s.last_end < M.COOLDOWN_MS then return false end
    return true
end

---@param now integer
---@param has_door boolean a porta existe (osso encontrado e válida)
---@param dist? number distância do segurança ao ponto da porta (dimensiona o timeout da aproximação)
---@param mode? 'board'|'alight' embarque (padrão: espera o governador sentar) ou desembarque (espera sair)
function M.new(now, has_door, dist, mode)
    local self = setmetatable({ state = M.S.APPROACH, since = now, open = false, reason = nil,
        approach_ms = M.approach_timeout(dist), mode = mode == 'alight' and 'alight' or 'board' }, M)
    if not has_door then self.state, self.reason = M.S.DONE, 'no_door' end
    return self
end

function M:to(state, now) self.state, self.since = state, now end

function M:finish(now, reason, out)
    self:to(M.S.DONE, now)
    self.reason = reason
    out[#out + 1] = { 'release', reason = reason }
end

---@param s { now: integer, guard_dist_stand?: number, gov_dist_veh?: number, gov_in_veh: boolean, gov_present: boolean, guard_alive: boolean, veh_ok: boolean }
---@return table[] actions
function M:step(s)
    local now, out = s.now, {}
    local st = self.state
    if st == M.S.DONE then
        if self.reason == 'no_door' and not self.reported then
            self.reported = true
            out[#out + 1] = { 'release', reason = 'no_door' }
        end
        return out
    end
    -- falhas que valem em qualquer estado: quem fecha a porta aberta é o cliente ao receber 'release'
    if not s.guard_alive or not s.veh_ok or not s.gov_present then
        self:finish(now, 'gave_up', out)
        return out
    end
    local far = type(s.gov_dist_veh) == 'number' and s.gov_dist_veh > M.GAVE_UP_M
    -- embarque: o governador sentou; desembarque: ele saiu do carro
    local done = (self.mode == 'alight') ~= (s.gov_in_veh == true)
    if st == M.S.APPROACH then
        if done then
            self:finish(now, 'ok', out) -- embarcou (ou desceu) sozinho: não atrapalha
        elseif far then
            self:finish(now, 'gave_up', out)
        elseif type(s.guard_dist_stand) == 'number' and s.guard_dist_stand <= M.REACH_M then
            self:to(M.S.OPENING, now)
            out[#out + 1] = { 'face' }
        elseif now - self.since >= self.approach_ms then
            self:finish(now, 'timeout', out) -- nunca teleporta: só desiste
        elseif not self.started then
            self.started = true
            out[#out + 1] = { 'go' }
        end
    elseif st == M.S.OPENING then
        if done then
            self:finish(now, 'ok', out)
        elseif not self.open and now - self.since >= M.OPEN_MS then
            self.open = true
            self:to(M.S.WAITING, now)
            out[#out + 1] = { 'open' }
        end
    elseif st == M.S.WAITING then
        if done then
            self:to(M.S.CLOSING, now)
        elseif far or (now - self.since >= M.WAIT_TIMEOUT_MS and not s.gov_entering) then
            self:finish(now, far and 'gave_up' or 'timeout', out)
            self.closed = true
            table.insert(out, 1, { 'close' })
        end
    elseif st == M.S.CLOSING then
        if now - self.since >= (self.mode == 'alight' and M.ALIGHT_CLOSE_MS or M.CLOSE_MS) then
            self.closed = true
            out[#out + 1] = { 'close' }
            self:finish(now, 'ok', out)
        end
    end
    return out
end

---A cerimônia abriu a porta e não a fechou (terminou por falha): o cliente fecha ao soltar o segurança.
function M:needs_close()
    return self.open and not self.closed
end

return M
