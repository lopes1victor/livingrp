-- Caminhada a pé (npc.drive_to com on_foot, extensão confront; ADR 0015 §6.3, DIR-05): o ped sem carro
-- anda até um ponto ou atrás de um jogador (a aproximação do executor do atentado, sem salto). Aqui só a
-- parte pura: a intenção do lw:drive e as decisões. As natives ficam no servidor
-- (server/physical/drive.lua, run_walk) e no cliente dono do ped (client/physical/main.lua, op 'walk').
local geo = require 'modules.physical.geo'

local M = {}

-- de quanto em quanto tempo o servidor confere se o jogador seguido andou
M.FOLLOW_EVERY_MS = 5000
-- o jogador andou mais que isto desde o destino publicado: publica de novo
M.FOLLOW_MOVED_M = 10.0
-- passo (TaskGoToEntity / TaskFollowNavMeshToCoord): 1.0 anda, 2.0 corre
M.SPEED = 1.0

---Intenção do lw:drive: andar até o ponto ou, com o ped do jogador no escopo do dono, atrás dele.
---@param dest table { x, y, z }
---@param target_net integer? net id do ped do jogador seguido (nil: só o ponto)
---@param radius number raio de chegada (m)
---@return table
function M.intent(dest, target_net, radius)
    return { op = 'walk', x = dest.x, y = dest.y, z = dest.z, target = target_net, distance = radius, speed = M.SPEED }
end

---Intenção de parar onde está e encarar o jogador (chegou).
---@param target_net integer?
---@param at table { x, y, z }
---@return table
function M.halt(target_net, at)
    return { op = 'walk', stop = true, target = target_net, x = at.x, y = at.y, z = at.z }
end

---O jogador seguido andou o bastante para publicar o destino de novo?
---@param last table destino publicado
---@param now_at table posição atual do jogador
function M.moved(last, now_at)
    return geo.dist(last, now_at) > M.FOLLOW_MOVED_M
end

---Chegou? (distância ao jogador vivo, ou ao ponto)
function M.arrived(remaining, radius)
    return remaining <= radius
end

---A ponte aceita o npc.drive_to a pé deste ped? Só sem carro (com carro, o drive_to de sempre).
---@return boolean ok, string? detail
function M.accepts(has_vehicle)
    if has_vehicle then return false, 'invalid_state' end
    return true
end

---Quem atende o npc.drive_to (revisão delta do #136, R5): 'walk' com on_foot (Drive.run_walk), senão
---'drive' (o carro, Drive.run_drive).
---@param p table payload validado
---@return string
function M.runner(p)
    return p.on_foot and 'walk' or 'drive'
end

---A aceitação do npc.drive_to pelo carro da entidade (make_handler): nil aceita; senão o motivo da
---recusa (a pé com carro: invalid_state; dirigindo sem carro: no_vehicle).
---@param p table payload validado
---@param has_vehicle boolean?
---@return string?
function M.drive_check(p, has_vehicle)
    if p.on_foot then
        local ok, why = M.accepts(has_vehicle)
        if not ok then return why end
        return nil
    end
    if not has_vehicle then return 'no_vehicle' end
    return nil
end

return M
