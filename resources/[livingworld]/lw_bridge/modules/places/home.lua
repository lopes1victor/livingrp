-- Lar do governador: decide quando o spawn do personagem vira a residência oficial.
-- Modos (convar lw_places_spawn): 'first' = só na primeira entrada do governador (depois vale o
-- que o qbx_spawn decidir), 'always' = toda entrada, 'off' = nunca.
local M = {}

M.MODES = { first = true, always = true, off = true }
M.DEFAULT_MODE = 'first'

---@param mode string?
---@return string
function M.normalize_mode(mode)
    mode = (mode or ''):lower()
    if M.MODES[mode] then return mode end
    return M.DEFAULT_MODE
end

---@param mode string?
---@param is_governor boolean
---@param already_housed boolean o governador já foi levado para casa uma vez (metadata do Qbox)
---@return boolean
function M.should_spawn_home(mode, is_governor, already_housed)
    if not is_governor then return false end
    mode = M.normalize_mode(mode)
    if mode == 'off' then return false end
    if mode == 'always' then return true end
    return not already_housed
end

return M
