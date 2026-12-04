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

return M
