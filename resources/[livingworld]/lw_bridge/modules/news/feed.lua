-- Notícias (capacidade press_feed; ADR 0016 §2.6). Lógica pura: monta a rota do feed, confere e
-- saneia a resposta do motor e monta o modelo da tela (html/news.js). Natives ficam em server/news.lua
-- e client/news.lua. Nada aqui inventa texto: só corta, limpa e formata o que o motor mandou.
local M = {}

M.PAGE = 12
M.MAX_ITEMS = 30
M.HEADLINE_MAX = 140
M.BODY_MAX = 700
M.NAME_MAX = 60
M.SERVER_RATE_MS = 2000   -- servidor: no máximo um pedido do feed por jogador a cada 2 s
M.HTTP_TIMEOUT_MS = 5000
M.HOLD_UNSUPPORTED_MS = 5 * 60 * 1000 -- 404/401: o motor está sem a rota; não pergunta por 5 min
M.CLIENT_TIMEOUT_MS = 8000 -- cliente: sem resposta nesse tempo, destrava o botão
M.THROTTLED_TEXT = 'Aguarde um instante e tente de novo.' -- pedido barrado pelo limite do servidor

M.TONES = { favorable = true, neutral = true, critical = true }
M.KIND_LABEL = {
    bill = 'Assembleia',
    decree = 'Decreto',
    freeze = 'Orçamento',
    crisis = 'Economia',
    leak = 'Política',
    case = 'Polícia',
    arrest = 'Polícia',
}

local UUID = '^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$'

---@param s any
---@return boolean
function M.is_uuid(s)
    return type(s) == 'string' and s:match(UUID) ~= nil
end

---Rota do feed: página de M.PAGE, depois de `before` (id da última matéria recebida).
---@param before any
---@return string
function M.path(before)
    local p = ('/v1/bridge/news?limit=%d'):format(M.PAGE)
    if M.is_uuid(before) then p = p .. '&before=' .. before end
    return p
end

---Texto seguro para a tela: sem controle, sem códigos do GTA, espaços normalizados e no máximo
---`max` caracteres UTF-8 (com reticências). nil se não for texto UTF-8 válido ou ficar vazio.
---@param v any
---@param max integer
---@return string?
function M.clean(v, max)
    if type(v) ~= 'string' or utf8.len(v) == nil then return nil end
    local t = v:gsub('[%c]', ' '):gsub('~[%w_]*~', ' '):gsub('%s+', ' ')
    t = t:match('^%s*(.-)%s*$')
    if t == '' then return nil end
    local n = utf8.len(t)
    if n > max then t = t:sub(1, utf8.offset(t, max) - 1):gsub('%s+$', '') .. '…' end
    return t
end

---"2027-01-12T10:05:00.000Z" -> "12/01 10:05" (hora virtual do mundo). nil se não casar.
---@param iso any
---@return string?
function M.when(iso)
    if type(iso) ~= 'string' then return nil end
    local _, mo, d, h, mi = iso:match('^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d)')
    if not mo then return nil end
    return ('%s/%s %s:%s'):format(d, mo, h, mi)
end

---Uma matéria do motor -> item da tela, ou nil se faltar algo obrigatório.
---@param a any
---@return table?
function M.item(a)
    if type(a) ~= 'table' or not M.is_uuid(a.id) then return nil end
    local headline = M.clean(a.headline, M.HEADLINE_MAX)
    local body = M.clean(a.body, M.BODY_MAX)
    local outlet = M.clean(a.outlet_name, M.NAME_MAX)
    local when = M.when(a.published_virtual)
    if not headline or not body or not outlet or not when then return nil end
    local kind = type(a.kind) == 'string' and M.KIND_LABEL[a.kind] and a.kind or nil
    if not kind then return nil end
    return {
        id = a.id,
        outlet = outlet,
        tone = M.TONES[a.tone] and a.tone or 'neutral',
        headline = headline,
        body = body,
        when = when,
        section = M.KIND_LABEL[kind],
        region = M.clean(a.region_name, M.NAME_MAX),
    }
end

---Resposta do motor -> { items, next } (itens inválidos ficam de fora). nil se a resposta não for um feed.
---@param body any
---@return table?
function M.parse(body)
    if type(body) ~= 'table' or type(body.articles) ~= 'table' then return nil end
    local items = {}
    for _, a in ipairs(body.articles) do
        if #items >= M.MAX_ITEMS then break end
        local it = M.item(a)
        if it then items[#items + 1] = it end
    end
    return { items = items, next = M.is_uuid(body.next) and body.next or nil }
end

---Quanto esperar antes de perguntar de novo ao motor (ms) e se vale para todos os jogadores.
---@param status integer
---@return integer wait_ms, boolean all
function M.hold_for(status)
    if status == 404 or status == 401 then return M.HOLD_UNSUPPORTED_MS, true end
    return 0, false
end

---Pedido do cliente em andamento, com número: o prazo de um pedido antigo não destrava um novo.
---@return table
function M.pending()
    return { n = 0, waiting = false }
end

---Começa um pedido; nil se já há um esperando resposta.
---@param p table
---@return integer?
function M.pending_start(p)
    if p.waiting then return nil end
    p.n = p.n + 1
    p.waiting = true
    return p.n
end

---Chegou a resposta (página ou erro).
---@param p table
function M.pending_done(p)
    p.waiting = false
end

---O prazo do pedido `id` venceu: true (e destrava) só se ele ainda é o pedido em andamento.
---@param p table
---@param id integer
---@return boolean
function M.pending_expired(p, id)
    if not p.waiting or p.n ~= id then return false end
    p.waiting = false
    return true
end

---Mensagem curta para o jogador quando o feed não veio.
---@param status integer
---@return string
function M.error_text(status)
    if status == 404 or status == 401 then return 'As notícias não estão disponíveis neste servidor.' end
    if status == 0 then return 'Sem resposta da redação. Tente de novo.' end
    return 'Não foi possível carregar as notícias.'
end

return M
