-- Peds de cena da história (capacidade story): animação por nome e as regras de nascer e sumir.
-- Lógica pura, sem dependências: o cliente carrega este módulo (fxmanifest files) e o servidor também.
local M = {}

-- Animação do ped de cena. Texto = cenário do GTA (TaskStartScenarioInPlace); false = parado; tabela =
-- animação em laço (dict, clip) com objeto na mão (prop) e vaia em voz alta (jeer).
--  * clap/sign: comemoração (aplauso; sign = torcida animada).
--  * boo: vaia sem placa (gesto de reprovação, em laço, e grito).
--  * protest: vaia com placa do sindicato (no ombro ou baixa, variando por ped) e grito.
--  * tired: segurança sem fôlego, mãos nos joelhos (a escolta cansada do roteiro P3/P4).
M.ANIMS = {
    idle = 'WORLD_HUMAN_STAND_IMPATIENT',
    guard = 'WORLD_HUMAN_GUARD_STAND',
    clap = 'WORLD_HUMAN_CHEERING',
    boo = { dict = 'anim@heists@ornate_bank@chat_manager', clip = 'fail', jeer = true },
    protest = {
        dict = 'rcmnigel1d', clip = 'base_club_shoulder', jeer = true,
        prop = { model = 'prop_cs_protest_sign_01', bone = 57005, pos = { 0.182, 0.24, 0.06 }, rot = { -69.377426, 5.914205, -13.957235 } },
    },
    film = 'WORLD_HUMAN_MOBILE_FILM_SHOCKING',
    sign = 'WORLD_HUMAN_CHEERING',
    talk = false,
    wait_car = 'WORLD_HUMAN_STAND_IMPATIENT',
    tired = { dict = 're@construction', clip = 'out_of_breath' },
}

-- Variações da placa (mesma animação de vaia, placa diferente); escolhida pelo id do ped.
M.PROTEST_VARIANTS = {
    M.ANIMS.protest,
    {
        dict = 'amb@world_human_bum_freeway@male@base', clip = 'base', jeer = true,
        prop = { model = 'prop_cs_protest_sign_03', bone = 58868, pos = { 0.25, 0.15, 0.0 }, rot = { 5.0, 0.0, 40.0 } },
    },
    {
        dict = 'amb@world_human_bum_freeway@male@base', clip = 'base', jeer = true,
        prop = { model = 'prop_cs_protest_sign_04a', bone = 58868, pos = { 0.25, 0.15, 0.0 }, rot = { 5.0, 0.0, 40.0 } },
    },
}

-- Falas ambiente da vaia (PlayPedAmbientSpeechNative, gritado) e o intervalo entre elas por ped.
M.JEERS = { 'GENERIC_INSULT_HIGH', 'GENERIC_CURSE_HIGH', 'GENERIC_INSULT_MED' }
M.JEER_MIN_MS = 5000
M.JEER_MAX_MS = 11000
M.JEER_RANGE_M = 45.0

local function hash(s)
    local h = 0
    for i = 1, #s do h = (h * 31 + s:byte(i)) % 2147483647 end
    return h
end

