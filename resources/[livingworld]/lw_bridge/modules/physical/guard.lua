-- Segurança a pé ao lado do governador (Task E; CONTRACT.md, capacidade guards). Lógica pura.
-- Roda dentro da escolta (npc.escort_follow com protect_citizenid): o servidor amostra o mundo a cada
-- 1 s e chama :step(sentido); a resposta é a lista de ações que ele aplica.
--
-- Estados:
--   car       dirigindo na escolta (TaskVehicleEscort).
--   exiting   o governador ficou a pé perto do carro: o segurança desce (op exit).
--   on_foot   ao lado do governador (op bodyguard: grupo do jogador ou seguir com deslocamento).
--   entering  o governador embarcou (ou se afastou demais): volta ao próprio carro (op enter).
-- Ações:
--   { 'exit' } | { 'bodyguard' } | { 'enter' } | { 'escort' } (republicar o comboio)
--   { 'seat' } (plano B: sentar pelo servidor depois de ENTER_TIMEOUT_MS)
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
M.WARN_RADIUS_M = 30.0      -- a pé, governador mais longe que isto: avisa
M.WARN_COOLDOWN_MS = 20000
M.ALERT_RADIUS_M = 3.0      -- alguém mais perto que isto do governador: alerta
M.ALERT_COOLDOWN_MS = 8000  -- por segurança
M.ALERT_SAME_MS = 30000     -- a mesma pessoa só de novo depois disto
M.ALERT_MAX_KEYS = 16
M.FOLLOW_OFFSET = { x = 1.5, y = -1.2 } -- metros: ao lado e um pouco atrás do governador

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

local function forget_old(self, now)
    local n = 0
    for k, at in pairs(self.alerted) do
        if now - at >= M.ALERT_SAME_MS then self.alerted[k] = nil else n = n + 1 end
    end
    return n
end

---@param s { now: integer, gov_present: boolean, gov_on_foot: boolean, gov_dist_car?: number, gov_dist_guard?: number, guard_in_car: boolean, guard_on_foot: boolean, intruder?: { key: any, dist: number, src?: integer } }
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
            out[#out + 1] = { 'enter' }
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
        if s.guard_in_car then
            self:to(M.S.CAR, now)
            out[#out + 1] = { 'escort' }
        elseif self.foot_since and now - self.foot_since >= M.DISMOUNT_AFTER_MS
            and type(s.gov_dist_guard) == 'number' and s.gov_dist_guard <= M.DISMOUNT_RADIUS_M then
            -- o governador desceu de novo antes de o segurança sentar: volta para o lado dele
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif now - self.since >= M.ENTER_TIMEOUT_MS then
            self.since = now -- tenta o plano B de novo só depois de outro intervalo
            out[#out + 1] = { 'seat' }
        end
    end
    return out
end

---Como o cliente dono aplica o op bodyguard.
---@param governor_is_local boolean o governador é o jogador deste cliente
---@param side any 1 = direita (1º carro), 2 = esquerda (2º carro)
---@return { mode: 'group'|'offset', x: number, y: number }
function M.follow_plan(governor_is_local, side)
    local sign = (tonumber(side) == 2) and -1.0 or 1.0
    return {
        mode = governor_is_local and 'group' or 'offset',
        x = sign * M.FOLLOW_OFFSET.x,
        y = M.FOLLOW_OFFSET.y,
    }
end

---O cliente tira o segurança do grupo assim que o governador entra (ou tenta entrar) num veículo:
---membro de grupo entraria no carro do governador antes de a ponte mandar voltar ao próprio carro.
---@param in_vehicle boolean
---@param entering boolean
function M.should_ungroup(in_vehicle, entering)
    return in_vehicle == true or entering == true
end

return M
