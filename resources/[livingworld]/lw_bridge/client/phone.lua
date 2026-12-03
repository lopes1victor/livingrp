-- lw_bridge (cliente): sugestão de contato do NPC no npwd (ADR 0003, decisão 4).
-- Usa só exports públicos de cliente: exports.qbx_npwd:HasPhone() e exports.npwd:fillNewContact().
-- O contato só é criado quando o jogador confirma no app Contatos.
RegisterNetEvent('lw_bridge:phone:suggestContact', function(token, contact)
    local shown = false
    if type(contact) == 'table' and GetResourceState('npwd') == 'started' then
        local has_phone = true
        if GetResourceState('qbx_npwd') == 'started' then
            local ok, v = pcall(function() return exports.qbx_npwd:HasPhone() end)
            has_phone = ok and v == true
        end
        if has_phone then
            shown = pcall(function()
                exports.npwd:fillNewContact({
                    name = tostring(contact.name or ''),
                    number = tostring(contact.number or ''),
                    avatar = type(contact.avatar) == 'string' and contact.avatar or '',
                })
            end)
        end
    end
    TriggerServerEvent('lw_bridge:phone:suggestContactAck', token, shown)
end)
