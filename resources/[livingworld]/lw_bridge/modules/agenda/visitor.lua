-- Agenda do governador (capacidade gov_agenda; ADR 0018 §2.4): lógica pura da ponte, usada nos dois lados
-- (sem natives e sem require; o cliente carrega pelo require do ox_lib).
--  * servidor: pergunta ao motor (GET /v1/bridge/agenda) quem espera o governador no gabinete agora,
--    valida a resposta e manda o visitante ao cliente do governador; confere o ped que o cliente criou
--    (modelo, ponto do gabinete) e, com as coordenadas que ELE lê, conta o comparecimento
--    (POST /v1/bridge/agenda/attend);
--  * cliente: faz o ped aparecer no ponto do gabinete quando o governador chega perto e some com ele
--    quando a reunião acaba ou o governador se afasta.
-- O motor decide tudo (quem vem, quando, por quanto tempo, a falta); a ponte só mostra e repassa.
local M = {}

M.POLL_MS = 15000          -- servidor: o governador com visitante (ou perto da hora)
M.IDLE_POLL_MS = 60000     -- servidor: o governador sem visitante
M.NOT_GOVERNOR_MS = 300000 -- servidor: quem não é o governador quase não pergunta
M.HOLD_MS = 300000         -- servidor: motor sem a capacidade (404) ou token recusado (401)
M.ERROR_MS = 30000
M.HTTP_TIMEOUT_MS = 5000
M.SPAWN_RANGE_M = 60.0     -- cliente: o ped aparece com o governador a até 60 m do ponto
M.DESPAWN_RANGE_M = 90.0   -- e some além de 90 m (histerese)
M.REPORT_SLACK_M = 4.0     -- servidor: o ped informado tem de estar a até 4 m do ponto
M.ATTEND_RANGE_M = 3.0     -- servidor: o governador a até 3 m do visitante conta como presente
M.NAME_MAX_BYTES = 60
M.TITLE_MAX_BYTES = 80
M.STATUSES = { waiting = true, held = true }
M.LABEL = 'Agenda'

local UUID = '^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$'

---@param s any
---@return boolean
function M.is_uuid(s)
    return type(s) == 'string' and #s == 36 and s:match(UUID) ~= nil
end

---Texto seguro para a tela (sem códigos do GTA nem tags) e curto (sem partir caractere UTF-8).
---@param s any
---@param max_bytes integer
---@return string?
function M.clean(s, max_bytes)
    if type(s) ~= 'string' then return nil end
    local t = s:gsub('~[%w_]*~', ' '):gsub('[%c~<>]', ' '):gsub('%s+', ' '):match('^%s*(.-)%s*$')
    if t == '' then return nil end
    if #t > max_bytes then
        local cut = max_bytes
        -- não parte um caractere UTF-8: recua enquanto o byte seguinte for de continuação
        while cut > 0 and (t:byte(cut + 1) or 0) >= 0x80 and (t:byte(cut + 1) or 0) < 0xC0 do cut = cut - 1 end
        t = t:sub(1, cut):match('^(.-)%s*$')
    end
    return t
end

---Resposta do GET /v1/bridge/agenda -> { governor, visitor? }, ou nil e o motivo.
---@param body any
---@return { governor: boolean, visitor: table? }?, string?
function M.parse_state(body)
    if type(body) ~= 'table' then return nil, 'invalid_response' end
    if body.governor ~= true then return { governor = false, visitor = nil } end
    local v = body.visitor
    if v == nil then return { governor = true, visitor = nil } end
    if type(v) ~= 'table' then return nil, 'invalid_visitor' end
    if not M.is_uuid(v.meeting_id) or not M.is_uuid(v.citizen_id) then return nil, 'invalid_visitor' end
    if not M.STATUSES[v.status] then return nil, 'invalid_status' end
    if type(v.ped_model) ~= 'string' or not v.ped_model:match('^[%w_]+$') or #v.ped_model > 40 then return nil, 'invalid_model' end
    local name = M.clean(v.name, M.NAME_MAX_BYTES)
    if not name then return nil, 'invalid_name' end
    return {
        governor = true,
        visitor = {
            meeting_id = v.meeting_id:lower(),
            citizen_id = v.citizen_id:lower(),
            name = name,
            title = M.clean(v.title, M.TITLE_MAX_BYTES),
            ped_model = v.ped_model:lower(),
            status = v.status,
        },
    }
