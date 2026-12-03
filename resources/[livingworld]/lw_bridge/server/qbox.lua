-- Adaptadores Qbox: SOMENTE exports/eventos públicos dos recursos instalados.
-- APIs confirmadas no código instalado (qbx_core 1.24.1, Renewed-Banking 2.1.4, qbx_npwd):
--   exports.qbx_core:GetPlayer(source)                       server/functions.lua:94
--   exports.qbx_core:GetPlayerByCitizenId(citizenid)         server/functions.lua:110
--   exports.qbx_core:GetQBPlayers()                          server/functions.lua:147
--   exports.qbx_core:GetMoney(src, 'bank')                   server/player.lua:1603
--   exports.qbx_core:AddMoney(src, 'bank', amount, reason)   server/player.lua:1475
--   exports.qbx_core:RemoveMoney(src, 'bank', amount, reason) server/player.lua:1534
--   exports.qbx_core:Save(src)                               server/player.lua:1220
--     (atenção: 'bank' NÃO está em config.money.dontAllowMinus, então RemoveMoney deixa o saldo
--      negativo; a ponte confere o saldo antes de cobrar)
--   PlayerData.charinfo.phone = número do celular (o qbx_npwd usa o mesmo campo, server.lua:23)
--   exports['Renewed-Banking']:handleTransaction(...)         server/main.lua:155/191 (só extrato)
local M = {}

local function trim_name(charinfo)
    if type(charinfo) ~= 'table' then return '' end
    local first = tostring(charinfo.firstname or '')
    local last = tostring(charinfo.lastname or '')
    local name = (first .. ' ' .. last):gsub('^%s+', ''):gsub('%s+$', '')
    return name
end

---Identidade pública de um jogador a partir do PlayerData.
---@param player table objeto Player do qbx_core
---@return table? { source, citizenid, name, phone_number }
function M.identity(player)
    local pd = type(player) == 'table' and player.PlayerData
    if type(pd) ~= 'table' or type(pd.citizenid) ~= 'string' then return nil end
    local phone = pd.charinfo and pd.charinfo.phone
    return {
        source = tonumber(pd.source),
        citizenid = pd.citizenid,
        name = trim_name(pd.charinfo),
        phone_number = phone ~= nil and tostring(phone) or nil,
    }
end

---Fonte (server id) do jogador ONLINE com esse citizenid, segundo o qbx_core.
---Atenção: no Logout o qbx_core mantém o jogador em QBX.Players por mais 200 ms depois do
---OnPlayerUnload (player.lua:765-768); por isso server/main.lua exige também que o source esteja
---no mapa de jogadores ativos da própria ponte, do qual ele sai no OnPlayerUnload.
---@param citizenid string
---@return integer?
function M.get_source(citizenid)
    local ok, player = pcall(function() return exports.qbx_core:GetPlayerByCitizenId(citizenid) end)
    if not ok or type(player) ~= 'table' or player.Offline then return nil end
    -- GetPlayerByCitizenId só procura em QBX.Players (jogadores online com personagem carregado).
    local src = tonumber(player.PlayerData and player.PlayerData.source)
    if not src or not GetPlayerName(src) then return nil end
    return src
end

---Todos os jogadores com personagem carregado.
---@return table[] players
function M.loaded_players()
    local ok, players = pcall(function() return exports.qbx_core:GetQBPlayers() end)
    local out = {}
    if ok and type(players) == 'table' then
        for _, p in pairs(players) do out[#out + 1] = p end
    end
    return out
end

function M.get_balance(src, account)
    local v = exports.qbx_core:GetMoney(src, account)
    return type(v) == 'number' and v or nil
end

function M.remove(src, account, units, reason)
    return exports.qbx_core:RemoveMoney(src, account, units, reason) == true
end

function M.add(src, account, units, reason)
    return exports.qbx_core:AddMoney(src, account, units, reason) == true
end

---Grava o jogador no banco agora. exports.qbx_core:Save(source), server/player.lua:1186/1220.
---(AddMoney/RemoveMoney só mudam PlayerData em memória; o loop do qbx_core salva a cada
--- config.updateInterval minutos.)
function M.persist(src)
    exports.qbx_core:Save(src)
end

---Registra a movimentação no extrato do Renewed-Banking (opcional e cosmético).
function M.statement(kind, src, citizenid, units, reason)
    if GetResourceState('Renewed-Banking') ~= 'started' then return end
    local name = GetPlayerName(src) or citizenid
    local issuer, receiver, trans_type
    if kind == 'charge' then
        issuer, receiver, trans_type = name, 'Living World', 'withdraw'
    else
        issuer, receiver, trans_type = 'Living World', name, 'deposit'
    end
    exports['Renewed-Banking']:handleTransaction(citizenid, 'Living World', units, reason, issuer, receiver, trans_type)
end

---Posição física do jogador (OneSync, lado servidor).
---@param src integer
---@return table? coords, number? heading, integer? vehicle_net_id
function M.position(src)
    local ped = GetPlayerPed(src)
    if not ped or ped == 0 or not DoesEntityExist(ped) then return nil end
    local c = GetEntityCoords(ped)
    local coords = {
        x = math.floor(c.x * 100 + 0.5) / 100,
        y = math.floor(c.y * 100 + 0.5) / 100,
        z = math.floor(c.z * 100 + 0.5) / 100,
    }
    local heading = math.floor(GetEntityHeading(ped) * 10 + 0.5) / 10
    local veh = GetVehiclePedIsIn(ped, false)
    local net_id
    if veh and veh ~= 0 and DoesEntityExist(veh) then
        net_id = NetworkGetNetworkIdFromEntity(veh)
    end
    return coords, heading, net_id
end

return M
