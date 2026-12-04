-- Erro Lua num comando físico (pcall do orquestrador, server/physical/main.lua). Lógica pura: os
-- efeitos (apagar entidades, soltar a entrada, responder) vêm injetados.
local Fsm = require 'modules.physical.fsm'
local ErrText = require 'modules.errtext'

local M = {}

---@param entry table entrada física do cidadão
---@param job table comando que quebrou
---@param err any erro capturado pelo pcall
---@param fx { delete: fun(ped: integer?, veh: integer?), drop_entry: fun(entry: table), finish: fun(entry: table, job: table, status: string, detail?: string, data?: table) }
function M.handle(entry, job, err, fx)
    -- Materialização que quebrou no meio: não deixa entidade nem entrada zumbi em SPAWNING
    -- (contaria na capacidade e a entidade ficaria no mundo sem dono no registro).
    if not job.done and entry.job == job and entry.state == Fsm.S.SPAWNING then
        pcall(fx.delete, entry.ped, entry.veh)
        entry.ped, entry.veh, entry.has_vehicle = nil, nil, nil
        entry.state = Fsm.S.IDLE
        fx.drop_entry(entry)
    end
    -- detail fica o código estável; o texto (curto, saneado) vai em data.error para o motor
    fx.finish(entry, job, 'failed', 'bridge_internal_error', { error = ErrText.sanitize(err) })
end

return M
