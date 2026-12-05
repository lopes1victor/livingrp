-- Validação dos payloads npc.* (docs/CONTRACT.md v0.1). Lógica pura.
-- Tudo o que vem do motor é dado não confiável: modelo só da lista permitida (convar),
-- coordenadas dentro do mapa, números finitos e limitados, strings curtas e com alfabeto restrito.
local uuid = require 'modules.uuid'
local geo = require 'modules.physical.geo'
local style = require 'modules.physical.style'

local M = {}

M.CREW_MAX = 3 -- ocupantes além do motorista (bancos 0 a 2)

---Banco de passageiro 0..2 (inteiro): o número ou nil.
function M.seat(v)
    local n = math.tointeger(v)
    if not n or n < 0 or n > 2 then return nil end
    return n
end

local function citizenid(v) -- citizenid do Qbox (jogador)
    return type(v) == 'string' and #v >= 1 and #v <= 32 and v:match('^%w+$') ~= nil
end

local function task_id(v)
    return type(v) == 'string' and #v >= 1 and #v <= 64 and v:match('^[%w%-_:%.]+$') ~= nil
end

local function num(v, lo, hi)
    return geo.finite(v) and v >= lo and v <= hi
end

local function base(p)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    if not uuid.is_valid(p.citizen_id) then return nil, 'invalid_citizen_id' end
    if not task_id(p.task_id) then return nil, 'invalid_task_id' end
    return { citizen_id = p.citizen_id:lower(), task_id = p.task_id }
end

---Placa do GTA: até 8 caracteres A-Z, 0-9 e espaço (normalizada em maiúsculas).
function M.plate(v)
    if type(v) ~= 'string' then return nil end
    local p = v:upper()
    if #p < 1 or #p > 8 or not p:match('^[A-Z0-9 ]+$') or not p:match('[A-Z0-9]') then return nil end
    return p
end

local function model(v, allowed)
    if type(v) ~= 'string' or #v > 32 then return nil end
    local m = v:lower()
    if not allowed[m] then return nil end
    return m
end

