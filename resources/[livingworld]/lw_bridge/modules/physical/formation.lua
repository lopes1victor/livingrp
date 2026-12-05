-- Comboio do governador em formação (F5-18, fase B; CONTRACT.md, extensão escort). Lógica pura.
--
-- Ordem na rua: viatura da PM, SUV da frente, carro oficial (o líder, que dita o ritmo), SUV de trás.
-- Quem vai atrás segue com TaskVehicleEscort (modules/physical/convoy.lua). Quem vai NA FRENTE do
-- líder (position = 'ahead') não pode seguir: precisa ir para onde o líder vai, a uma distância fixa
-- à frente dele. O servidor amostra o mundo a cada 1 s e chama M.ahead(...); a resposta é a intenção
-- (op do lw:drive) que o cliente dono aplica:
--   drive  vai para o destino do líder (o mesmo caminho do GPS), com a velocidade que mantém o vão:
--          perto/atrás demais do lugar dele acelera, longe demais à frente alivia.
--   hold   o líder parou (embarque, chegada) ou ficou muito para trás: para e espera no lugar.
--   creep  o líder parado sem destino e o carro ainda não chegou ao lugar dele: vai devagar até lá.
-- A velocidade é arredondada (SPEED_STEP) para o servidor só republicar quando ela muda de fato.
local geo = require 'modules.physical.geo'

local M = {}

M.SPEED_MIN = 4.0        -- m/s: nunca arrastando no meio do trânsito
M.SPEED_MAX = 34.0       -- m/s: a velocidade de alcance do comboio (Convoy.SPEED.catch_up)
M.SPEED_GAIN = 0.35      -- m/s a mais por metro de vão faltando
M.SPEED_STEP = 2.0       -- arredondamento da velocidade publicada
M.LEADER_STOPPED = 1.5   -- m/s: abaixo disto o líder está parado
M.WAIT_AHEAD_M = 45.0    -- além do lugar: para e espera o líder chegar
M.NEAR_DEST_M = 30.0     -- o líder a isto do destino: os da frente param no lugar deles

---Ordem na rua (da frente para trás) dos papéis do comboio.
M.ORDER = { 'police', 'front', 'official', 'rear' }

---Banco de cada ocupante (o motorista é o -1). SUV: dois seguranças atrás (o carona fica vazio);
---viatura: o 2º PM; oficial: o segurança no banco do passageiro (o governador vai atrás).
M.SEATS = { suv = { 1, 2 }, police = { 0 }, official = { 0 } }

---Distância (m) ao longo da direção do líder: positiva = à frente dele.
---@param leader { x: number, y: number }
---@param heading number heading do líder (GTA)
---@param me { x: number, y: number }
function M.along(leader, heading, me)
    local f = geo.heading_vector(heading)
    return (me.x - leader.x) * f.x + (me.y - leader.y) * f.y
end

local function round_speed(v)
    v = math.max(M.SPEED_MIN, math.min(M.SPEED_MAX, v))
    return math.floor(v / M.SPEED_STEP + 0.5) * M.SPEED_STEP
end

---Lugar do carro à frente do líder (gap_m adiante, na direção dele).
function M.slot_point(leader, heading, gap_m)
    local f = geo.heading_vector(heading)
    return { x = leader.x + f.x * gap_m, y = leader.y + f.y * gap_m, z = leader.z }
end

---Intenção do carro que vai à frente do líder.
---@param o { leader: { coords: table, heading: number, speed: number }, dest?: table, me: { coords: table }, gap_m: number }
---@return { op: 'drive'|'hold'|'creep', speed?: number, x?: number, y?: number, z?: number }
function M.ahead(o)
    local L, gap = o.leader, o.gap_m
    local along = M.along(L.coords, L.heading, o.me.coords)
    local stopped = (L.speed or 0) < M.LEADER_STOPPED
    local dest = o.dest
    local near_dest = dest ~= nil and geo.dist(L.coords, dest) <= M.NEAR_DEST_M + gap
    if dest == nil or near_dest or stopped then
        -- líder parado ou chegando: os da frente param no lugar deles e não passam dele
        if along >= gap * 0.6 then return { op = 'hold' } end
        if stopped then
            local s = M.slot_point(L.coords, L.heading, gap)
            return { op = 'creep', x = s.x, y = s.y, z = s.z, speed = M.SPEED_MIN }
        end
    end
    if along > gap + M.WAIT_AHEAD_M then return { op = 'hold' } end
    if dest == nil then
        local s = M.slot_point(L.coords, L.heading, gap)
        return { op = 'creep', x = s.x, y = s.y, z = s.z, speed = round_speed((L.speed or 0) + M.SPEED_GAIN * (gap - along)) }
    end
    local speed = round_speed((L.speed or 0) + M.SPEED_GAIN * (gap - along))
    return { op = 'drive', x = dest.x, y = dest.y, z = dest.z, speed = speed }