---A animação que o ped de cena usa (a placa da vaia varia pelo id).
---@return string|false|table|nil
function M.anim_for(anim, id)
    if anim == 'protest' then return M.PROTEST_VARIANTS[hash(id or '') % #M.PROTEST_VARIANTS + 1] end
    return M.ANIMS[anim or 'idle']
end

-- Longe demais o chão ainda não carregou (o ped cairia): só nasce até esta distância.
M.SPAWN_NEAR_M = 160.0
-- A esta distância, nascer na tela não chama atenção.
M.SPAWN_UNSEEN_M = 90.0

---Pode criar o ped de cena agora? Com a tela escura, já; senão, perto o bastante para ter chão, nunca em
---cima do jogador, e fora da vista (ou longe o bastante para não se notar).
---@param faded boolean tela escura (fade out)
---@param visible boolean o ponto está na tela
---@param dist_m number distância até o jogador
function M.may_spawn(faded, visible, dist_m)
    if faded then return true end
    if dist_m <= 2.0 or dist_m > M.SPAWN_NEAR_M then return false end
    return not visible or dist_m >= M.SPAWN_UNSEEN_M
end

---Altura onde o ped nasce: o chão achado perto do ponto pedido; sem chão (ou longe demais dele, ex.: telhado
---ou túnel), o ponto pedido menos 1 m (coordenada de jogador = 1 m acima do chão).
---@param found boolean GetGroundZFor_3dCoord achou chão
---@param ground_z number
---@param z number altura pedida
function M.spawn_z(found, ground_z, z)
    if found and math.abs(ground_z - z) <= 6.0 then return ground_z end
    return z - 1.0
end

---Pode apagar o ped de cena (clear when_hidden)? Fora da tela, ou longe.
---@param on_screen boolean
---@param dist_m number
function M.may_despawn(on_screen, dist_m)
    return not on_screen or dist_m > 120.0
end

-- ---------------------------------------------------------------------------
-- Cenários montados (set_piece): conjuntos de objetos, veículos parados e peds, todos locais, montados
-- num ponto (coords) ou à frente do jogador na beira da estrada (ahead_m). Offsets em metros no referencial
-- do cenário: right (para fora da pista) e fwd (no sentido de quem vem).
-- O ponto da beira da estrada é um nó da pista (o meio da via ou da faixa): tudo o que um cenário de
-- estrada monta fica a pelo menos ROADSIDE_MIN_RIGHT_M à direita dele, fora das faixas, para não travar o
-- comboio (revisão do PR 116: a fila do posto a 3,2 m parava na faixa da direita).
-- ---------------------------------------------------------------------------
M.ROADSIDE_MIN_RIGHT_M = 7.5
M.ROADSIDE_KITS = { posto_fechado = true, obra_parada = true }

M.KITS = {
    -- Posto sem combustível (roteiro P3): bombas com faixa de fechado, cones, fila de carros parada no
    -- pátio (paralela à pista), motoristas impacientes e o frentista de braços cruzados.
    posto_fechado = {
        objects = {
            { model = 'prop_gas_pump_1d', right = 15, fwd = -3, heading = 90 },
            { model = 'prop_gas_pump_1d', right = 15, fwd = 3, heading = 90 },
            { model = 'prop_barrier_work06a', right = 12, fwd = 0, heading = 90 },
            { model = 'prop_roadcone02a', right = 8, fwd = -5 },
            { model = 'prop_roadcone02a', right = 8, fwd = 5 },
        },
        vehicles = {
            { model = 'emperor', right = 10, fwd = -8, heading = 0 },
            { model = 'asea', right = 10, fwd = -14, heading = 0 },
            { model = 'blista', right = 10, fwd = -20, heading = 0 },
        },
        peds = {
            { model = 's_m_y_xmech_01', right = 14, fwd = 0, heading = 270, scenario = 'WORLD_HUMAN_GUARD_STAND' },
            { model = 'a_m_m_salton_01', right = 12, fwd = -11, heading = 90, scenario = 'WORLD_HUMAN_STAND_IMPATIENT' },
            { model = 'a_f_m_downtown_01', right = 12, fwd = -17, heading = 90, scenario = 'WORLD_HUMAN_STAND_MOBILE' },
        },
    },
    -- Obra parada (roteiro P3): tapumes, blocos, betoneira parada e operários sentados à toa.
    obra_parada = {
        objects = {
            { model = 'prop_barrier_work05', right = 8, fwd = -6, heading = 0 },
            { model = 'prop_barrier_work05', right = 8, fwd = 0, heading = 0 },
            { model = 'prop_barrier_work05', right = 8, fwd = 6, heading = 0 },
            { model = 'prop_conc_blocks01a', right = 12, fwd = -3, heading = 20 },
            { model = 'prop_generator_03b', right = 11, fwd = 5, heading = 0 },
            { model = 'prop_roadcone02a', right = 7.5, fwd = -9 },
        },
        vehicles = {
            { model = 'mixer', right = 15, fwd = 0, heading = 180 },
        },
        peds = {
            { model = 's_m_y_construct_01', right = 10, fwd = 2, heading = 270, scenario = 'WORLD_HUMAN_SMOKING' },
            { model = 's_m_y_construct_02', right = 10.5, fwd = -1, heading = 300, scenario = 'WORLD_HUMAN_STAND_IMPATIENT' },
            { model = 's_m_y_construct_01', right = 13, fwd = 3, heading = 200, scenario = 'WORLD_HUMAN_AA_COFFEE' },
        },
    },
    -- Van da rádio Voz do Deserto (roteiro P4), estacionada junto ao Juvenal. Burrito branco sem pintura
    -- (o rumpo sai com a pintura da Weazel News; revisão do PR 116).
    van_radio = {
        objects = {},
        vehicles = { { model = 'burrito3', right = 0, fwd = 0, heading = 0 } },
        peds = {},
    },
}

---Onde cada peça do cenário fica: origem + offsets girados pelo heading do cenário.
---@param kit string
---@param origin { x: number, y: number, z: number }
---@param heading number heading do cenário (graus do GTA)
---@return table? list { kind = 'object'|'vehicle'|'ped', model, coords, heading, scenario? }
function M.kit_layout(kit, origin, heading)
    local k = M.KITS[kit]
    if not k then return nil end
    local h = math.rad(heading)
    local fx, fy = -math.sin(h), math.cos(h)
    local rx, ry = fy, -fx
    local out = {}
    local function add(kind, p)
        out[#out + 1] = {
            kind = kind,
            model = p.model,
            coords = { x = origin.x + fx * p.fwd + rx * p.right, y = origin.y + fy * p.fwd + ry * p.right, z = origin.z },
            heading = (heading + (p.heading or 0)) % 360.0,
            scenario = p.scenario,
        }
    end
    for _, p in ipairs(k.objects) do add('object', p) end
    for _, p in ipairs(k.vehicles) do add('vehicle', p) end
    for _, p in ipairs(k.peds) do add('ped', p) end
    return out
end

---Heading do cenário na beira da estrada: o do nó da pista, virado para o sentido de quem vem.
function M.road_heading(node_heading, travel_heading)
    local d = math.abs((node_heading - travel_heading + 180.0) % 360.0 - 180.0)
    if d > 90.0 then return (node_heading + 180.0) % 360.0 end
    return node_heading % 360.0
end

-- Densidade do ambiente durante a cena (op ambient): multiplicadores 0..1 por quadro.
M.AMBIENT_DEFAULT = { peds = 1.0, vehicles = 1.0 }

---A cena está mexendo na densidade? (1 e 1 = devolve ao normal)
function M.ambient_active(a)
    return type(a) == 'table' and ((a.peds or 1) < 1 or (a.vehicles or 1) < 1)
end

-- Com o qbx_density rodando, a densidade vai pelo export dele (SetDensity), que já roda o próprio laço
-- por quadro: um segundo laço com os mesmos natives brigaria com ele a cada quadro (vence quem chama por
-- último). Sem o qbx_density, a ponte roda o próprio laço. Nunca os dois (ADR 0012 §6.1; revisão do PR 116).
M.DENSITY_BASE_DEFAULT = 0.8
M.DENSITY_TYPES = { 'peds', 'scenario', 'vehicle', 'randomvehicles', 'parked' }

---Base do qbx_density (convar lw_ambient_density_base, espelho do config dele): 0..1, senão 0,8.
function M.density_base(raw)
    local v = tonumber(raw)
    if not v or v < 0 or v > 1 then return M.DENSITY_BASE_DEFAULT end
    return v
end

---Valores do SetDensity para os multiplicadores da cena: base × multiplicador, até 1. Multiplicador 1
---devolve a base (é a restauração).
function M.density_values(a, base)
    local p = math.min(1.0, base * ((a and a.peds) or 1))
    local v = math.min(1.0, base * ((a and a.vehicles) or 1))
    return { peds = p, scenario = p, vehicle = v, randomvehicles = v, parked = v }
end

---Aplica a densidade da cena. io = { state = GetResourceState('qbx_density'), base = number,
---set = function(type, value) (o export) }. Devolve 'qbx' (aplicou pelo export) ou 'loop' (a ponte roda
---o próprio laço; não chamou o export).
function M.apply_density(a, io)
    if io.state ~= 'started' then return 'loop' end
    local vals = M.density_values(a, io.base)
    for _, k in ipairs(M.DENSITY_TYPES) do io.set(k, vals[k]) end
    return 'qbx'
end

-- Limpeza da praça (ambient.clear): só pedestres e carros do ambiente do GTA (população 2 = estacionado
-- aleatório, 4 = de cenário, 5 = ambiente), sem jogador dentro nem ped que não seja do ambiente num banco.
-- O carro do Carlos, os da escolta e os peds de cena (missão, 7) ficam (revisão do PR 116: o ClearArea
-- apagava o carro oficial no desembarque).
M.CLEAR_POP_TYPES = { [2] = true, [4] = true, [5] = true }

---@param e { pop: integer, dist: number, player: boolean?, keep_seat: boolean? }
function M.may_clear(e, radius)
    if e.player or e.keep_seat then return false end
    if not M.CLEAR_POP_TYPES[e.pop] then return false end
    return e.dist <= radius
end

-- ---------------------------------------------------------------------------
-- Fila de cenas do cliente. Cada cena traz run_id (a tentativa), seq (o passo) e step. Uma cena da mesma
-- tentativa com seq menor que a última aceita é velha (reenvio atrasado): descartada. Cena nova da mesma
-- tentativa entra DEPOIS das que já estão na fila e não interrompe a que está rodando (revisão do PR 115,
-- B4: a posição que avança o passo não corta a abertura); só tira da fila uma cópia anterior do mesmo
-- passo que ainda não começou (reenvio). Interrompem: cena de outra tentativa (reiniciar), que troca a
-- tentativa e esvazia a fila, e cena marcada cut (pulo do admin, retomada), que esvazia a fila e corta a
-- que está rodando. A cena que está rodando confere stale() entre as operações.
-- ---------------------------------------------------------------------------
local Queue = {}
Queue.__index = Queue
M.Queue = Queue

function Queue.new()
    return setmetatable({ items = {}, run = nil, seq = -1, cut_seq = -1 }, Queue)
end

---@param scene { run_id: string, seq: integer, step?: string, cut?: boolean }
---@return boolean accepted
function Queue:push(scene)
    if scene.run_id == self.run and scene.seq < self.seq then return false end
    local keep = {}
    if scene.run_id == self.run and not scene.cut then
        for _, s in ipairs(self.items) do
            if not (s.step ~= nil and s.step == scene.step and s.seq < scene.seq) then keep[#keep + 1] = s end
        end
    end
    if scene.run_id ~= self.run or scene.cut then self.cut_seq = scene.seq end
    keep[#keep + 1] = scene
    self.items = keep
    self.run, self.seq = scene.run_id, scene.seq
    return true
end

---@return table? scene a próxima cena (ou nil)
function Queue:pop()
    return table.remove(self.items, 1)
end

---A cena (que está rodando ou esperando o portão) ficou velha: chegou outra tentativa ou uma cena cut
---depois dela? Um passo seguinte sem cut não a torna velha: entra na fila e roda depois.
function Queue:stale(scene)
    return scene.run_id ~= self.run or scene.seq < self.cut_seq
end

-- ---------------------------------------------------------------------------
-- Portão de início: a cena só começa depois da criação do personagem (seleção de apartamento e
-- illenium-appearance) e com a tela livre (nenhuma NUI com foco) por NUI_FREE_MS seguidos.
-- ---------------------------------------------------------------------------
M.NUI_FREE_MS = 2500
-- Teto de espera pela criação do personagem (depois disso a cena roda mesmo assim).
M.CREATION_MAX_MS = 15 * 60 * 1000

local Gate = {}
Gate.__index = Gate
M.Gate = Gate

function Gate.new()
    return setmetatable({ creating_since = nil, free_since = nil }, Gate)
end

---Começou (true) ou terminou (false) a criação do personagem.
function Gate:creating(on, now)
    self.creating_since = on and now or nil
end

---Pode começar a cena agora?
---@param now integer ms
---@param nui_focused boolean
---@param ped_ok boolean o ped do jogador existe
function Gate:ready(now, nui_focused, ped_ok)
    if self.creating_since and now - self.creating_since >= M.CREATION_MAX_MS then self.creating_since = nil end
    if self.creating_since or nui_focused or not ped_ok then
        self.free_since = nil
        return false
    end
    self.free_since = self.free_since or now
    return now - self.free_since >= M.NUI_FREE_MS
end

-- ---------------------------------------------------------------------------
-- Roupa da cena. Com o terno vão embora máscara (1), mochila (5), colete (9), decalques (10) e chapéu
-- (prop 0). Antes da primeira troca da tentativa (backup), a roupa atual vira o outfit "Roupa anterior",
-- a menos que o jogador já esteja de terno (ex.: reiniciou o prólogo).
-- ---------------------------------------------------------------------------
M.CLEAR_COMPONENTS = { 1, 5, 9, 10 }
M.CLEAR_PROPS = { 0 }
M.BACKUP_NAME = 'Roupa anterior'

---Componentes a aplicar: os da roupa e os acessórios zerados (sem repetir componente da roupa).
---@param comps table lista { componente, drawable, textura }
---@return table list { component_id, drawable, texture }
function M.outfit_components(comps)
    local list, seen = {}, {}
    for _, c in ipairs(comps) do
        list[#list + 1] = { component_id = c[1], drawable = c[2], texture = c[3] or 0 }
        seen[c[1]] = true
    end
    for _, id in ipairs(M.CLEAR_COMPONENTS) do
        if not seen[id] then list[#list + 1] = { component_id = id, drawable = 0, texture = 0 } end
    end
    return list
end

---O jogador já veste a roupa? current: lista do illenium { component_id, drawable, texture }.
function M.wearing(current, comps)
    if type(current) ~= 'table' then return false end
    local by = {}
    for _, c in ipairs(current) do by[c.component_id] = c end
    for _, c in ipairs(comps) do
        local now = by[c[1]]
        if not now or now.drawable ~= c[2] or (now.texture or 0) ~= (c[3] or 0) then return false end
    end
    return true
end

return M
