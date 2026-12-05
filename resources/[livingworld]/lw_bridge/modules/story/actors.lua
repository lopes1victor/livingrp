-- Peds de cena da história (capacidade story): animação por nome e as regras de nascer e sumir.
-- Lógica pura, sem dependências: o cliente carrega este módulo (fxmanifest files) e o servidor também.
local M = {}

-- Animação do ped de cena -> cenário do GTA (TaskStartScenarioInPlace). false = parado.
M.ANIMS = {
    idle = 'WORLD_HUMAN_STAND_IMPATIENT',
    guard = 'WORLD_HUMAN_GUARD_STAND',
    clap = 'WORLD_HUMAN_CHEERING',
    boo = 'WORLD_HUMAN_STAND_IMPATIENT_UPRIGHT',
    film = 'WORLD_HUMAN_MOBILE_FILM_SHOCKING',
    sign = 'WORLD_HUMAN_CHEERING',
    talk = false,
    wait_car = 'WORLD_HUMAN_STAND_IMPATIENT',
}

---Pode criar o ped de cena agora? Só com a tela escura ou fora da vista do jogador (e não em cima dele).
---@param faded boolean tela escura (fade out)
---@param visible boolean o ponto está na tela
---@param dist_m number distância até o jogador
function M.may_spawn(faded, visible, dist_m)
    if faded then return true end
    return not visible and dist_m > 2.0
end

---Pode apagar o ped de cena (clear when_hidden)? Fora da tela, ou longe.
---@param on_screen boolean
---@param dist_m number
function M.may_despawn(on_screen, dist_m)
    return not on_screen or dist_m > 120.0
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
