-- Leitura e saneamento das convars da ponte. Lógica pura: as funções de leitura são injetadas
-- (no servidor: GetConvar / GetConvarInt).
local M = {}

M.DEFAULTS = {
    lw_engine_url = 'http://127.0.0.1:4100',
    lw_position_interval_ms = 5000,
    lw_event_queue_max = 1000,
    lw_event_batch_size = 50,
    lw_backoff_base_ms = 1000,
    lw_backoff_max_ms = 30000,
    lw_poll_wait_s = 25,
    lw_money_max_cents = 1000000000, -- 10 milhões de unidades por operação
    lw_bank_statement = 1,
    lw_money_kvp_ttl_days = 30, -- retenção das idempotency_key aplicadas (KVP money:*)
    lw_deadline_grace_s = 2,    -- tolerância de relógio no deadline
    lw_debug = 0,
    lw_sync_game_clock = 0,      -- 1 = força o relógio do jogo à hora virtual do motor (bug 1)
    lw_sync_game_clock_s = 60,
}

local function clamp(v, lo, hi)
    if v < lo then return lo end
    if v > hi then return hi end
    return v
end

---@param get_string fun(name: string, default: string): string
---@param get_int fun(name: string, default: integer): integer
---@return table cfg
function M.load(get_string, get_int)
    local d = M.DEFAULTS
    local url = get_string('lw_engine_url', d.lw_engine_url)
    url = (url or ''):gsub('%s+', ''):gsub('/+$', '')
    if not url:match('^https?://') then url = d.lw_engine_url end

    local token = get_string('lw_engine_token', '') or ''
    return {
        engine_url = url,
        token = token,
        position_interval_ms = clamp(get_int('lw_position_interval_ms', d.lw_position_interval_ms), 1000, 600000),
        event_queue_max = clamp(get_int('lw_event_queue_max', d.lw_event_queue_max), 10, 100000),
        event_batch_size = clamp(get_int('lw_event_batch_size', d.lw_event_batch_size), 1, 500),
        backoff_base_ms = clamp(get_int('lw_backoff_base_ms', d.lw_backoff_base_ms), 100, 60000),
        backoff_max_ms = clamp(get_int('lw_backoff_max_ms', d.lw_backoff_max_ms), 1000, 600000),
        poll_wait_s = clamp(get_int('lw_poll_wait_s', d.lw_poll_wait_s), 1, 55),
        money_max_cents = clamp(get_int('lw_money_max_cents', d.lw_money_max_cents), 100, 2 ^ 53),
        bank_statement = get_int('lw_bank_statement', d.lw_bank_statement) ~= 0,
        money_kvp_ttl_days = clamp(get_int('lw_money_kvp_ttl_days', d.lw_money_kvp_ttl_days), 1, 3650),
        deadline_grace_s = clamp(get_int('lw_deadline_grace_s', d.lw_deadline_grace_s), 0, 60),
        debug = get_int('lw_debug', d.lw_debug) ~= 0,
        sync_game_clock = get_int('lw_sync_game_clock', d.lw_sync_game_clock) ~= 0,
        sync_game_clock_s = clamp(get_int('lw_sync_game_clock_s', d.lw_sync_game_clock_s), 10, 3600),
    }
end

---Resumo seguro para log: o token NUNCA aparece, só se está definido.
---@param cfg table
---@return string
function M.describe(cfg)
    return ('motor=%s token=%s posição=%dms fila=%d lote=%d wait=%ds'):format(
        cfg.engine_url, (cfg.token ~= '' and 'definido' or 'AUSENTE'), cfg.position_interval_ms,
        cfg.event_queue_max, cfg.event_batch_size, cfg.poll_wait_s)
end

return M
