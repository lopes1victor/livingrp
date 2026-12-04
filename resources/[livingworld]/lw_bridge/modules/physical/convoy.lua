-- Comboio da escolta (F5-18 etapa 2; CONTRACT.md, extensão escort, npc.escort_follow). Lógica pura.
-- O servidor amostra a cada 1 s a distância entre o carro de escolta e o carro que ele segue e
-- chama :observe(agora, distância). A tarefa em si (TaskVehicleEscort) roda no cliente dono; aqui
-- só se decide quando reforçar a tarefa (reagrupar) e quando desistir (perdido).
--
-- Vereditos:
--   'regroup'   ficou para trás (> regroup_m): republicar a tarefa com velocidade de alcance.
--               Repete no máximo a cada regroup_every_ms enquanto continuar longe (re-tarefa
--               destrava a IA que desistiu de seguir).
--   'regrouped' voltou para perto (<= close_m) depois de um regroup: velocidade normal de novo.
--   'lost'      longe demais (> lost_m) por lost_ms seguidos: a ponte encerra com failed
--               escort_lost e o motor decide (desmaterializar).
local M = {}
M.__index = M

M.DEFAULTS = {
    regroup_m = 60.0,
    regroup_every_ms = 5000,
    close_m = 30.0,
    lost_m = 300.0,
    lost_ms = 90000,
}

---@param opts? table sobrescreve M.DEFAULTS
---@param now_ms integer
function M.new(opts, now_ms)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({
        o = o,
        catching_up = false,
        last_regroup = -math.huge,
        far_since = nil,
        started = now_ms or 0,
    }, M)
end

---Velocidades da tarefa (m/s): o líder dirige a ~17 m/s ("normal"); a escolta precisa de folga
---para acompanhar e bem mais para alcançar.
M.SPEED = { normal = 24.0, catch_up = 34.0 }

---@param now_ms integer
---@param dist number distância (m) até o carro seguido
---@return 'regroup'|'regrouped'|'lost'|nil
function M:observe(now_ms, dist)
    local o = self.o
    if type(dist) ~= 'number' or dist ~= dist then return nil end
    if dist > o.lost_m then
        self.far_since = self.far_since or now_ms
        if now_ms - self.far_since >= o.lost_ms then return 'lost' end
    else
        self.far_since = nil
    end
    if dist > o.regroup_m then
        if now_ms - self.last_regroup >= o.regroup_every_ms then
            self.last_regroup = now_ms
            self.catching_up = true
            return 'regroup'
        end
        return nil
    end
    if self.catching_up and dist <= o.close_m then
        self.catching_up = false
        return 'regrouped'
    end
    return nil
end

---Velocidade atual da tarefa.
function M:speed()
    return self.catching_up and M.SPEED.catch_up or M.SPEED.normal
end

return M