end

---Quanto esperar até a próxima pergunta ao motor (ms), pelo status HTTP e pelo estado lido.
---@param status integer?
---@param state table?
---@return integer
function M.next_poll_ms(status, state)
    if status == 401 or status == 404 then return M.HOLD_MS end
    if status ~= 200 or not state then return M.ERROR_MS end
    if not state.governor then return M.NOT_GOVERNOR_MS end
    return state.visitor and M.POLL_MS or M.IDLE_POLL_MS
end

---O visitante mudou (outro NPC, outra reunião, outro status, ou apareceu/sumiu)?
---@param a table?
---@param b table?
---@return boolean
function M.changed(a, b)
    if a == nil or b == nil then return a ~= b end
    return a.meeting_id ~= b.meeting_id or a.citizen_id ~= b.citizen_id or a.status ~= b.status or a.ped_model ~= b.ped_model
end

local function dist(a, b)
    local dx, dy, dz = a.x - b.x, a.y - b.y, (a.z or 0) - (b.z or 0)
    return math.sqrt(dx * dx + dy * dy + dz * dz)
end
M.dist = dist

---Cliente: o ped deve existir? (histerese entre SPAWN_RANGE_M e DESPAWN_RANGE_M)
---@param visitor table?
---@param player table coords
---@param point table coords do ponto do visitante no gabinete
---@param has_ped boolean
---@return boolean
function M.want_ped(visitor, player, point, has_ped)
    if not visitor or type(player) ~= 'table' or type(point) ~= 'table' then return false end
    local d = dist(player, point)
    if has_ped then return d <= M.DESPAWN_RANGE_M end
    return d <= M.SPAWN_RANGE_M
end

---Servidor: confere o ped que o cliente diz ter criado. `seen` vem de natives do servidor:
---{ exists, owned (o dono da entidade é quem informou), model (hash), coords }. `want_hash`: hash do modelo.
---@param visitor table? o visitante mandado a este jogador
---@param report any { meeting_id, net_id }
---@param seen table?
---@param point table
---@param want_hash integer
---@return boolean ok, string? reason
function M.check_report(visitor, report, seen, point, want_hash)
    if not visitor then return false, 'no_visitor' end
    if type(report) ~= 'table' or report.meeting_id ~= visitor.meeting_id then return false, 'wrong_meeting' end
    if math.type(report.net_id) ~= 'integer' or report.net_id <= 0 then return false, 'invalid_net_id' end
    if type(seen) ~= 'table' or seen.exists ~= true then return false, 'no_entity' end
    if seen.owned ~= true then return false, 'not_owner' end
    if seen.model ~= want_hash then return false, 'wrong_model' end
    if type(seen.coords) ~= 'table' or dist(seen.coords, point) > M.REPORT_SLACK_M then return false, 'too_far' end
    return true
end

---Servidor: o governador está com o visitante (comparecimento)?
---@param visitor table?
---@param gov table? coords do ped do governador
---@param ped table? coords do ped do visitante
---@return boolean
function M.attending(visitor, gov, ped)
    return visitor ~= nil and visitor.status == 'waiting' and type(gov) == 'table' and type(ped) == 'table'
        and dist(gov, ped) <= M.ATTEND_RANGE_M
end

---Aviso ao governador quando o visitante passa a esperar.
---@param visitor table
---@return string
function M.notice(visitor)
    local who = visitor.title and (visitor.name .. ', ' .. visitor.title) or visitor.name
    return who .. ', está esperando no gabinete.'
end

---Cenário do ped: esperando (impaciente) ou na reunião (de pé, conversando).
---@param status string
---@return string
function M.scenario(status)
    return status == 'held' and 'WORLD_HUMAN_STAND_IMPATIENT_UPRIGHT' or 'WORLD_HUMAN_STAND_IMPATIENT'
end

return M