end

-- O líder (carro oficial) também obedece à formação: só parte com ela montada (espera curta, com
-- teto) e alivia quando algum carro ficou fora do lugar. Cada membro é lido como
-- { position = 'ahead'|'behind', gap = m, along = m ao longo da direção do líder, dist = m, seated = bool }.
M.FORM_WAIT_MS = 20000    -- teto da espera na partida: depois disso o oficial sai mesmo assim
M.FORM_SLACK_M = 30.0     -- folga além do vão para o carro contar como "no lugar"
M.LAG_SOFT_M = 25.0       -- além do vão + isto: o líder alivia
M.LAG_HARD_M = 80.0       -- além do vão + isto: o líder quase para (espera o carro chegar)
M.LEADER_SOFT = 0.6       -- fração da velocidade do líder com um carro fora do lugar
M.LEADER_HARD = 0.35

---O membro está no lugar dele na formação?
function M.in_place(m)
    if not m.seated then return false end
    if m.position == 'aboard' then return true end -- segurança no banco do passageiro do oficial
    if m.position == 'ahead' then
        return m.along >= m.gap * 0.5 and m.dist <= m.gap + M.FORM_SLACK_M
    end
    return m.along < 0 and m.dist <= m.gap + M.FORM_SLACK_M
end

---Partir agora? 'go' com todos no lugar ou com o teto da espera vencido; senão 'wait'.
---@param members table[]
---@param waited_ms number
function M.depart(members, waited_ms)
    if waited_ms >= M.FORM_WAIT_MS then return 'go' end
    for _, m in ipairs(members) do
        if not M.in_place(m) then return 'wait' end
    end
    return 'go'
end

---Quanto o membro está fora do lugar (m além do esperado; 0 = no lugar).
function M.lag(m)
    if m.position == 'aboard' then return 0.0 end -- vai no próprio carro oficial
    if m.position == 'ahead' then
        -- o líder alcançou o carro da frente (vão encolhendo): conta o que falta do vão
        return math.max(0.0, m.gap * 0.5 - m.along, m.dist - m.gap - M.FORM_SLACK_M)
    end
    return math.max(0.0, m.dist - m.gap)
end

---Velocidade do líder (m/s) com a formação: a base, aliviada pelo pior atraso. Arredondada.
---@param base number velocidade do estilo de direção do líder
---@param members table[]
function M.leader_speed(base, members)
    local worst = 0.0
    for _, m in ipairs(members) do
        if m.seated then worst = math.max(worst, M.lag(m)) end
    end
    if worst > M.LAG_HARD_M then return round_speed(base * M.LEADER_HARD) end
    if worst > M.LAG_SOFT_M then return round_speed(base * M.LEADER_SOFT) end
    return base -- todos no lugar: o ritmo do próprio estilo, sem republicar
end

---Mudou o bastante para republicar a intenção (rev++)?
function M.changed(prev, nxt)
    if prev == nil then return true end
    if prev.op ~= nxt.op then return true end
    if (prev.speed or 0) ~= (nxt.speed or 0) then return true end
    if prev.x and nxt.x and geo.dist2d(prev, nxt) > 15.0 then return true end
    return false
end

-- Parada em fila no meio-fio (fase C): o carro oficial chegou (leader.curb) e encostou. Cada carro
-- para no lugar dele na fila, ao longo da direção do oficial, no nó de acostamento mais perto desse
-- lugar (Park.curb_point do nó do cliente dono). Sem nó perto (ou o oficial em fila dupla): fila
-- dupla curta onde está, com o pisca-alerta.
M.CURB_SNAP_M = 12.0     -- nó de acostamento mais longe que isto do lugar não vale
M.CURB_SPEED = 4.0       -- m/s até o lugar
M.CURB_STOP_RANGE = 2.5

---Lugar do carro na fila parada: `gap_m` à frente do oficial (ahead) ou atrás dele (behind).
function M.curb_slot(position, leader, heading, gap_m)
    return M.slot_point(leader, heading, position == 'ahead' and gap_m or -gap_m)
end

---Intenção da parada em fila.
---@param o { parked: boolean, slot: table, curb?: table } curb = ponto de acostamento do nó (ou nil)
---@return table intenção lw:drive (op park ou stop)
function M.curb_plan(o)
    local c = o.curb
    if o.parked and type(c) == 'table' and geo.dist2d(c, o.slot) <= M.CURB_SNAP_M then
        return { op = 'park', x = c.x, y = c.y, z = c.z, heading = c.heading, speed = M.CURB_SPEED,
            stop_range = M.CURB_STOP_RANGE }
    end
    return { op = 'stop', hazard = true }
end

return M