---@param p any
---@param cfg table config física (modelos permitidos, max_snap_m)
---@return table? normalized, string? err
function M.materialize(p, cfg)
    local out, err = base(p)
    if not out then return nil, err end
    out.ped_model = model(p.ped_model, cfg.ped_models)
    if not out.ped_model then return nil, 'model_not_allowed' end
    local anchor, cerr = geo.coords(p.coords)
    if not anchor then return nil, cerr end
    out.anchor = anchor
    if p.heading ~= nil and not geo.finite(p.heading) then return nil, 'invalid_heading' end
    out.heading = geo.normalize_heading(p.heading or 0.0)
    if not citizenid(p.relevant_citizenid) then return nil, 'invalid_relevant_citizenid' end
    out.relevant_citizenid = p.relevant_citizenid
    if p.max_snap_m ~= nil then
        if not num(p.max_snap_m, 1, cfg.max_snap_m) then return nil, 'invalid_max_snap_m' end
        out.max_snap_m = p.max_snap_m + 0.0
    else
        out.max_snap_m = cfg.max_snap_m + 0.0
    end
    if p.vehicle ~= nil then
        local v = p.vehicle
        if type(v) ~= 'table' then return nil, 'invalid_vehicle' end
        local veh = { model = model(v.model, cfg.vehicle_models), plate = M.plate(v.plate) }
        if not veh.model then return nil, 'model_not_allowed' end
        if not veh.plate then return nil, 'invalid_plate' end
        if v.color ~= nil then
            local c = v.color
            if type(c) ~= 'table' or not num(c.primary, 0, 160) or not num(c.secondary or c.primary, 0, 160) then
                return nil, 'invalid_color'
            end
            veh.color = { primary = math.floor(c.primary), secondary = math.floor(c.secondary or c.primary) }
        end
        local cond = v.condition
        if cond ~= nil then
            if type(cond) ~= 'table' then return nil, 'invalid_condition' end
            if cond.fuel_pct ~= nil and not num(cond.fuel_pct, 0, 100) then return nil, 'invalid_condition' end
            if cond.engine_health ~= nil and not num(cond.engine_health, 0, 1000) then return nil, 'invalid_condition' end
            if cond.body_health ~= nil and not num(cond.body_health, 0, 1000) then return nil, 'invalid_condition' end
            veh.condition = { fuel_pct = cond.fuel_pct, engine_health = cond.engine_health, body_health = cond.body_health }
        end
        out.vehicle = veh
    end
    -- Comboio do governador (fase B, extensão escort): ocupantes sentados desde o nascimento (crew) e
    -- o segurança que nasce no banco de outro NPC (board_citizen_id + board_seat; sem carro próprio).
    if p.crew ~= nil then
        if not out.vehicle or type(p.crew) ~= 'table' or #p.crew > M.CREW_MAX then return nil, 'invalid_crew' end
        local seen, crew, seats = { [out.citizen_id] = true }, {}, {}
        for _, c in ipairs(p.crew) do
            if type(c) ~= 'table' or not uuid.is_valid(c.citizen_id) then return nil, 'invalid_crew' end
            local cid = c.citizen_id:lower()
            local seat = M.seat(c.seat)
            if seen[cid] or not seat or seats[seat] then return nil, 'invalid_crew' end
            local m = model(c.ped_model, cfg.ped_models)
            if not m then return nil, 'model_not_allowed' end
            seen[cid], seats[seat] = true, true
            crew[#crew + 1] = { citizen_id = cid, ped_model = m, seat = seat }
        end
        out.crew = crew
    end
    if p.board_citizen_id ~= nil then
        if out.vehicle or not uuid.is_valid(p.board_citizen_id) then return nil, 'invalid_board' end
        out.board_citizen_id = p.board_citizen_id:lower()
        if out.board_citizen_id == out.citizen_id then return nil, 'invalid_board' end
        out.board_seat = M.seat(p.board_seat)
        if not out.board_seat then return nil, 'invalid_board' end
    elseif p.board_seat ~= nil then
        return nil, 'invalid_board'
    end
    return out
end

---@return table? normalized, string? err
function M.drive_to(p)
    local out, err = base(p)
    if not out then return nil, err end
    local dest, cerr = geo.coords(p.destination)
    if not dest then return nil, 'destination_' .. tostring(cerr) end
    out.destination = dest
    if p.arrive_radius_m ~= nil and not num(p.arrive_radius_m, 1, 200) then return nil, 'invalid_arrive_radius_m' end
    out.arrive_radius_m = (p.arrive_radius_m or 25) + 0.0
    if p.driving_style ~= nil and not style.is_valid(p.driving_style) then return nil, 'invalid_driving_style' end
    out.driving_style = p.driving_style or 'normal'
    if p.target_citizenid ~= nil then
        if not citizenid(p.target_citizenid) then return nil, 'invalid_target_citizenid' end
        out.target_citizenid = p.target_citizenid
    end
    if p.passenger_citizenid ~= nil then
        if not citizenid(p.passenger_citizenid) then return nil, 'invalid_passenger_citizenid' end
        out.passenger_citizenid = p.passenger_citizenid
    end
    if p.park ~= nil and type(p.park) ~= 'boolean' then return nil, 'invalid_park' end
    out.park = p.park
    if p.timeout_s ~= nil and not num(p.timeout_s, 5, 3600) then return nil, 'invalid_timeout_s' end
    out.timeout_s = p.timeout_s
    -- extensão confront (DIR-05): o ped sem carro anda (modules/physical/walk.lua)
    if p.on_foot ~= nil and type(p.on_foot) ~= 'boolean' then return nil, 'invalid_payload' end
    out.on_foot = p.on_foot == true or nil
    return out
end

M.DEFAULT_SEATS = { 1, 2, 0 } -- traseiro esq., traseiro dir., carona (ADR 0002 §6.3)

---npc.wait_for_player { citizen_id, task_id, citizenid, timeout_s, seats? }
---@return table? normalized, string? err
function M.wait_for_player(p)
    local out, err = base(p)
    if not out then return nil, err end
    if not citizenid(p.citizenid) then return nil, 'invalid_citizenid' end
    out.citizenid = p.citizenid
    if not num(p.timeout_s, 1, 600) then return nil, 'invalid_timeout_s' end -- 1..600
    out.timeout_s = p.timeout_s + 0.0
    if p.seats ~= nil then
        if type(p.seats) ~= 'table' or #p.seats < 1 or #p.seats > 7 then return nil, 'invalid_seats' end
        local seats = {}
        for i, s in ipairs(p.seats) do
            -- banco do motorista (-1) nunca: o NPC dirige
            if math.type(s) ~= 'integer' or s < 0 or s > 6 then return nil, 'invalid_seats' end
            seats[i] = s
        end
        out.seats = seats
    else
        out.seats = { table.unpack(M.DEFAULT_SEATS) }
    end
    return out
end

M.ESCORT_DEFAULT_DISTANCE_M = 12.0
M.ESCORT_DEFAULT_TIMEOUT_S = 3600

---npc.escort_follow (extensão escort) { citizen_id, task_id, leader_citizen_id, follow_citizen_id, distance_m?, timeout_s?, protect_citizenid? }
---`protect_citizenid` (capacidade guards): citizenid do Qbox do governador que o segurança protege a pé.
---`follow_citizen_id` é o carro logo à frente (o líder, ou o carro de escolta anterior); ninguém
---segue a si mesmo.
---@return table? normalized, string? err
function M.escort_follow(p)
    local out, err = base(p)
    if not out then return nil, err end
    if not uuid.is_valid(p.leader_citizen_id) then return nil, 'invalid_leader_citizen_id' end
    out.leader_citizen_id = p.leader_citizen_id:lower()
    if out.leader_citizen_id == out.citizen_id then return nil, 'invalid_leader_citizen_id' end
    if not uuid.is_valid(p.follow_citizen_id) then return nil, 'invalid_follow_citizen_id' end
    out.follow_citizen_id = p.follow_citizen_id:lower()
    if out.follow_citizen_id == out.citizen_id then return nil, 'invalid_follow_citizen_id' end
    if p.distance_m ~= nil and not num(p.distance_m, 5, 40) then return nil, 'invalid_distance_m' end
    out.distance_m = (p.distance_m or M.ESCORT_DEFAULT_DISTANCE_M) + 0.0
    if p.timeout_s ~= nil and not num(p.timeout_s, 30, 7200) then return nil, 'invalid_timeout_s' end
    out.timeout_s = p.timeout_s or M.ESCORT_DEFAULT_TIMEOUT_S
    if p.protect_citizenid ~= nil then
        if not citizenid(p.protect_citizenid) then return nil, 'invalid_protect_citizenid' end
        out.protect_citizenid = p.protect_citizenid
    end
    -- formação (fase B): 'ahead' = à frente do líder (viatura da PM, SUV da frente); padrão atrás
    -- 'aboard' (fase C) = o segurança no banco do passageiro do carro do líder (sem carro próprio)
    local pos = p.position or 'behind'
    if pos ~= 'behind' and pos ~= 'ahead' and pos ~= 'aboard' then return nil, 'invalid_position' end
    if pos ~= 'behind' and out.follow_citizen_id ~= out.leader_citizen_id then return nil, 'invalid_position' end
    out.position = pos
    if p.lights ~= nil and type(p.lights) ~= 'boolean' then return nil, 'invalid_lights' end
    out.lights = p.lights == true
    return out
end

---@return table? normalized, string? err
function M.dematerialize(p, cfg)
    local out, err = base(p)
    if not out then return nil, err end
    local mode = p.mode or 'when_hidden'
    if mode ~= 'when_hidden' and mode ~= 'now' then return nil, 'invalid_mode' end
    out.mode = mode
    if p.timeout_s ~= nil and not num(p.timeout_s, 1, 3600) then return nil, 'invalid_timeout_s' end
    out.timeout_s = p.timeout_s or cfg.dematerialize_timeout_s
    if p.away_hint ~= nil then
        local a, aerr = geo.coords(p.away_hint)
        if not a then return nil, 'away_hint_' .. tostring(aerr) end
        out.away_hint = a
    end
    return out
end

return M
