-- Monitor de saúde de uma entidade física (ADR 0002 §3.4). Lógica pura.
-- O servidor amostra a cada 1 s (getters funcionam com qualquer dono) e chama :observe(amostra).
-- Devolve vereditos NOVOS (cada um uma vez; os de escopo/TTL rearmam quando a condição some).
-- A escada de recuperação de stuck (rev++, ré, salto sem testemunha) fica em recovery.lua:
-- aqui o stuck é só detectado; depois de cada degrau o orquestrador chama start_drive (rearma).
local M = {}
M.__index = M

M.DEFAULTS = {
    orphan_grace_ms = 10000,   -- sem dono (fora do escopo de todos) por mais que isso -> left_relevance
    ped_out_grace_ms = 10000,  -- ped fora do banco do motorista por mais que isso -> ped_left_vehicle
    idle_ttl_ms = 300000,      -- entidade sem comando ativo por mais que isso -> safety_ttl
    stuck_window_ms = 20000,   -- sem progresso de stuck_progress_m nesse tempo -> stuck
    stuck_progress_m = 5.0,
    stuck_speed_mps = 1.0,
    destroyed_engine = -3500.0, -- GetVehicleEngineHealth <= isso: pegando fogo/explodido
    disabled_engine = 100.0,    -- motor abaixo disso (ou >= 2 pneus estourados) = inutilizado
    disabled_tyres = 2,
    disabled_window_ms = 30000, -- inutilizado e sem progresso por isso -> vehicle_disabled
}

---@param opts? table sobrescreve M.DEFAULTS
---@param now_ms integer criação da entidade
function M.new(opts, now_ms)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({
        o = o,
        fired = {},          -- veredito -> true (uma vez)
        orphan_since = nil,
        ped_out_since = nil,
        idle_since = now_ms or 0,
        drive = nil,         -- { mark_dist, mark_at, window_ms }
    }, M)
end

---Começa a medir progresso de uma nova tarefa de direção.
---@param now_ms integer
---@param window_ms? integer tolerância (maior para "careful", que para em semáforo)
function M:start_drive(now_ms, window_ms)
    self.drive = { mark_dist = nil, mark_at = now_ms, window_ms = window_ms or self.o.stuck_window_ms }
    self.fired.stuck = nil
end

function M:stop_drive()
    self.drive = nil
end

---Rearma o safety TTL (ex.: desmaterialização interna desistiu por passenger_aboard/prazo):
---a contagem recomeça e o veredito pode sair de novo.
---@param now_ms integer
function M:rearm_ttl(now_ms)
    self.idle_since = now_ms
    self.fired.ttl = nil
end

---@class HealthSample
---@field now_ms integer
---@field ped_exists boolean
---@field has_vehicle boolean
---@field veh_exists boolean
---@field ped_health number?
---@field engine_health number?
---@field ped_in_driver boolean?
---@field owner integer? -1 = sem dono
---@field active boolean há comando físico ativo
---@field dist_to_dest number? só com direção ativa
---@field speed number? m/s
---@field tyres_burst integer? pneus estourados
---@field owner_reports_dead boolean? sonda IsPedDeadOrDying do cliente dono (validada no servidor)

---@param s HealthSample
---@return { state: string, detail?: string }[]
function M:observe(s)
    local o, out = self.o, {}
    local function fire(key, state, detail)
        if self.fired[key] then return end
        self.fired[key] = true
        out[#out + 1] = { state = state, detail = detail }
    end

    -- Perda/destruição: terminal (não rearma).
    if not s.ped_exists then
        fire('ped', 'ped_dead', 'entity_lost')
    elseif (s.ped_health ~= nil and s.ped_health <= 0) or s.owner_reports_dead then
        fire('ped', 'ped_dead')
    end
    if s.has_vehicle then
        if not s.veh_exists then
            fire('veh', 'vehicle_destroyed', 'entity_lost')
        elseif s.engine_health ~= nil and s.engine_health <= o.destroyed_engine then
            fire('veh', 'vehicle_destroyed')
        end
        if s.ped_exists and s.veh_exists and s.ped_in_driver == false and not self.fired.ped then
            self.ped_out_since = self.ped_out_since or s.now_ms
            if s.now_ms - self.ped_out_since >= o.ped_out_grace_ms then
                fire('ped', 'ped_dead', 'ped_left_vehicle')
            end
        else
            self.ped_out_since = nil
        end
    end

    -- Escopo OneSync: rearma quando volta a ter dono.
    if s.owner == -1 then
        self.orphan_since = self.orphan_since or s.now_ms
        if s.now_ms - self.orphan_since >= o.orphan_grace_ms then
            fire('orphan', 'left_relevance')
        end
    else
        self.orphan_since = nil
        self.fired.orphan = nil
    end

    -- TTL de segurança: entidade esquecida pelo motor.
    if s.active then
        self.idle_since = s.now_ms
        self.fired.ttl = nil
    elseif s.now_ms - self.idle_since >= o.idle_ttl_ms then
        fire('ttl', 'safety_ttl')
    end

    -- Stuck / veículo inutilizado (só com direção ativa).
    local d = self.drive
    if d and s.dist_to_dest then
        local disabled = (s.engine_health ~= nil and s.engine_health < o.disabled_engine)
            or (s.tyres_burst or 0) >= o.disabled_tyres
        if d.mark_dist == nil or d.mark_dist - s.dist_to_dest >= o.stuck_progress_m then
            d.mark_dist, d.mark_at = s.dist_to_dest, s.now_ms
        elseif disabled then
            -- segue devagar; sem progresso por disabled_window_ms -> desiste (não é stuck comum)
            if s.now_ms - d.mark_at >= o.disabled_window_ms then
                fire('disabled', 'vehicle_disabled')
            end
        elseif s.now_ms - d.mark_at >= d.window_ms and (s.speed or 0) < o.stuck_speed_mps then
            fire('stuck', 'stuck')
        end
    end

    return out
end

return M
