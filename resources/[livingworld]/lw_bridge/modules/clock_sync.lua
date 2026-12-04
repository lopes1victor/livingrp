-- Sincronia do relógio do GTA com a hora virtual do motor (bug 1). Lógica pura.
-- O NPC dorme/trabalha pela hora virtual (UTC) do motor; sem isto o jogo mostra outra hora e o
-- jogador pede corrida de madrugada "às 06:18" para um motorista que o motor acha que dorme.
-- Mapeamento: hora do dia do relógio do jogo = hora do dia UTC da hora virtual.
local time = require 'modules.time'

local M = {}

---Hora do dia (UTC) da hora virtual ISO-8601 do motor.
---@param virtual_iso any
---@return { h: integer, m: integer, s: integer }?
function M.time_of_day(virtual_iso)
    local epoch = time.parse_iso8601(virtual_iso)
    if not epoch then return nil end
    local secs = math.floor(epoch) % 86400
    return { h = secs // 3600, m = (secs % 3600) // 60, s = secs % 60 }
end

---Milissegundos reais por minuto do jogo para a escala do motor (segundos virtuais por segundo real).
---Escala 1 = 60 000 ms (um minuto do jogo por minuto real).
---@param scale any
---@return integer
function M.ms_per_game_minute(scale)
    local sc = tonumber(scale)
    if not sc or sc ~= sc or sc <= 0 then sc = 1 end
    local ms = math.floor(60000 / sc + 0.5)
    if ms < 100 then ms = 100 end
    if ms > 600000 then ms = 600000 end
    return ms
end

---Pacote para o cliente a partir da resposta do /v1/health. Nil se a resposta não serve.
---@param body any
---@return { h: integer, m: integer, s: integer, ms_per_min: integer }?
function M.payload(body)
    if type(body) ~= 'table' or body.ok ~= true then return nil end
    local tod = M.time_of_day(body.virtual_time)
    if not tod then return nil end
    return { h = tod.h, m = tod.m, s = tod.s, ms_per_min = M.ms_per_game_minute(body.time_scale) }
end

return M
