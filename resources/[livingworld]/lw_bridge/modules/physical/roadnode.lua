-- Propriedades dos nós de estrada do GTA e a escolha do nó de destino. Lógica pura (o cliente
-- mede com natives e chama daqui; o servidor e os testes usam as mesmas regras).
--
-- Flags de GET_VEHICLE_NODE_PROPERTIES (eVehicleNodeProperties, docs.fivem.net / citizenfx/natives,
-- PATHFIND/GetVehicleNodeProperties.md): OFF_ROAD = 1, ON_PLAYERS_ROAD = 2, NO_BIG_VEHICLES = 4,
-- SWITCHED_OFF = 8, TUNNEL_OR_INTERIOR = 16, LEADS_TO_DEAD_END = 32, HIGHWAY = 64, JUNCTION = 128,
-- TRAFFIC_LIGHT = 256, GIVE_WAY = 512, WATER = 1024.
--
-- Teste ao vivo de 04/12 (Carlos, PICKUP_PLAYER): o carro nascia na via expressa elevada (z ~6 m acima
-- do jogador, 17 m/s) e a tarefa longrange o levava para longe até sair do escopo OneSync. Nó de
-- rodovia não serve para nascer nem para encostar perto de quem está na rua.
local M = {}

M.FLAG_OFF_ROAD = 1
M.FLAG_SWITCHED_OFF = 8
M.FLAG_TUNNEL = 16
M.FLAG_HIGHWAY = 64
M.FLAG_JUNCTION = 128
M.FLAG_WATER = 1024

-- Destino: nó mais que isto acima/abaixo do ponto pedido é outro nível (viaduto, via elevada, túnel).
M.MAX_DEST_DZ_M = 8.0

local function int(v)
    if type(v) ~= 'number' or v ~= v or v == math.huge or v == -math.huge then return nil end
    return math.floor(v)
end

---O nó tem a flag?
---@param flags any
---@param bit integer
---@return boolean
function M.has(flags, bit)
    local f = int(flags)
    return f ~= nil and f >= 0 and (f & bit) ~= 0
end

---Nó de rodovia/via expressa (HIGHWAY, ou túnel de via expressa)?
function M.is_highway(flags)
    return M.has(flags, M.FLAG_HIGHWAY)
end

---Cruzamento (JUNCTION)?
function M.is_junction(flags)
    return M.has(flags, M.FLAG_JUNCTION)
end

---Fila dupla fora do cruzamento (revisão do #129, R6): entre as amostras ao longo da direção do
---carro (em ordem: onde ele está, depois à frente), a primeira cujo nó não é cruzamento.
---@param samples { along: number, node?: table }[] node = { x, y, z, heading, flags }
---@return table? { x, y, z, heading, along }
function M.first_clear(samples)
    for _, s in ipairs(type(samples) == 'table' and samples or {}) do
        local n = s.node
        if type(n) == 'table' and int(n.flags) ~= nil and not M.is_junction(n.flags) then
            return { x = n.x, y = n.y, z = n.z, heading = n.heading, along = s.along }
        end
    end
    return nil
end

---Escolhe o nó de destino entre os mais próximos do ponto pedido (em ordem de proximidade):
---o primeiro que não é rodovia nem está em outro nível; senão o primeiro que não é rodovia;
---senão o mais próximo (melhor que nada).
---@param nodes { x: number, y: number, z: number, heading?: number, flags?: integer }[]
---@param dest { x: number, y: number, z: number }
---@param max_dz? number
---@return table? node
function M.pick_dest(nodes, dest, max_dz)
    if type(nodes) ~= 'table' or #nodes == 0 then return nil end
    max_dz = max_dz or M.MAX_DEST_DZ_M
    local dz_ok = function(n) return type(dest) ~= 'table' or type(dest.z) ~= 'number' or math.abs(n.z - dest.z) <= max_dz end
    for _, n in ipairs(nodes) do
        if not M.is_highway(n.flags) and dz_ok(n) then return n end
    end
    for _, n in ipairs(nodes) do
        if not M.is_highway(n.flags) then return n end
    end
    return nodes[1]
end

return M
