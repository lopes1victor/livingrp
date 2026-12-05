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
-- posts = postos fixos dos seguranças, em dados: acrescentar um posto é acrescentar uma linha (e um
--         segurança no seed do motor, com o mesmo slot). `slot` liga ao gov_staff.slot do motor (papel
--         seguranca_residencia, 1 a 9); `name` é o posto devolvido por GET /v1/bridge/residence.
--         patrol = pontos da ronda (o segurança anda entre eles e para um instante em cada).
-- police = viatura da PM parada na porta, com 2 policiais.
M.RESIDENCES = {
    michael = {
        key = 'michael',
        label = 'Casa do Michael (Rockford Hills)',
        min_build = 0,
        interior_id = 166657, -- ref
        door = v4(-818.2, 178.6, 72.2, 290.0), -- est (alpendre, fora da folha da porta; a dobradiça fica em -816.72, 179.10)
        inside = v4(-802.31, 175.06, 72.84, 110.0), -- ref (sala; comentário do bob74_ipl)
        posts = {
            -- portão (pivô em -844.05, 155.96): dentro, ao lado da pista que o comboio usa, nunca no vão
            { slot = 1, name = 'portao_1', label = 'Portão (esquerda)', pos = v4(-842.7, 162.2, 66.0, 165.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 2, name = 'portao_2', label = 'Portão (direita)', pos = v4(-837.7, 156.0, 66.0, 90.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 3, name = 'porta_1', label = 'Porta (sul)', pos = v4(-818.3, 175.4, 72.2, 285.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 4, name = 'porta_2', label = 'Porta (norte)', pos = v4(-820.0, 180.0, 72.2, 290.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 5, name = 'jardim', label = 'Jardim da frente', pos = v4(-822.5, 170.0, 72.2, 0.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-822.5, 170.0, 72.2), v4(-826.0, 162.0, 71.6) } },
            { slot = 6, name = 'fundos', label = 'Fundos (piscina)', pos = v4(-790.0, 181.0, 72.4, 270.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-790.0, 181.0, 72.4), v4(-788.5, 170.0, 72.4) } },
            -- a garagem fica a leste-nordeste da porta (-811.65, 187.49): o posto fica na saída, fora dela
            { slot = 7, name = 'garagem', label = 'Garagem', pos = v4(-815.0, 190.0, 72.3, 150.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 8, name = 'lateral', label = 'Lateral da casa', pos = v4(-812.0, 166.5, 72.3, 10.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-812.0, 166.5, 72.3), v4(-803.0, 163.0, 72.4) } },
        },
        police = {
            car = v4(-823.5, 181.5, 71.9, 20.0), -- est
            model = 'police',
            officers = {
                { pos = v4(-825.8, 180.2, 72.0, 110.0), scenario = 'WORLD_HUMAN_COP_IDLES' }, -- est
                { pos = v4(-821.4, 183.2, 72.0, 200.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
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
        -- Tudo abaixo é est e SÓ vale com o build 3717 (decisão do dono do servidor); calibrar com /lwpos.
        posts = {
            { slot = 1, name = 'portao_1', label = 'Portão (esquerda)', pos = v4(-1598.0, 505.0, 117.0, 135.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 2, name = 'portao_2', label = 'Portão (direita)', pos = v4(-1593.5, 499.5, 117.0, 135.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 3, name = 'porta_1', label = 'Porta (esquerda)', pos = v4(-1633.5, 466.0, 128.0, 0.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 4, name = 'porta_2', label = 'Porta (direita)', pos = v4(-1627.0, 466.0, 128.0, 0.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 5, name = 'jardim', label = 'Jardim da frente', pos = v4(-1618.0, 478.0, 127.5, 270.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-1618.0, 478.0, 127.5), v4(-1612.0, 486.0, 127.5) } },
            { slot = 6, name = 'fundos', label = 'Fundos', pos = v4(-1642.0, 489.0, 127.5, 90.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-1642.0, 489.0, 127.5), v4(-1646.0, 497.0, 127.5) } },
            { slot = 7, name = 'garagem', label = 'Garagem', pos = v4(-1650.0, 462.0, 127.5, 90.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
            { slot = 8, name = 'lateral', label = 'Lateral', pos = v4(-1615.0, 455.0, 127.5, 0.0), scenario = 'WORLD_HUMAN_GUARD_STAND', -- est
                patrol = { v4(-1615.0, 455.0, 127.5), v4(-1608.0, 448.0, 127.5) } },
        },
        police = {
            car = v4(-1624.0, 455.0, 127.0, 0.0), -- est
            model = 'police',
            officers = {
                { pos = v4(-1626.2, 453.4, 127.2, 270.0), scenario = 'WORLD_HUMAN_COP_IDLES' }, -- est
                { pos = v4(-1621.8, 457.0, 127.2, 90.0), scenario = 'WORLD_HUMAN_GUARD_STAND' }, -- est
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
-- Uma fachada só: a prefeitura de Rockford Hills. A coordenada é a mesma do lugar `palacio` do motor
-- (engine/src/domain/government/palace.ts; um teste confere que as duas batem) e do fim do prólogo. A delegacia
-- de Davis NÃO serve de palácio (não é tribunal) e foi removida.
M.FACADES = {
    rockford = {
        key = 'rockford',
        label = 'Palácio do Governo (Prefeitura de Rockford Hills)',
        pos = v4(-544.9, -204.4, 38.2, 210.0), -- est (degraus da prefeitura; perto do spawn padrão do qbx_core)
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
        -- Mesa, recepção e assessor pelo eixo entrada -> cofre do bob74_ipl (Safe.Position -124.25, -641.30):
        -- a mesa do governador fica na sala do cofre; a recepção, perto da entrada.
        desk = v4(-126.2, -639.0, 168.82, 40.0), -- est
        reception = v4(-140.5, -624.9, 168.82, 10.0), -- est
        -- Visitante da agenda (capacidade gov_agenda): de pé diante da mesa, virado para ela.
        visitor = v4(-124.9, -637.4, 168.82, 220.0), -- est
        staff = {
            { name = 'recepcionista', label = 'Recepcionista', model = 'a_f_y_business_02', pos = v4(-140.5, -624.9, 168.82, 10.0), scenario = 'WORLD_HUMAN_CLIPBOARD' }, -- est
            { name = 'assessor', label = 'Assessor', model = 'a_m_m_business_01', pos = v4(-127.7, -632.5, 168.82, 193.0), scenario = 'WORLD_HUMAN_STAND_MOBILE' }, -- est
        },
    },
    maze = {
        key = 'maze',
        label = 'Gabinete do Governador (Maze Bank Tower)',
        export = 'GetFinanceOffice2Object',
        theme = 'conservative',
        entry = v4(-75.85, -826.99, 243.39, 70.0), -- ref (comentário do bob74_ipl)
        -- Pelo eixo entrada -> cofre (Safe.Position -82.59, -801.0), como no Arcadius.
        desk = v4(-81.8, -803.9, 243.39, 195.0), -- est
        reception = v4(-74.8, -823.1, 243.39, 165.0), -- est
        visitor = v4(-82.3, -805.6, 243.39, 15.0), -- est
        staff = {
            { name = 'recepcionista', label = 'Recepcionista', model = 'a_f_y_business_02', pos = v4(-74.8, -823.1, 243.39, 165.0), scenario = 'WORLD_HUMAN_CLIPBOARD' }, -- est
            { name = 'assessor', label = 'Assessor', model = 'a_m_m_business_01', pos = v4(-83.2, -810.5, 243.39, 348.0), scenario = 'WORLD_HUMAN_STAND_MOBILE' }, -- est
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
---@return table[] posts { id, slot, name, label, pos, scenario, patrol?, citizen_id?, display_name? }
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
            slot = p.slot, name = p.name, label = p.label, pos = p.pos, scenario = p.scenario, patrol = p.patrol,
            citizen_id = g and g.citizen_id or nil,
            display_name = g and g.name or nil,
        }
    end
    return out
end

return M
