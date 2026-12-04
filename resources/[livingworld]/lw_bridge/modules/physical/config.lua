-- Convars físicos da ponte (parâmetros físicos, não de negócio). Lógica pura:
-- as funções de leitura são injetadas (no servidor: GetConvar / GetConvarInt).
local M = {}

M.DEFAULT_PED_MODELS = table.concat({
    'a_m_m_business_01', 'a_m_y_business_01', 'a_m_y_business_02', 'a_m_m_bevhills_01',
    'a_m_y_downtown_01', 'a_m_m_eastsa_01', 'a_m_m_genfat_01', 'a_f_y_business_01',
    'a_f_m_business_02', 's_m_m_gentransport',
    's_m_m_highsec_01', -- segurança do governador (escolta, F5-18)
    -- policial da patrulha (extensão patrol): csb_cop. O s_m_y_cop_01 (e os outros policiais/xerifes
    -- s_*) estão na lista do qbx_entitiesblacklist (qbx_smallresources), que apaga o ped logo depois de
    -- criado; fica aqui só por compatibilidade com o motor antigo.
    'csb_cop', 's_m_y_cop_01',
}, ',')

-- O tipo do veículo vem do modelo (qbx_core GetVehiclesByHash); modelo fora da tabela do qbx é
-- recusado com vehicle_type_unknown. Padrão: só automóveis comuns.
M.DEFAULT_VEHICLE_MODELS = table.concat({
    'asea', 'premier', 'stanier', 'primo', 'intruder', 'emperor', 'washington',
    'glendale', 'ingot', 'taxi',
    'baller', -- SUV da escolta do governador (F5-18)
    'police', -- viatura da patrulha (extensão patrol)
}, ',')

M.DEFAULTS = {
    lw_npc_min_spawn_m = 120,
    lw_npc_max_spawn_m = 350,
    lw_npc_max_snap_m = 250,
    lw_npc_orphan_grace_ms = 10000,
    lw_npc_idle_ttl_s = 300,
    -- Rede de segurança global; quem manda é o teto por região do motor (LW_PHYS_MAX_PER_REGION).
    -- Regra: lw_npc_max_physical >= LW_PHYS_MAX_PER_REGION x regiões com jogador (2 x 15 = 30).
    lw_npc_max_physical = 30,
    lw_npc_probe_timeout_ms = 3000,
    lw_npc_dematerialize_timeout_s = 120,
}

local function clamp(v, lo, hi)
    v = tonumber(v) or lo
    if v < lo then return lo end
    if v > hi then return hi end
    return v
end

---Lista separada por vírgula -> conjunto (minúsculas, só [a-z0-9_]).
---@param s string
---@return table<string, true>, integer
function M.parse_models(s)
    local set, n = {}, 0
    for item in tostring(s or ''):gmatch('[^,%s]+') do
        local name = item:lower()
        if name:match('^[a-z0-9_]+$') and #name <= 32 and not set[name] then
            set[name] = true
            n = n + 1
        end
    end
    return set, n
end

---@param get_string fun(name: string, default: string): string
---@param get_int fun(name: string, default: integer): integer
function M.load(get_string, get_int)
    local d = M.DEFAULTS
    local min_spawn = clamp(get_int('lw_npc_min_spawn_m', d.lw_npc_min_spawn_m), 50, 400)
    local max_spawn = clamp(get_int('lw_npc_max_spawn_m', d.lw_npc_max_spawn_m), min_spawn + 20, 420)
    local peds = M.parse_models(get_string('lw_npc_ped_models', M.DEFAULT_PED_MODELS))
    local vehicles = M.parse_models(get_string('lw_npc_vehicle_models', M.DEFAULT_VEHICLE_MODELS))
    return {
        min_spawn_m = min_spawn,
        max_spawn_m = max_spawn, -- < 424 (escopo OneSync): o jogador relevante assume a posse
        max_snap_m = clamp(get_int('lw_npc_max_snap_m', d.lw_npc_max_snap_m), 10, 1000),
        orphan_grace_ms = clamp(get_int('lw_npc_orphan_grace_ms', d.lw_npc_orphan_grace_ms), 1000, 600000),
        idle_ttl_ms = clamp(get_int('lw_npc_idle_ttl_s', d.lw_npc_idle_ttl_s), 30, 86400) * 1000,
        max_physical = clamp(get_int('lw_npc_max_physical', d.lw_npc_max_physical), 1, 50),
        probe_timeout_ms = clamp(get_int('lw_npc_probe_timeout_ms', d.lw_npc_probe_timeout_ms), 500, 15000),
        dematerialize_timeout_s = clamp(get_int('lw_npc_dematerialize_timeout_s', d.lw_npc_dematerialize_timeout_s), 5, 3600),
        ped_models = peds,
        vehicle_models = vehicles,
    }
end

function M.describe(c)
    local function count(set) local n = 0 for _ in pairs(set) do n = n + 1 end return n end
    return ('spawn=%d..%dm snap=%dm max=%d ttl=%ds modelos=%d peds/%d veículos'):format(
        c.min_spawn_m, c.max_spawn_m, c.max_snap_m, c.max_physical, c.idle_ttl_ms // 1000,
        count(c.ped_models), count(c.vehicle_models))
end

return M
