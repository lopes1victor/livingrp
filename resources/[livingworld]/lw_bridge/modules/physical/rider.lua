-- Segurança no banco do passageiro do carro oficial (comboio em formação, fase C; CONTRACT.md,
-- capacidade convoy: npc.escort_follow com position = 'aboard'). Lógica pura: o servidor amostra o
-- mundo a cada 1 s e chama :step(sentido); a resposta é a lista de ações que ele aplica.
--
-- O ritual do embarque e do desembarque é dele (os seguranças das SUVs cercam o governador):
--   * embarque: o carro oficial parado esperando o governador (lw:waiting) e ele a pé perto: desce,
--     fica ao lado dele (op bodyguard com door_veh: o cliente dono abre a porta traseira do lado dele,
--     modules/physical/door.lua) e volta ao banco do passageiro quando ele senta;
--   * desembarque: o carro oficial chegou ao destino com o governador a bordo (leader.curb com o
--     passageiro) e parou: desce, abre a porta traseira do lado dele (op alight) e fica ao lado dele.
-- Nunca teleporta: sem conseguir sentar, tenta de novo (o líder não parte sem ele, Formation.depart).
--
-- Estados: seated | exiting | alighting | on_foot | entering
-- Ações: { 'exit' } { 'alight' } { 'bodyguard' } { 'enter' } { 'hold' }
local M = {}
M.__index = M

M.S = { SEATED = 'seated', EXITING = 'exiting', ALIGHTING = 'alighting', ON_FOOT = 'on_foot', ENTERING = 'entering' }

M.STOPPED_MPS = 1.5          -- carro oficial abaixo disto está parado
M.STOPPED_FOR_MS = 1500      -- e parado há pelo menos isto
M.DISMOUNT_AFTER_MS = 2000   -- governador a pé há pelo menos isto
M.DISMOUNT_RADIUS_M = 25.0   -- e a até isto do carro oficial
M.REMOUNT_AFTER_MS = 1000    -- governador num veículo há pelo menos isto
M.LOST_RADIUS_M = 80.0       -- a pé, governador mais longe que isto do carro: volta ao banco
M.EXIT_TIMEOUT_MS = 8000     -- não conseguiu descer
M.ALIGHT_TIMEOUT_MS = 16000  -- a porta do desembarque (o cliente desiste em 12 s de espera)
M.ENTER_RETRY_MS = 20000     -- não sentou: manda entrar de novo (nunca o plano B do teleporte)

---@param now integer
---@param seated boolean o segurança está no banco do passageiro do carro oficial agora
function M.new(now, seated)
    return setmetatable({
        state = seated and M.S.SEATED or M.S.ON_FOOT, since = now,
        resume = (not seated) or nil,
        foot_since = nil, car_since = nil, stopped_since = nil, alighted = nil, leaving = nil,
    }, M)
end

---Fora do banco (descendo, a pé, voltando): o carro oficial não parte sem ele (Formation.depart).
function M:busy()
    return self.state ~= M.S.SEATED
end

function M:to(state, now)
    self.state, self.since = state, now
end

---@param s { now: integer, host_ok: boolean, host_speed?: number, rider_seated: boolean, rider_on_foot: boolean, rider_in_other_vehicle?: boolean, gov_present: boolean, gov_on_foot: boolean, gov_in_host: boolean, gov_dist_host?: number, curb_id?: any }
---@return table[] actions
function M:step(s)
    local now, out = s.now, {}
    if s.gov_present and s.gov_on_foot then
        self.foot_since = self.foot_since or now
        self.car_since = nil
    elseif s.gov_present then
        self.car_since = self.car_since or now
        self.foot_since = nil
    else
        self.foot_since, self.car_since = nil, nil
    end
    if s.host_ok and type(s.host_speed) == 'number' and s.host_speed <= M.STOPPED_MPS then
        self.stopped_since = self.stopped_since or now
    else
        self.stopped_since = nil
    end
    local stopped = self.stopped_since ~= nil and now - self.stopped_since >= M.STOPPED_FOR_MS
    local near = type(s.gov_dist_host) == 'number' and s.gov_dist_host <= M.DISMOUNT_RADIUS_M
    local boarded = self.car_since ~= nil and now - self.car_since >= M.REMOUNT_AFTER_MS
    local st = self.state

    if st == M.S.SEATED then
        if s.rider_on_foot then
            -- tirado do banco (o jogo, uma batida): volta a sentar
            self:to(M.S.ENTERING, now)
            out[#out + 1] = { 'enter' }
        elseif s.curb_id ~= nil and s.curb_id ~= self.alighted and s.gov_in_host and stopped then
            -- chegou ao destino com o governador a bordo: abre a porta para ele descer
            self.alighted = s.curb_id
            self:to(M.S.ALIGHTING, now)
            out[#out + 1] = { 'alight' }
        elseif self.foot_since and now - self.foot_since >= M.DISMOUNT_AFTER_MS and near and stopped then
            self:to(M.S.EXITING, now)
            out[#out + 1] = { 'exit' }
        end
    elseif st == M.S.EXITING then
        if s.rider_on_foot and not boarded then
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif boarded or now - self.since >= M.EXIT_TIMEOUT_MS then
            -- o governador embarcou antes de o segurança descer (ou não desceu): fica/volta ao banco
            if s.rider_seated then
                self:to(M.S.SEATED, now)
                out[#out + 1] = { 'hold' }
            else
                self:to(M.S.ENTERING, now)
                out[#out + 1] = { 'enter' }
            end
        end
    elseif st == M.S.ALIGHTING then
        local timed_out = now - self.since >= M.ALIGHT_TIMEOUT_MS
        if s.gov_on_foot and s.rider_on_foot then
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif timed_out then
            -- o governador ficou no carro (ou a porta não deu): volta ao banco do passageiro
            if s.rider_seated then
                self:to(M.S.SEATED, now)
                out[#out + 1] = { 'hold' }
            else
                self:to(M.S.ENTERING, now)
                out[#out + 1] = { 'enter' }
            end
        end
    elseif st == M.S.ON_FOOT then
        local far = type(s.gov_dist_host) == 'number' and s.gov_dist_host > M.LOST_RADIUS_M
        if not s.gov_present or boarded or far then
            self.resume = nil
            self:to(M.S.ENTERING, now)
            if s.rider_in_other_vehicle then
                self.leaving = now
                out[#out + 1] = { 'exit' } -- sentado no carro errado: desce dele antes
            else
                out[#out + 1] = { 'enter' }
            end
        elseif self.resume then
            -- escolta renovada com o segurança a pé: republica o lado do governador
            self.resume = nil
            out[#out + 1] = { 'bodyguard' }
        end
    elseif st == M.S.ENTERING then
        if s.rider_seated then
            self.leaving = nil
            self:to(M.S.SEATED, now)
            out[#out + 1] = { 'hold' }
        elseif s.rider_in_other_vehicle then
            if not self.leaving or now - self.leaving >= M.EXIT_TIMEOUT_MS then
                self.leaving = now
                out[#out + 1] = { 'exit' }
            end
        elseif self.leaving then
            self.leaving = nil
            self.since = now
            out[#out + 1] = { 'enter' }
        elseif self.foot_since and now - self.foot_since >= M.DISMOUNT_AFTER_MS and near then
            -- o governador desceu de novo antes de o segurança sentar: volta para o lado dele
            self:to(M.S.ON_FOOT, now)
            out[#out + 1] = { 'bodyguard' }
        elseif now - self.since >= M.ENTER_RETRY_MS then
            self.since = now
            out[#out + 1] = { 'enter' }
        end
    end
    return out
end

return M
