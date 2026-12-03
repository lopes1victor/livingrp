-- Geometria e limites do mapa. Lógica pura (tabelas {x,y,z}, sem vector3 nem natives).
local M = {}

-- Limites seguros do mapa de Los Santos/Blaine (ilha principal, com folga).
-- Coordenada fora disso é recusada (motor mandou lixo ou cliente mentiu).
M.BOUNDS = { min_x = -4500.0, max_x = 4600.0, min_y = -4500.0, max_y = 8500.0, min_z = -150.0, max_z = 1500.0 }

local function finite(n)
    return type(n) == 'number' and n == n and n ~= math.huge and n ~= -math.huge
end
M.finite = finite

---Normaliza {x,y,z} (aceita também x/y/z numéricos em string? não: só números) e confere o mapa.
---@param v any
---@return table? coords {x,y,z}, string? err
function M.coords(v)
    if type(v) ~= 'table' then return nil, 'coords ausente' end
    local x, y, z = v.x, v.y, v.z
    if not (finite(x) and finite(y) and finite(z)) then return nil, 'coords inválido' end
    local b = M.BOUNDS
    if x < b.min_x or x > b.max_x or y < b.min_y or y > b.max_y or z < b.min_z or z > b.max_z then
        return nil, 'coords fora do mapa'
    end
    return { x = x + 0.0, y = y + 0.0, z = z + 0.0 }
end

function M.dist(a, b)
    local dx, dy, dz = a.x - b.x, a.y - b.y, (a.z or 0) - (b.z or 0)
    return math.sqrt(dx * dx + dy * dy + dz * dz)
end

function M.dist2d(a, b)
    local dx, dy = a.x - b.x, a.y - b.y
    return math.sqrt(dx * dx + dy * dy)
end

---Heading do GTA (graus, 0 = norte, anti-horário) -> vetor unitário no plano.
function M.heading_vector(h)
    local r = math.rad(h or 0)
    return { x = -math.sin(r), y = math.cos(r) }
end

---Heading (graus 0..360) que aponta de a para b.
function M.heading_to(a, b)
    local h = math.deg(math.atan(-(b.x - a.x), b.y - a.y))
    if h < 0 then h = h + 360 end
    return h
end

function M.normalize_heading(h)
    if not finite(h) then return 0.0 end
    h = h % 360
    return h + 0.0
end

function M.round(n, places)
    local m = 10 ^ (places or 2)
    return math.floor(n * m + 0.5) / m
end

return M
