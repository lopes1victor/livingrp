-- Polícia física, Leva 1 (docs/CONTRACT.md, extensão patrol): payloads de npc.patrol e npc.stop_target, a
-- rota em laço da patrulha e o acompanhamento da abordagem. Lógica pura (sem natives): o
-- orquestrador (server/physical/police.lua) mede posições e aplica o que daqui sai.
local uuid = require 'modules.uuid'
local geo = require 'modules.physical.geo'
local style = require 'modules.physical.style'

local M = {}

M.ARRIVE_M = 30.0      -- patrulha: chegou ao ponto da rota a esta distância (passa ao próximo)
M.DISMOUNT_M = 25.0    -- abordagem: a viatura para e o policial desce a esta distância do alvo
M.LOSE_RANGE_M = 300.0 -- abordagem: alvo mais longe que isto (ou sumido) conta como fora de vista
-- Viatura respondendo com sirene: mais rápida e decidida que o "normal" de sempre.
M.RESPONSE = { speed = 24.0, ability = 1.0, aggressiveness = 0.6 }

local function citizenid(v) -- citizenid do Qbox (jogador)
    return type(v) == 'string' and #v >= 1 and #v <= 32 and v:match('^%w+$') ~= nil
end

local function task_id(v)
    return type(v) == 'string' and #v >= 1 and #v <= 64 and v:match('^[%w%-_:%.]+$') ~= nil
end

local function num(v, lo, hi)
    return geo.finite(v) and v >= lo and v <= hi
end

-- inteiro (o JSON pode chegar como float: 300.0 vale, 300.5 não)
local function int(v, lo, hi)
    return num(v, lo, hi) and v == math.floor(v)
end

local function base(p)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    if not uuid.is_valid(p.citizen_id) then return nil, 'invalid_citizen_id' end
    if not task_id(p.task_id) then return nil, 'invalid_task_id' end
    return { citizen_id = p.citizen_id:lower(), task_id = p.task_id }
end

---npc.patrol { citizen_id, task_id, waypoints[2..8], driving_style?, timeout_s? (30..7200, padrão 1800) }
---@return table? normalized, string? err
function M.patrol_payload(p)
    local out, err = base(p)
    if not out then return nil, err end
    local w = p.waypoints
    if type(w) ~= 'table' or #w < 2 or #w > 8 then return nil, 'invalid_waypoints' end
    out.waypoints = {}
    for i = 1, #w do
        local c = geo.coords(w[i])
        if not c then return nil, 'invalid_waypoints' end
        out.waypoints[i] = c
    end
    if p.driving_style ~= nil and not style.is_valid(p.driving_style) then return nil, 'invalid_driving_style' end
    out.driving_style = p.driving_style or 'careful'
    if p.timeout_s ~= nil and not int(p.timeout_s, 30, 7200) then return nil, 'invalid_timeout_s' end
    out.timeout_s = math.floor(p.timeout_s or 1800)
    return out
end

---npc.stop_target { citizen_id, task_id, exatamente um de target_citizen_id | target_citizenid | coords,
---stop_distance_m? (1..10, 3), siren? (true), flee_distance_m? (20..200, 60), lose_sight_s? (5..120, 20),
---timeout_s? (30..900, 300) }
---@return table? normalized, string? err
function M.stop_payload(p)
    local out, err = base(p)
    if not out then return nil, err end
    local n = 0
    if p.target_citizen_id ~= nil then
        if not uuid.is_valid(p.target_citizen_id) then return nil, 'invalid_target' end
        out.target_citizen_id = p.target_citizen_id:lower()
        if out.target_citizen_id == out.citizen_id then return nil, 'invalid_target' end
        n = n + 1
    end
    if p.target_citizenid ~= nil then
        if not citizenid(p.target_citizenid) then return nil, 'invalid_target' end
        out.target_citizenid = p.target_citizenid
        n = n + 1
    end
    if p.coords ~= nil then
        local c = geo.coords(p.coords)
        if not c then return nil, 'invalid_target' end
        out.coords = c
        n = n + 1
    end
    if n ~= 1 then return nil, 'invalid_target' end
    if p.stop_distance_m ~= nil and not num(p.stop_distance_m, 1, 10) then return nil, 'invalid_stop_distance_m' end
    out.stop_distance_m = (p.stop_distance_m or 3) + 0.0
    if p.siren ~= nil and type(p.siren) ~= 'boolean' then return nil, 'invalid_siren' end
    out.siren = p.siren ~= false
    if p.flee_distance_m ~= nil and not num(p.flee_distance_m, 20, 200) then return nil, 'invalid_flee_distance_m' end
    out.flee_distance_m = (p.flee_distance_m or 60) + 0.0
    if p.lose_sight_s ~= nil and not int(p.lose_sight_s, 5, 120) then return nil, 'invalid_lose_sight_s' end
    out.lose_sight_s = math.floor(p.lose_sight_s or 20)
    if p.timeout_s ~= nil and not int(p.timeout_s, 30, 900) then return nil, 'invalid_timeout_s' end
    out.timeout_s = math.floor(p.timeout_s or 300)
    return out
