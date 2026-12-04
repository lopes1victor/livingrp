-- lw_bridge (servidor): sinal de expressividade do NPC. Grava o state bag `lw:expr` (replicado) na
-- entidade do ped; cada cliente perto aplica (client/expression.lua). O valor some depois da duração (um
-- cliente que chega depois não repete uma expressão velha). O cliente dono da entidade CONSEGUE gravar
-- state bag replicado nela: o servidor guarda o último sinal que gravou por entidade e desfaz qualquer
-- outro valor (volta o dele, ou limpa).
-- Reutilizável: a conversa presencial (server/talk.lua) usa; o reconhecimento na rua usará `express`.
-- Convar: lw_expression_enabled (1). Para desligar também a API do cliente, use `setr`.
local Expression = require 'modules.talk.expression'

local M = {}

local seq = 0
-- Reações (kind) do servidor também respeitam o cooldown por ped (a fala e a escuta não).
local react_cooldown = Expression.Cooldown.new(Expression.REACT_COOLDOWN_MS)
local CLEAR_SLACK_MS = 1000
-- [entidade] = último sinal gravado pelo servidor (o guarda compara com o valor do bag).
local written = {}

-- Guarda: valor do bag que não é o último sinal do servidor (escrito por um cliente) é desfeito.
-- O FiveM pode chamar o handler ANTES de gravar o valor novo: regravar ali seria sobrescrito em seguida.
-- Então a correção vai para o próximo tick (SetTimeout 0), relendo o bag e só regravando se ainda for
-- diferente do que o servidor gravou.
local function same(a, b)
    if a == nil and b == nil then return true end
    return Expression.same_signal(a, b)
end

AddStateBagChangeHandler(Expression.BAG, nil, function(bag, _key, value)
    local ent = GetEntityFromStateBagName(bag)
    if not ent or ent == 0 or same(value, written[ent]) then return end
    SetTimeout(0, function()
        if not DoesEntityExist(ent) then return end
        local mine = written[ent]
        if same(Entity(ent).state[Expression.BAG], mine) then return end
        Entity(ent).state:set(Expression.BAG, mine, true)
    end)
end)

AddEventHandler('entityRemoved', function(ent) written[ent] = nil end)

function M.enabled()
    return GetConvarInt('lw_expression_enabled', 1) == 1
end

---Manda o NPC (ped em rede) se expressar.
---@param ped_net integer net id do ped
---@param spec { tone?: string, mood?: string, kind?: string, context?: string, speech?: string[], target_src?: integer, duration_ms?: number, talking?: boolean }
---@return boolean ok, string? why
function M.express(ped_net, spec)
    if not M.enabled() then return false, 'disabled' end
    if math.type(ped_net) ~= 'integer' then return false, 'invalid_ped' end
    local ent = NetworkGetEntityFromNetworkId(ped_net)
    if not ent or ent == 0 or not DoesEntityExist(ent) or GetEntityType(ent) ~= 1 then return false, 'invalid_ped' end
    local reactive = type(spec) == 'table' and spec.kind ~= nil and spec.kind ~= 'listen'
    local now = GetGameTimer()
    if reactive then
        local ok, why = react_cooldown:start(ped_net, now)
        if not ok then return false, why end
        react_cooldown:finish(ped_net)
        react_cooldown:prune(now)
    end
    local sig, err = Expression.signal(seq + 1, spec)
    if not sig then return false, err end
    seq = sig.seq
    written[ent] = sig
    Entity(ent).state:set(Expression.BAG, sig, true)
    SetTimeout(sig.duration_ms + CLEAR_SLACK_MS, function()
        if written[ent] ~= sig then return end -- já veio outro sinal
        written[ent] = nil
        if DoesEntityExist(ent) then Entity(ent).state:set(Expression.BAG, nil, true) end
    end)
    return true
end

return M
