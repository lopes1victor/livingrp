-- Estilos de direção (ADR 0002 §3.3, versão do main). Lógica pura; o cliente dono do ped aplica
-- com TaskVehicleDriveToCoordLongrange.
--
-- Ambos usam o preset 786603 (DrivingModeStopForVehicles), que JÁ contém 524288 (troca de faixa
-- em obstrução), 128 (semáforo) e 8 (desvia de parados). Diferem por velocidade e perfil:
--   normal  = 17 m/s, agressividade 0.25
--   careful = 11 m/s, agressividade 0.0, stopRange maior
-- Não usamos 262275 (Strict): sem desviar de parados, gera mais stuck.
local M = {}

M.PRESET = 786603
-- rush (apressar): mais rápido e agressivo, sem a margem de segurança do preset; aumenta o risco de
-- infração e batida (custo do pedido de pressa). 786468 = DrivingMode_AvoidCars_Reckless.
M.PRESET_RUSH = 786468
-- eVehicleDrivingFlags TryToAvoidHighways (docs.fivem.net, TASK/SetDriveTaskDrivingStyle): na busca
-- do jogador (destino na rua, perto), a rota não sobe na via expressa (bug do Carlos, 04/12).
M.AVOID_HIGHWAYS = 536870912

---Flags com "evitar rodovias" (idempotente).
---@param flags integer
---@return integer
function M.avoid_highways(flags)
    return math.floor(flags) | M.AVOID_HIGHWAYS
end

local STYLES = {
    normal = { speed = 17.0, ability = 1.0, aggressiveness = 0.25, stop_extra = 0.0, stuck_window_ms = 20000 },
    careful = { speed = 11.0, ability = 1.0, aggressiveness = 0.0, stop_extra = 3.0, stuck_window_ms = 45000 },
    rush = { speed = 26.0, ability = 1.0, aggressiveness = 0.9, stop_extra = 0.0, stuck_window_ms = 15000, flags = 786468 },
}

---@param name any
---@return boolean
function M.is_valid(name)
    return type(name) == 'string' and STYLES[name] ~= nil
end

---Perfil de direção. Nome desconhecido cai em "normal".
---@param name any
---@return { name: string, flags: integer, speed: number, ability: number, aggressiveness: number, stop_extra: number, stuck_window_ms: integer }
function M.resolve(name)
    local key = M.is_valid(name) and name or 'normal'
    local s = STYLES[key]
    return {
        name = key, flags = s.flags or M.PRESET, speed = s.speed, ability = s.ability,
        aggressiveness = s.aggressiveness, stop_extra = s.stop_extra, stuck_window_ms = s.stuck_window_ms,
    }
end

---Raio de parada da tarefa longrange: o servidor decide "chegou" pelo arrive_radius_m;
---a tarefa para um pouco antes para não passar do ponto (careful um pouco mais longe).
---@param arrive_radius_m number
---@param style_name? string
---@return number
function M.stop_range(arrive_radius_m, style_name)
    local r = (tonumber(arrive_radius_m) or 10.0) + M.resolve(style_name).stop_extra
    if r < 3.0 then return 3.0 end
    if r > 18.0 then return 18.0 end
    return r
end

return M