end

---------------------------------------------------------------------------
-- Rota da patrulha: pontos em laço
---------------------------------------------------------------------------
local Route = {}
Route.__index = Route
M.Route = Route

---@param waypoints table[] pontos {x,y,z} (já encostados na rua pelo servidor, se deu)
---@param arrive_m? number
function Route.new(waypoints, arrive_m)
    return setmetatable({ points = waypoints, i = 1, laps = 0, arrive_m = arrive_m or M.ARRIVE_M }, Route)
end

function Route:current()
    return self.points[self.i]
end

---Posição da viatura: devolve o próximo ponto quando chegou ao atual (nil se segue no mesmo).
function Route:observe(pos)
    if not pos or geo.dist2d(pos, self.points[self.i]) > self.arrive_m then return nil end
    self.i = self.i + 1
    if self.i > #self.points then
        self.i = 1
        self.laps = self.laps + 1
    end
    return self.points[self.i]
end

---------------------------------------------------------------------------
-- Abordagem: aproximação de carro, descida, a pé até o alvo
---------------------------------------------------------------------------
local Stop = {}
Stop.__index = Stop
M.Stop = Stop

---@param opts { stop_distance_m: number, flee_distance_m: number, lose_sight_s: integer, fixed?: boolean }
---@param now_ms integer
function Stop.new(opts, now_ms)
    return setmetatable({
        o = opts, phase = 'drive', engaged_at = nil, unseen_since = nil, t0 = now_ms,
    }, Stop)
end

---Desceu da viatura: dali em diante é a pé.
function Stop:on_foot()
    self.phase = 'walk'
end

---Uma observação. `officer` = posição do policial; `target` = posição do alvo (nil = não se sabe
---onde está: sumiu, jogador caiu, fora do escopo). Veredictos:
---  'dismount'    (uma vez) perto o bastante: parar e descer
---  'stopped'     a pé, na distância de abordagem do alvo
---  'target_fled' o alvo se afastou flee_distance_m do ponto em que a abordagem o alcançou
---  'lost_sight'  alvo desconhecido por lose_sight_s seguidos; depois de alcançado (engaged_at), também
---                a mais de LOSE_RANGE_M. Na aproximação, a distância não conta: a viatura pode sair de
---                bem longe (rota no raio do jogador) e ainda estar a caminho.
---@return string?
function Stop:observe(now_ms, officer, target)
    local o = self.o
    local far = (target == nil) or (self.engaged_at ~= nil and officer ~= nil and geo.dist2d(officer, target) > M.LOSE_RANGE_M)
    if far and not o.fixed then
        self.unseen_since = self.unseen_since or now_ms
        if now_ms - self.unseen_since >= o.lose_sight_s * 1000 then return 'lost_sight' end
        return nil
    end
    self.unseen_since = nil
    if not target or not officer then return nil end
    local d = geo.dist2d(officer, target)
    -- alcançou o alvo (dentro do raio de fuga): a partir daqui, ele andar longe é fuga
    if not o.fixed and not self.engaged_at and d <= o.flee_distance_m then self.engaged_at = target end
    if self.engaged_at and geo.dist2d(self.engaged_at, target) > o.flee_distance_m then return 'target_fled' end
    if self.phase == 'drive' and d <= M.DISMOUNT_M then
        self.phase = 'dismount'
        return 'dismount'
    end
    if self.phase == 'walk' and d <= o.stop_distance_m + 1.0 then
        self.phase = 'done'
        return 'stopped'
    end
    return nil
end

return M
