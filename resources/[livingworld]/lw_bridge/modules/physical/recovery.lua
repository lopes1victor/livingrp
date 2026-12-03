-- Escada de recuperação de stuck e rota bloqueada (ADR 0002 §3.4). Lógica pura.
--
-- A cada veredito `stuck` do monitor (sem progresso de 5 m em 20 s, parado):
--   degrau 1 'reapply'  -> rev++ reaplica a tarefa
--   degrau 2 'reverse'  -> ré por 2 s e reaplica
--   degrau 3 'jump'     -> SÓ sem testemunha: reposiciona 40–80 m à frente na rota (o salto
--                          é reportado com from/to/distance_m para o motor contabilizar o tempo)
--   degrau 4 'give_up'  -> failed stuck
-- Um stuck a mais de `same_area_m` do início da escada atual começa uma escada nova.
-- Teto de saltos por comando (`max_jumps`): atingido, o degrau 3 vira 'give_up' (failed stuck),
-- para o deslocamento não virar uma sequência de saltos.
-- Rota bloqueada: `blocked_ladders` escadas iniciadas em `blocked_window_ms` dentro de
-- `same_area_m`, OU `route_fail_limit` sondas seguidas do dono sem rota — mas a sonda
-- (CalculateTravelDistanceBetweenPoints) devolve 100000 também em viagem longa ou com nós não
-- carregados, então "sem rota" só CONTA perto do destino (nós carregados) ou durante uma escada
-- de stuck recente (sem progresso). Fora disso é "desconhecido" e não conta.
local geo = require 'modules.physical.geo'

local M = {}
M.__index = M

M.DEFAULTS = {
    same_area_m = 50.0,
    blocked_window_ms = 180000,
    blocked_ladders = 3,
    route_fail_limit = 3,
    route_near_m = 350.0,      -- destino a menos disso: área carregada, a sonda é confiável
    ladder_recent_ms = 60000,  -- stuck há menos disso: sem progresso, a sonda conta
    max_jumps = 3,
    jump_min_m = 40.0,
    jump_max_m = 80.0,
}

M.STEPS = { 'reapply', 'reverse', 'jump' }

function M.new(opts)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({ o = o, ladder = nil, starts = {}, route_fails = 0, jumps = 0 }, M)
end

---Novo comando de direção: zera a escada, as falhas de sonda e o contador de saltos.
function M:reset_drive()
    self.ladder = nil
    self.route_fails = 0
    self.jumps = 0
end

---Um salto foi confirmado (conta para o teto por comando).
function M:jumped()
    self.jumps = self.jumps + 1
end

---Novo veredito de stuck na posição `pos`.
---@param now_ms integer
---@param pos table {x,y,z}
---@return string action 'reapply'|'reverse'|'jump'|'give_up'|'route_blocked', integer step
function M:on_stuck(now_ms, pos)
    local o = self.o
    if self.ladder and geo.dist2d(pos, self.ladder.pos) <= o.same_area_m then
        self.ladder.step = self.ladder.step + 1
    else
        self.ladder = { pos = { x = pos.x, y = pos.y, z = pos.z }, step = 1, at = now_ms, last_at = now_ms }
        -- escadas recentes na mesma área
        local kept, near = {}, 0
        for _, s in ipairs(self.starts) do
            if now_ms - s.at <= o.blocked_window_ms then
                kept[#kept + 1] = s
                if geo.dist2d(s.pos, pos) <= o.same_area_m then near = near + 1 end
            end
        end
        kept[#kept + 1] = { pos = self.ladder.pos, at = now_ms }
        self.starts = kept
        if near + 1 >= o.blocked_ladders then return 'route_blocked', 1 end
    end
    self.ladder.last_at = now_ms
    local step = self.ladder.step
    local action = M.STEPS[step] or 'give_up'
    if action == 'jump' and self.jumps >= o.max_jumps then action = 'give_up' end
    return action, step
end

---O carro voltou a andar bem (chegou, nova tarefa): a próxima parada começa escada nova.
function M:reset_ladder()
    self.ladder = nil
end

---Sonda de rota do cliente dono (CalculateTravelDistanceBetweenPoints < 100000).
---@param ok boolean a sonda achou rota
---@param now_ms integer
---@param dist_to_dest_m number distância atual até o destino (medida no servidor)
---@return 'route_blocked'|nil
function M:on_route_probe(ok, now_ms, dist_to_dest_m)
    if ok then
        self.route_fails = 0
        return nil
    end
    local near = (dist_to_dest_m or math.huge) <= self.o.route_near_m
    local in_ladder = self.ladder ~= nil and (now_ms - (self.ladder.last_at or self.ladder.at)) <= self.o.ladder_recent_ms
    if not near and not in_ladder then
        return nil -- 100000 em viagem longa / nós não carregados: desconhecido, não conta
    end
    self.route_fails = self.route_fails + 1
    if self.route_fails >= self.o.route_fail_limit then
        self.route_fails = 0
        return 'route_blocked'
    end
    return nil
end

---O ponto de salto proposto pelo cliente é aceitável? (dentro do mapa, 40–80 m e não para trás)
---@param from table
---@param to any
---@param dest? table destino atual (o salto não pode afastar do destino)
---@return table? to_normalizado, string? motivo
function M:validate_jump(from, to, dest)
    local c = type(to) == 'table' and geo.coords(to)
    if not c then return nil, 'coords' end
    local d = geo.dist2d(from, c)
    if d < self.o.jump_min_m - 5 or d > self.o.jump_max_m + 20 then return nil, 'distancia' end
    if dest and geo.dist2d(c, dest) >= geo.dist2d(from, dest) then return nil, 'para_tras' end
    c.heading = geo.normalize_heading(to.heading)
    return c
end

return M
