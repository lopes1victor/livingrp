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
local Park = require 'modules.physical.park'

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
--
-- Revisão do #129:
--  * B1: o encosto é do mesmo lado do oficial. O nó vem alinhado à direção do oficial
--    (Park.aligned), e um ponto que ainda caia à esquerda da reta do oficial (outra calçada, canteiro)
--    é recusado: fila dupla curta onde está.
--  * B2: ninguém dá meia-volta para achar o lugar. O lugar nunca fica atrás do carro na direção do
--    oficial: quem passou do lugar (o da frente além do vão, o de trás colado no oficial) para onde
--    está, encostado.
--  * R6: em fila dupla, quem vai à frente não para num cruzamento; avança até o primeiro trecho sem
--    a flag JUNCTION (RoadNode.first_clear), com o pisca-alerta.
-- Rodada 2:
--  * B1: do nó só vale o deslocamento lateral até o meio-fio (Park.lateral); a posição ao longo da via
--    é a do lugar. O nó pode estar metros antes ou depois do lugar (os nós do GTA são esparsos), e
--    encostar no ponto do nó levaria o carro de volta para trás.
--  * R1: a fila dupla fora do cruzamento para à direita do eixo (o nó fica no meio da via).
--  * R3: a SUV de trás ao lado ou à frente do oficial (along > 0) não recebe o lugar em cima dele: o
--    lugar fica pelo menos CURB_BEHIND_MIN_M atrás do oficial.
M.CURB_SNAP_M = 12.0     -- nó de acostamento mais longe que isto do lugar não vale
M.CURB_SPEED = 4.0       -- m/s até o lugar
M.CURB_STOP_RANGE = 2.5
M.CURB_SIDE_TOL_M = 2.5  -- à esquerda da reta do oficial mais que isto: outra calçada (B1)
M.CLEAR_STEPS_M = { 0, 10, 20, 30 } -- fila dupla: trechos examinados à frente do carro (R6)
M.CURB_BEHIND_MIN_M = 6.0 -- lugar de quem vai atrás: no mínimo isto atrás do oficial (um carro)
M.DOUBLE_PARK_RIGHT_M = 2.0 -- fila dupla fora do cruzamento: à direita do eixo da via

---Lugar do carro na fila parada, ao longo da direção do oficial: `gap_m` à frente dele (ahead) ou
---atrás (behind). Com `me` (onde o carro está), o lugar nunca fica atrás do carro (B2).
---@param me? table coords do carro
function M.curb_slot(position, leader, heading, gap_m, me)
    local along = position == 'ahead' and gap_m or -gap_m
    if type(me) == 'table' then along = math.max(along, M.along(leader, heading, me)) end
    if position ~= 'ahead' then along = math.min(along, -M.CURB_BEHIND_MIN_M) end
    return M.slot_point(leader, heading, along)
end

---Intenção da parada em fila.
---@param o { parked: boolean, slot: table, curb?: table, leader?: table, heading?: number } curb = ponto de
---acostamento do nó já alinhado à direção do oficial (ou nil); leader/heading = o oficial parado (B1)
---@return table intenção lw:drive (op park ou stop)
function M.curb_plan(o)
    local c = o.curb
    if o.parked and type(c) == 'table' and geo.dist2d(c, o.slot) <= M.CURB_SNAP_M then
        local side_ok = true
        if type(o.leader) == 'table' and type(o.heading) == 'number' then
            -- direita do heading do GTA = (cos h, sin h), como em Park.right_vector
            local rad = math.rad(o.heading)
            side_ok = (c.x - o.leader.x) * math.cos(rad) + (c.y - o.leader.y) * math.sin(rad) >= -M.CURB_SIDE_TOL_M
        end
        if side_ok then
            local t = c
            if type(o.leader) == 'table' and type(o.heading) == 'number' then
                -- o lugar ao longo da via, com o deslocamento lateral do encosto (B1 da rodada 2)
                local lat = Park.lateral(o.leader, o.heading, c) - Park.lateral(o.leader, o.heading, o.slot)
                local r = Park.right_vector(o.heading)
                t = { x = o.slot.x + r.x * lat, y = o.slot.y + r.y * lat, z = c.z, heading = c.heading }
            end
            return { op = 'park', x = t.x, y = t.y, z = t.z, heading = t.heading, speed = M.CURB_SPEED,
                stop_range = M.CURB_STOP_RANGE }
        end
    end
    return { op = 'stop', hazard = true }
end

---Fila dupla fora do cruzamento (R6): o trecho escolhido por RoadNode.first_clear, à frente do carro.
---@param clear? table { x, y, z, heading, along } (nil = sem nó carregado: para onde está)
---@param ref_heading? number direção do oficial: o nó é alinhado a ela e o carro para à direita do eixo
---@return table intenção lw:drive
function M.double_park_plan(clear, ref_heading)
    if type(clear) ~= 'table' or (tonumber(clear.along) or 0) <= 0 then return { op = 'stop', hazard = true } end
    local n = Park.aligned(clear, ref_heading) or clear
    local t = Park.curb_point(n, M.DOUBLE_PARK_RIGHT_M) or n
    return { op = 'park', x = t.x, y = t.y, z = t.z, heading = t.heading, speed = M.CURB_SPEED,
        stop_range = M.CURB_STOP_RANGE, hazard = true }
end

return M
