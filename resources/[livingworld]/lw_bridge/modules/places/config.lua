-- Locais do governo (residência oficial e palácio): dados e escolhas puras (sem natives).
-- Tudo aqui é testável com busted (tests/places_spec.lua); o cliente (client/places.lua) só aplica.
--
-- COORDENADAS: as marcadas `ref` vêm de referência pública (comentários do bob74_ipl, MIT, e das
-- coordenadas de interior do jogo); as marcadas `est` são ESTIMATIVAS dos postos e pontos internos
-- e precisam ser conferidas em jogo (use /lwpos para ler a posição do ped e ajuste aqui).
-- docs/residencia-palacio.md lista cada uma.
local M = {}

---Build mínimo do DLC "A Safehouse in the Hills" (mp2025_02): exige `sv_enforceGameBuild 3717`+.
M.MANSION_BUILD = 3717

local function v4(x, y, z, h) return { x = x, y = y, z = z, h = h or 0.0 } end

---------------------------------------------------------------------------
-- Residências oficiais
---------------------------------------------------------------------------
-- door  = onde o governador aparece (na porta, de frente para ela); inside = dentro da casa.
-- posts = postos fixos dos seguranças. `slot` liga ao gov_staff.slot do motor (papel
--         seguranca_residencia): 1 portão, 2 porta, 3 e 4 jardim.
-- police = viatura da PM parada na porta, com 2 policiais.
M.RESIDENCES = {
    michael = {
        key = 'michael',
        label = 'Casa do Michael (Rockford Hills)',
        min_build = 0,
        interior_id = 166657, -- ref
        door = v4(-816.72, 179.10, 72.15, 270.0), -- est (porta da frente, lado oeste)
        inside = v4(-802.31, 175.06, 72.84, 110.0), -- ref (sala; comentário do bob74_ipl)
        posts = {
            { slot = 1, name = 'portao', label = 'Portão', pos = v4(-844.5, 157.5, 66.0, 20.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 2, name = 'porta', label = 'Porta', pos = v4(-818.4, 176.6, 72.2, 280.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 3, name = 'jardim_1', label = 'Jardim (frente)', pos = v4(-808.0, 190.5, 72.5, 200.0), scenario = 'WORLD_HUMAN_GUARD_PATROL' }, -- est
            { slot = 4, name = 'jardim_2', label = 'Jardim (fundos)', pos = v4(-795.5, 168.0, 72.5, 90.0), scenario = 'WORLD_HUMAN_GUARD_PATROL' }, -- est
        },
        police = {
            car = v4(-823.5, 181.5, 71.9, 20.0), -- est
            model = 'police',
            officers = {
                { pos = v4(-825.8, 180.2, 72.0, 110.0), scenario = 'WORLD_HUMAN_COP_IDLES' }, -- est
                { pos = v4(-821.4, 183.2, 72.0, 200.0), scenario = 'WORLD_HUMAN_STAND_IMPATIENT' }, -- est
            },
        },
    },
    richman = {
        key = 'richman',
        label = 'Richman Villa (Richman Glen)',
        min_build = M.MANSION_BUILD,
        interior_id = 302593, -- ref
        door = v4(-1630.43, 470.85, 128.0, 180.0), -- ref (ponto de referência da mansão do bob74_ipl)
        inside = v4(-1630.43, 470.85, 128.0, 180.0), -- ref
        posts = {
            { slot = 1, name = 'portao', label = 'Portão', pos = v4(-1598.0, 505.0, 117.0, 135.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 2, name = 'porta', label = 'Porta', pos = v4(-1633.5, 466.0, 128.0, 0.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 3, name = 'jardim_1', label = 'Jardim (frente)', pos = v4(-1618.0, 478.0, 127.5, 270.0), scenario = 'WORLD_HUMAN_GUARD_PATROL' }, -- est
            { slot = 4, name = 'jardim_2', label = 'Jardim (fundos)', pos = v4(-1642.0, 489.0, 127.5, 90.0), scenario = 'WORLD_HUMAN_GUARD_PATROL' }, -- est
        },
        police = {
            car = v4(-1624.0, 455.0, 127.0, 0.0), -- est
            model = 'police',
            officers = {
                { pos = v4(-1626.2, 453.4, 127.2, 270.0), scenario = 'WORLD_HUMAN_COP_IDLES' }, -- est
                { pos = v4(-1621.8, 457.0, 127.2, 90.0), scenario = 'WORLD_HUMAN_STAND_IMPATIENT' }, -- est
            },
        },
    },
}

---Ordem de preferência quando o padrão é 'auto': a mansão se o build deixar, senão a casa do Michael.
M.RESIDENCE_ORDER = { 'richman', 'michael' }
M.FALLBACK_RESIDENCE = 'michael'

---Modelos dos peds locais.
M.GUARD_MODEL = 's_m_m_highsec_01'
M.COP_MODEL = 'csb_cop'

---@param build integer? número do build do jogo (GetGameBuildNumber)
---@param preferred string? 'auto' (padrão), 'richman' ou 'michael'
---@return string key, string reason 'auto' | 'preferred' | 'build_too_low' | 'unknown'
function M.pick_residence(build, preferred)
    build = tonumber(build) or 0
    preferred = (preferred or 'auto'):lower()
    local function allowed(key) return build >= M.RESIDENCES[key].min_build end
    if preferred ~= 'auto' then
        if not M.RESIDENCES[preferred] then
            -- nome desconhecido: cai no automático (não quebra o servidor por erro de digitação)
            local key = M.pick_residence(build, 'auto')
            return key, 'unknown'
        end
        if allowed(preferred) then return preferred, 'preferred' end
        return M.FALLBACK_RESIDENCE, 'build_too_low'
    end
    for _, key in ipairs(M.RESIDENCE_ORDER) do
        if allowed(key) then return key, 'auto' end
    end
    return M.FALLBACK_RESIDENCE, 'auto'
end

---------------------------------------------------------------------------
-- Palácio: fachada (entrada) e gabinete (escritório executivo)
---------------------------------------------------------------------------
M.FACADES = {
    rockford = {
        key = 'rockford',
        label = 'Palácio do Governo (Prefeitura de Rockford Hills)',
        pos = v4(-544.9, -204.4, 38.2, 210.0), -- est (degraus da prefeitura; perto do spawn padrão do qbx_core)
    },
    davis = {
        key = 'davis',
        label = 'Palácio do Governo (Tribunal de Davis)',
        pos = v4(360.9, -1584.7, 29.3, 320.0), -- est (aproximação: delegacia de Davis; sem interior vanilla)
    },
}
M.FALLBACK_FACADE = 'rockford'

---Gabinete: escritório executivo do Finance & Felony (bob74_ipl dlc_finance), tema sóbrio e sem "swag".
---`export` é o nome do export do bob74_ipl; `theme` a chave em Style.Theme.
M.OFFICES = {
    arcadius = {
        key = 'arcadius',
        label = 'Gabinete do Governador (Arcadius Business Centre)',
        export = 'GetFinanceOffice1Object',
        theme = 'classical',
        entry = v4(-141.20, -620.91, 168.82, 270.0), -- ref (comentário do bob74_ipl)
        desk = v4(-139.1, -631.4, 168.82, 90.0), -- est
        reception = v4(-143.6, -623.2, 168.82, 270.0), -- est
        staff = {
            { name = 'recepcionista', label = 'Recepcionista', model = 'a_f_y_business_02', pos = v4(-143.6, -623.2, 168.82, 270.0), scenario = 'WORLD_HUMAN_CLIPBOARD' }, -- est
            { name = 'assessor', label = 'Assessor', model = 'a_m_m_business_01', pos = v4(-141.0, -628.4, 168.82, 0.0), scenario = 'WORLD_HUMAN_STAND_MOBILE' }, -- est
        },
    },
    maze = {
        key = 'maze',
        label = 'Gabinete do Governador (Maze Bank Tower)',
        export = 'GetFinanceOffice2Object',
        theme = 'conservative',
        entry = v4(-75.85, -826.99, 243.39, 70.0), -- ref (comentário do bob74_ipl)
        desk = v4(-78.5, -811.9, 243.39, 160.0), -- est
        reception = v4(-72.8, -824.0, 243.39, 70.0), -- est
        staff = {
            { name = 'recepcionista', label = 'Recepcionista', model = 'a_f_y_business_02', pos = v4(-72.8, -824.0, 243.39, 70.0), scenario = 'WORLD_HUMAN_CLIPBOARD' }, -- est
            { name = 'assessor', label = 'Assessor', model = 'a_m_m_business_01', pos = v4(-77.0, -815.5, 243.39, 160.0), scenario = 'WORLD_HUMAN_STAND_MOBILE' }, -- est
        },
    },
}
M.FALLBACK_OFFICE = 'arcadius'

local function pick(tbl, fallback, wanted)
    wanted = (wanted or ''):lower()
    if tbl[wanted] then return tbl[wanted], wanted end
    return tbl[fallback], fallback
end

---@return table facade, string key
function M.pick_facade(wanted) return pick(M.FACADES, M.FALLBACK_FACADE, wanted) end

---@return table office, string key
function M.pick_office(wanted) return pick(M.OFFICES, M.FALLBACK_OFFICE, wanted) end

---Seguranças da residência por slot, para ligar a lista do motor (guards: { slot, citizen_id, name }) aos postos.
---@param residence table uma entrada de M.RESIDENCES
---@param guards table[]? lista do motor; nil/vazia = postos sem identidade (seguranças anônimos)
---@return table[] posts { id, slot, name, label, pos, scenario, citizen_id?, display_name? }
function M.assign_posts(residence, guards)
    local by_slot = {}
    for _, g in ipairs(guards or {}) do
        local slot = tonumber(g.slot)
        if slot and g.citizen_id then by_slot[slot] = g end
    end
    local out = {}
    for _, p in ipairs(residence.posts) do
        local g = by_slot[p.slot]
        out[#out + 1] = {
            id = ('%s:%s'):format(residence.key, p.name),
            slot = p.slot, name = p.name, label = p.label, pos = p.pos, scenario = p.scenario,
            citizen_id = g and g.citizen_id or nil,
            display_name = g and g.name or nil,
        }
    end
    return out
end

return M
