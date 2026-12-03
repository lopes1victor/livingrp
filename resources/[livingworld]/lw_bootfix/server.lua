-- Inicia recursos que chamam exports do ox_inventory (RegisterShop) no boot,
-- depois que o ox_inventory terminou de carregar (ele espera o banco).
local late = { 'qbx_ambulancejob' }

CreateThread(function()
    local deadline = GetGameTimer() + 120000
    while GetGameTimer() < deadline do
        local ok, fn = pcall(function() return exports.ox_inventory.RegisterShop end)
        if ok and fn and GetResourceState('ox_inventory') == 'started' then break end
        Wait(500)
    end
    for _, name in ipairs(late) do
        print(('[lw_bootfix] iniciando %s'):format(name))
        ExecuteCommand(('ensure %s'):format(name))
    end
end)