-- Validação dos payloads npc.* (docs/CONTRACT.md v0.1). Lógica pura.
-- Tudo o que vem do motor é dado não confiável: modelo só da lista permitida (convar),
-- coordenadas dentro do mapa, números finitos e limitados, strings curtas e com alfabeto restrito.
local uuid = require 'modules.uuid'
local geo = require 'modules.physical.geo'
local style = require 'modules.physical.style'

local M = {}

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
    if type(p) ~= 'table' then return nil, 'payload ausente' end
    if not uuid.is_valid(p.citizen_id) then return nil, 'citizen_id inválido' end
    if not task_id(p.task_id) then return nil, 'task_id inválido' end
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
    if not out.ped_model then return nil, 'ped_model não permitido' end
    local anchor, cerr = geo.coords(p.coords)
    if not anchor then return nil, cerr end
    out.anchor = anchor
    if p.heading ~= nil and not geo.finite(p.heading) then return nil, 'heading inválido' end
    out.heading = geo.normalize_heading(p.heading or 0.0)
    if not citizenid(p.relevant_citizenid) then return nil, 'relevant_citizenid inválido' end
    out.relevant_citizenid = p.relevant_citizenid
    if p.max_snap_m ~= nil then
        if not num(p.max_snap_m, 1, cfg.max_snap_m) then return nil, 'max_snap_m inválido' end
        out.max_snap_m = p.max_snap_m + 0.0
    else
        out.max_snap_m = cfg.max_snap_m + 0.0
    end
    if p.vehicle ~= nil then
        local v = p.vehicle
        if type(v) ~= 'table' then return nil, 'vehicle inválido' end
        local veh = { model = model(v.model, cfg.vehicle_models), plate = M.plate(v.plate) }
        if not veh.model then return nil, 'vehicle.model não permitido' end
        if not veh.plate then return nil, 'vehicle.plate inválida' end
        if v.color ~= nil then
            local c = v.color
            if type(c) ~= 'table' or not num(c.primary, 0, 160) or not num(c.secondary or c.primary, 0, 160) then
                return nil, 'vehicle.color inválida'
            end
            veh.color = { primary = math.floor(c.primary), secondary = math.floor(c.secondary or c.primary) }
        end
        local cond = v.condition
        if cond ~= nil then
            if type(cond) ~= 'table' then return nil, 'vehicle.condition inválida' end
            if cond.fuel_pct ~= nil and not num(cond.fuel_pct, 0, 100) then return nil, 'fuel_pct inválido' end
            if cond.engine_health ~= nil and not num(cond.engine_health, 0, 1000) then return nil, 'engine_health inválido' end
            if cond.body_health ~= nil and not num(cond.body_health, 0, 1000) then return nil, 'body_health inválido' end
            veh.condition = { fuel_pct = cond.fuel_pct, engine_health = cond.engine_health, body_health = cond.body_health }
        end
        out.vehicle = veh
    end
    return out
end

---@return table? normalized, string? err
function M.drive_to(p)
    local out, err = base(p)
    if not out then return nil, err end
    local dest, cerr = geo.coords(p.destination)
    if not dest then return nil, 'destination: ' .. tostring(cerr) end
    out.destination = dest
    if p.arrive_radius_m ~= nil and not num(p.arrive_radius_m, 1, 200) then return nil, 'arrive_radius_m inválido' end
    out.arrive_radius_m = (p.arrive_radius_m or 25) + 0.0
    if p.driving_style ~= nil and not style.is_valid(p.driving_style) then return nil, 'driving_style inválido' end
    out.driving_style = p.driving_style or 'normal'
    if p.target_citizenid ~= nil then
        if not citizenid(p.target_citizenid) then return nil, 'target_citizenid inválido' end
        out.target_citizenid = p.target_citizenid
    end
    if p.passenger_citizenid ~= nil then
        if not citizenid(p.passenger_citizenid) then return nil, 'passenger_citizenid inválido' end
        out.passenger_citizenid = p.passenger_citizenid
    end
    if p.park ~= nil and type(p.park) ~= 'boolean' then return nil, 'park inválido' end
    out.park = p.park
    if p.timeout_s ~= nil and not num(p.timeout_s, 5, 3600) then return nil, 'timeout_s inválido' end
    out.timeout_s = p.timeout_s
    return out
end

M.DEFAULT_SEATS = { 1, 2, 0 } -- traseiro esq., traseiro dir., carona (ADR 0002 §6.3)

---npc.wait_for_player { citizen_id, task_id, citizenid, timeout_s, seats? }
---@return table? normalized, string? err
function M.wait_for_player(p)
    local out, err = base(p)
    if not out then return nil, err end
    if not citizenid(p.citizenid) then return nil, 'citizenid inválido' end
    out.citizenid = p.citizenid
    if not num(p.timeout_s, 1, 600) then return nil, 'timeout_s inválido (1..600)' end
    out.timeout_s = p.timeout_s + 0.0
    if p.seats ~= nil then
        if type(p.seats) ~= 'table' or #p.seats < 1 or #p.seats > 7 then return nil, 'seats inválido' end
        local seats = {}
        for i, s in ipairs(p.seats) do
            -- banco do motorista (-1) nunca: o NPC dirige
            if math.type(s) ~= 'integer' or s < 0 or s > 6 then return nil, 'seats inválido' end
            seats[i] = s
        end
        out.seats = seats
    else
        out.seats = { table.unpack(M.DEFAULT_SEATS) }
    end
    return out
end

---@return table? normalized, string? err
function M.dematerialize(p, cfg)
    local out, err = base(p)
    if not out then return nil, err end
    local mode = p.mode or 'when_hidden'
    if mode ~= 'when_hidden' and mode ~= 'now' then return nil, 'mode inválido' end
    out.mode = mode
    if p.timeout_s ~= nil and not num(p.timeout_s, 1, 3600) then return nil, 'timeout_s inválido' end
    out.timeout_s = p.timeout_s or cfg.dematerialize_timeout_s
    if p.away_hint ~= nil then
        local a, aerr = geo.coords(p.away_hint)
        if not a then return nil, 'away_hint: ' .. tostring(aerr) end
        out.away_hint = a
    end
    return out
end

return M
