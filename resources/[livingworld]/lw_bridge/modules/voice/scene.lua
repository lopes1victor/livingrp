-- Voz no jogo: a escolha da história aberta agora no cliente (lw_voice:prompt_open / prompt_close,
-- disparados pela cena) e o NPC que confirma por voz. Estado compartilhado entre client/voice.lua e
-- client/talk.lua (o require do ox_lib devolve a mesma tabela aos dois). Lógica pura.
local M = { current = nil }

---Abre (ou troca) a escolha atual. `confirm_by.ped` é o ped local do NPC da cena (pode não estar em rede).
---Sem `confirm_by.name` a escolha não abre para a voz: a dúvida tem de ser fala de um NPC com nome
---(revisão do PR 118, B1); a escolha segue no clique.
function M.open(p)
    if type(p) ~= 'table' or type(p.prompt_id) ~= 'string' then return false end
    local c = p.confirm_by
    if type(c) ~= 'table' or type(c.name) ~= 'string' or c.name == '' then return false end
    M.current = p
    return true
end

---Fecha a escolha (só se for a mesma; sem id, fecha qualquer uma).
function M.close(prompt_id)
    if M.current and (prompt_id == nil or M.current.prompt_id == prompt_id) then M.current = nil end
end

---O ped local de quem confirma, pelo nome da legenda (a fala de confirmação chega sem ped em rede).
function M.ped_for(name)
    local c = M.current and M.current.confirm_by
    if type(c) == 'table' and c.name == name and math.tointeger(c.ped) then return c.ped end
    return nil
end

---O que vai ao servidor junto da fala: sem o ped local (só faz sentido neste cliente).
function M.wire()
    local p = M.current
    if not p then return nil end
    local out = { prompt_id = p.prompt_id, title = p.title, options = p.options, run_id = p.run_id }
    if type(p.confirm_by) == 'table' then
        out.confirm_by = { name = p.confirm_by.name, ped_net_id = p.confirm_by.ped_net_id }
    end
    return out
end

return M
