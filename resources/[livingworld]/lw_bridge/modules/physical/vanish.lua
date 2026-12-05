-- Onde um NPC pode ser visto quando a ponte vai apagá-lo (npc.dematerialize when_hidden). Lógica pura.
--
-- O carro e o ped costumam estar no mesmo lugar, mas nem sempre: o segurança da escolta (capacidade
-- guards) pode estar a pé ao lado do governador, ou sentado em outro carro (o oficial), longe do
-- próprio carro. Apagar olhando só o carro sumia com ele à vista do governador. Regra: só apaga
-- quando TODOS os pontos estão longe de jogadores e fora da vista de todos; e nunca com o ped
-- sentado num veículo que tem jogador a bordo (o mesmo cuidado do passageiro no próprio carro).
local geo = require 'modules.physical.geo'

local M = {}

M.SAME_SPOT_M = 3.0 -- ped a até isto do carro (ou dentro dele): um ponto só

---@param main { x: number, y: number, z: number }? coords da entidade principal (o carro, se existir)
---@param ped { x: number, y: number, z: number }? coords do ped
---@param ped_in_main boolean? o ped está sentado na entidade principal
---@return table[] pontos a vigiar (vazio = nada existe)
function M.points(main, ped, ped_in_main)
    local out = {}
    if main then out[#out + 1] = main end
    if ped and not ped_in_main and (not main or geo.dist(main, ped) > M.SAME_SPOT_M) then
        out[#out + 1] = ped
    end
    return out
end

---Todos os pontos longe de jogadores (near(p) = há jogador perto de p).
---@param points table[]
---@param near fun(p: table): boolean
function M.all_far(points, near)
    for _, p in ipairs(points) do
        if near(p) then return false end
    end
    return true
end

---Algum ponto à vista de alguém (seen(p) = algum jogador vê p).
---@param points table[]
---@param seen fun(p: table): boolean
function M.any_seen(points, seen)
    for _, p in ipairs(points) do
        if seen(p) then return true end
    end
    return false
end

---Nenhuma das entidades no escopo de algum jogador (dono -1 em todas).
---@param owners integer[]
function M.unowned(owners)
    for _, o in ipairs(owners) do
        if o ~= -1 then return false end
    end
    return true
end

return M
