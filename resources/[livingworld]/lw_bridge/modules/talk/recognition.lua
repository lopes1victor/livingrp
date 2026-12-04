-- Reconhecimento do governador na rua (capacidade recognition): lógica pura da ponte, usada nos dois lados
-- (sem natives e sem require; o cliente carrega pelo require do ox_lib).
--  * cliente: acha um pedestre ambiente do GTA a até 8 m (vivo, humano, não de missão, fora de carro, livre,
--    com linha de visão) e pergunta ao servidor, no máximo a cada 10 s (a janela do sorteio do motor);
--  * servidor: pergunta ao motor (POST /v1/bridge/recognition) com as coordenadas que ELE lê, valida a
--    resposta e devolve ao cliente o tipo da reação e a legenda "Pedestre: <fala>".
-- O motor decide tudo (aprovação da região, chance, tipo, fala, limite por jogador); a ponte só executa.
local M = {}

M.RANGE_M = 8.0
M.CHECK_MS = 2500          -- cliente: procura um pedestre
M.ASK_MS = 10000           -- cliente: no máximo uma pergunta a cada 10 s
M.PENDING_TTL_MS = 8000    -- cliente: resposta que chega depois disso é ignorada (o pedestre já passou)
M.SERVER_RATE_MS = 8000    -- servidor: no máximo uma pergunta por jogador a cada 8 s
M.HTTP_TIMEOUT_MS = 5000
M.CAPTION_MS = 4500
M.CAPTION_MAX_BYTES = 120
M.LINE_MAX_BYTES = 300
M.LABEL = 'Pedestre'
M.KINDS = { greet = true, stare = true, scowl = true, insult = true }

-- Quanto esperar antes de perguntar de novo (ms).
M.HOLD = {
    not_governor = 120000, -- só o governador é reconhecido: os outros jogadores quase não perguntam
    no_poll = 60000,
    cooldown_max = 60000,
    unsupported = 300000, -- motor sem a capacidade (404) ou token recusado (401): todos esperam
    error = 30000,
}

---O pedestre serve? c = { alive, human, mission, in_vehicle, player, busy, los, dist }.
---@param c table
---@return boolean
function M.eligible(c)
    return type(c) == 'table' and c.alive == true and c.human == true and c.mission ~= true and c.in_vehicle ~= true
        and c.player ~= true and c.busy ~= true and c.los == true
        and type(c.dist) == 'number' and c.dist <= M.RANGE_M
end

---O mais perto dos que servem (nil se nenhum).
---@param cands table[]
---@return table?
function M.pick(cands)
    local best
    for _, c in ipairs(type(cands) == 'table' and cands or {}) do
        if M.eligible(c) and (not best or c.dist < best.dist) then best = c end
    end
    return best
end

---Resposta do motor -> { kind, line }, ou nil e o motivo (o `reason` do motor quando não reage).
---@param body any
---@return { kind: string, line: string }?, string?
function M.parse_result(body)
    if type(body) ~= 'table' then return nil, 'invalid_response' end
    if body.react ~= true then
        return nil, type(body.reason) == 'string' and body.reason or 'invalid_response'
    end
    if not M.KINDS[body.kind] then return nil, 'invalid_kind' end
    if type(body.line) ~= 'string' or body.line == '' or #body.line > M.LINE_MAX_BYTES then return nil, 'invalid_line' end
    return { kind = body.kind, line = body.line }
end

---O que o cliente recebe do servidor: { kind, caption } validado.
---@param data any
---@return { kind: string, caption: string }?
function M.parse_reaction(data)
    if type(data) ~= 'table' or not M.KINDS[data.kind] then return nil end
    if type(data.caption) ~= 'string' or data.caption == '' or #data.caption > M.CAPTION_MAX_BYTES then return nil end
    return { kind = data.kind, caption = data.caption }
end

---Quanto o servidor espera antes de perguntar de novo, e se a espera vale para todos os jogadores.
---@param status integer HTTP (0 = sem resposta)
---@param body any
---@return integer ms, boolean all
function M.hold_for(status, body)
    if status == 404 or status == 401 then return M.HOLD.unsupported, true end
    if status == 0 or (type(status) == 'number' and status >= 500) then return M.HOLD.error, true end
    if status ~= 200 or type(body) ~= 'table' then return M.HOLD.error, false end
    if body.react == true then return 0, false end
    if body.reason == 'not_governor' then return M.HOLD.not_governor, false end
    if body.reason == 'no_poll' then return M.HOLD.no_poll, false end
    if body.reason == 'cooldown' then
        local s = tonumber(body.retry_after_s) or 0
        if s ~= s or s < 0 then s = 0 end
        return math.min(M.HOLD.cooldown_max, math.floor(s * 1000)), false
    end
    return 0, false
end

return M
