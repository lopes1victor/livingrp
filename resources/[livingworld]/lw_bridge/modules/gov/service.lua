-- Painel do governador, lado servidor (ADR 0011 §5.1; CONTRACT.md v0.5). Lógica pura: emissão de
-- evento, Qbox, relógio, ida e volta ao cliente e aviso ao jogador são injetados.
--
-- Clique no cliente -> evento de rede -> on_client_action:
--   1. o citizenid vem do SOURCE (mapa da própria ponte), nunca do cliente: qualquer `citizenid`
--      mandado pelo cliente é ignorado;
--   2. limite de taxa por jogador: ações de mudança `lw_gov_action_rate` (5/10s), leitura
--      `panel.view` `lw_gov_view_rate` (30/10s); o excesso é descartado sem ir ao motor;
--   3. emit('gov.action', ...): o id do evento é gerado uma vez e reaproveitado no retry da fila.
-- Comando `gov.panel` do motor -> panel_command: valida a árvore de menu, acha o jogador (offline ->
-- rejected player_offline), manda ao cliente e espera o ack (sem ack -> failed client_timeout).
local validate = require 'modules.validate'
local Text = require 'modules.phone.text'

local M = {}
M.__index = M

M.DEFAULTS = {
    lw_gov_enabled = 0,
    lw_gov_action_rate = '5/10s',
    lw_gov_view_rate = '30/10s',
    lw_gov_panel_timeout_ms = 10000,
}

M.ACTION_PATTERN = '^[a-z][a-z_]*%.[a-z][a-z_]*$'
M.KEY_PATTERN = '^[a-z][a-z_]*$'
M.MAX_PARAMS = 12
M.MAX_PARAM_TEXT = 100

---"5/10s" -> { max = 5, window_ms = 10000 }; inválido -> nil.
---@param s any
---@return table?
function M.parse_rate(s)
    if type(s) ~= 'string' then return nil end
    local n, w = s:gsub('%s+', ''):match('^(%d+)/(%d+)s$')
    n, w = tonumber(n), tonumber(w)
    if not n or not w or n < 1 or n > 1000 or w < 1 or w > 3600 then return nil end
    return { max = n, window_ms = w * 1000 }
end

---@param get_string fun(name: string, default: string): string
---@param get_int fun(name: string, default: integer): integer
function M.load_config(get_string, get_int)
    local d = M.DEFAULTS
    local timeout = get_int('lw_gov_panel_timeout_ms', d.lw_gov_panel_timeout_ms)
    if type(timeout) ~= 'number' then timeout = d.lw_gov_panel_timeout_ms end
    return {
        enabled = get_int('lw_gov_enabled', d.lw_gov_enabled) ~= 0,
        action_rate = M.parse_rate(get_string('lw_gov_action_rate', d.lw_gov_action_rate)) or M.parse_rate(d.lw_gov_action_rate),
        view_rate = M.parse_rate(get_string('lw_gov_view_rate', d.lw_gov_view_rate)) or M.parse_rate(d.lw_gov_view_rate),
        panel_timeout_ms = math.max(1000, math.min(30000, timeout)),
    }
end

-----------------------------------------------------------------------------
-- Limite de taxa: janela deslizante por chave
-----------------------------------------------------------------------------
local Limiter = {}
Limiter.__index = Limiter
M.Limiter = Limiter

---@param rate { max: integer, window_ms: integer }
function Limiter.new(rate)
    return setmetatable({ max = rate.max, window_ms = rate.window_ms, hits = {} }, Limiter)
end

---Conta a passagem só se couber na janela.
---@param key any
---@param now_ms integer
---@return boolean allowed
function Limiter:allow(key, now_ms)
    local list = self.hits[key] or {}
    local kept = {}
    for _, t in ipairs(list) do
        if now_ms - t < self.window_ms then kept[#kept + 1] = t end
    end
    if #kept >= self.max then
        self.hits[key] = kept
        return false
    end
    kept[#kept + 1] = now_ms
    self.hits[key] = kept
    return true
end

---@param key any
function Limiter:forget(key)
    self.hits[key] = nil
end

-----------------------------------------------------------------------------
-- Montagem do evento e validação do comando
-----------------------------------------------------------------------------

---Payload do `gov.action` com o citizenid do SERVIDOR. Params: até MAX_PARAMS chaves [a-z_] (até 32),
---valores inteiro, booleano ou texto curto de uma linha; a chave `citizenid` é descartada.
---@param citizenid string resolvido pelo source no servidor
---@param action any
---@param params any
---@return table? payload, string? err
function M.build_action(citizenid, action, params)
    if not validate.citizenid(citizenid) then return nil, 'invalid_citizenid' end
    if type(action) ~= 'string' or #action > 64 or not action:match(M.ACTION_PATTERN) then return nil, 'invalid_action' end
    if params ~= nil and type(params) ~= 'table' then return nil, 'invalid_params' end
    local out, n = {}, 0
    for k, v in pairs(params or {}) do
        if type(k) ~= 'string' or #k > 32 or not k:match(M.KEY_PATTERN) then return nil, 'invalid_params' end
        if k ~= 'citizenid' then
            local tv = type(v)
            if tv == 'number' then
                v = math.tointeger(v)
                if v == nil or v < -1e9 or v > 1e9 then return nil, 'invalid_params' end
            elseif tv == 'string' then
                if not Text.check(v, M.MAX_PARAM_TEXT, { single_line = true }) then return nil, 'invalid_params' end
            elseif tv ~= 'boolean' then
                return nil, 'invalid_params'
            end
            n = n + 1
            if n > M.MAX_PARAMS then return nil, 'invalid_params' end
            out[k] = v
        end
    end
    -- Tabela vazia viraria `[]` no json.encode do FiveM: sem params, o motor usa {}.
    local payload = { citizenid = citizenid, action = action }
    if n > 0 then payload.params = out end
    return payload
end

local function line(v, max) return Text.check(v, max, { single_line = true }) ~= nil end

-- Gabinete v2: `data` (opcional, v0.5) são os números da visão em forma estruturada. A ponte não
-- interpreta: só confere que é uma árvore pequena de inteiros, booleanos e textos curtos de uma linha
-- (o formato exato é o govPanelDataSchema do motor). Fora disso, o campo é descartado e o painel
-- segue com as seções de texto.
M.MAX_DATA_NODES = 4000
M.MAX_DATA_DEPTH = 10
M.DATA_KEY_PATTERN = '^[a-z][a-z0-9_]*$'

local function data_ok(v, depth, budget)
    local t = type(v)
    if t == 'string' then return #v <= 480 and Text.check(v, 120, { single_line = true }) ~= nil end
    if t == 'number' then return math.tointeger(v) ~= nil end
    if t == 'boolean' then return true end
    if t ~= 'table' or depth > M.MAX_DATA_DEPTH then return false end
    for k, x in pairs(v) do
        budget.n = budget.n + 1
        if budget.n > M.MAX_DATA_NODES then return false end
        if type(k) == 'string' then
            if #k > 32 or not k:match(M.DATA_KEY_PATTERN) then return false end
        elseif math.type(k) ~= 'integer' or k < 1 then
            return false
        end
        if not data_ok(x, depth + 1, budget) then return false end
    end
    return true
end

---Confere o `data` opcional do `gov.panel` (forma, tamanho e tipos; não o significado).
---@param d any
---@return boolean
function M.validate_data(d)
    if type(d) ~= 'table' or type(d.view) ~= 'string' or #d.view > 32 or not d.view:match('^[a-z0-9_]+$') then return false end
    if d.blocks ~= nil and type(d.blocks) ~= 'table' then return false end
    return data_ok(d, 1, { n = 0 })
end

---Valida o payload do comando `gov.panel` (mesmos limites do contrato v0.5). Um `data` fora do
---formato é descartado (o painel segue só com o texto), sem recusar o painel.
---@param p any
---@return boolean ok, string? err
function M.validate_panel(p)
    if type(p) ~= 'table' then return false, 'invalid_payload' end
    if not validate.citizenid(p.citizenid) then return false, 'invalid_citizenid' end
    if not line(p.title, 80) then return false, 'invalid_title' end
    if type(p.sections) ~= 'table' or #p.sections > 8 then return false, 'invalid_sections' end
    for _, s in ipairs(p.sections) do
        if type(s) ~= 'table' or not line(s.title, 80) or type(s.rows) ~= 'table' or #s.rows > 40 then return false, 'invalid_sections' end
        for _, r in ipairs(s.rows) do
            if type(r) ~= 'table' or not line(r.label, 80) or not line(r.value, 120) then return false, 'invalid_sections' end
        end
    end
    if type(p.options) ~= 'table' or #p.options > 20 then return false, 'invalid_options' end
    for _, o in ipairs(p.options) do
        if type(o) ~= 'table' or not line(o.label, 80) or type(o.action) ~= 'string' or #o.action > 64
            or not o.action:match(M.ACTION_PATTERN) then
            return false, 'invalid_options'
        end
        if o.params ~= nil and type(o.params) ~= 'table' then return false, 'invalid_options' end
        if o.inputs ~= nil then
            if type(o.inputs) ~= 'table' or #o.inputs > 8 then return false, 'invalid_options' end
            for _, inp in ipairs(o.inputs) do
                if type(inp) ~= 'table' or type(inp.name) ~= 'string' or #inp.name > 32 or not inp.name:match(M.KEY_PATTERN)
                    or not line(inp.label, 80) or (inp.type ~= 'number' and inp.type ~= 'text') then
                    return false, 'invalid_options'
                end
            end
        end
    end
    if p.data ~= nil and not M.validate_data(p.data) then
        -- Opcional: sem ele a tela usa o texto. Não recusa o painel inteiro por causa do campo novo.
        p.data = nil
    end
    if p.notice ~= nil then
        if type(p.notice) ~= 'table' or type(p.notice.code) ~= 'string' or not p.notice.code:match('^[a-z][a-z_]*$')
            or not Text.check(p.notice.text, 200) then
            return false, 'invalid_notice'
        end
    end
    return true
end

-----------------------------------------------------------------------------
-- Serviço
-----------------------------------------------------------------------------

---@param opts { cfg: table, emit: fun(type: string, payload: table), get_citizenid: fun(src: integer): string?, get_source: fun(citizenid: string): integer?, now_ms: fun(): integer, show: fun(src: integer, panel: table, cb: fun(shown: boolean?)), notify?: fun(src: integer, text: string), log?: fun(level: string, msg: string) }
function M.new(opts)
    return setmetatable({
        cfg = opts.cfg,
        emit = opts.emit,
        get_citizenid = opts.get_citizenid,
        get_source = opts.get_source,
        now_ms = opts.now_ms,
        show = opts.show,
        notify = opts.notify or function() end,
        log = opts.log or function() end,
        actions = Limiter.new(opts.cfg.action_rate),
        views = Limiter.new(opts.cfg.view_rate),
    }, M)
end

---Clique no painel (evento de rede do cliente). O citizenid é o do source.
---@param src integer
---@param action any
---@param params any
---@return string outcome 'emitted' | 'disabled' | 'no_player' | 'invalid' | 'rate_limited'
function M:on_client_action(src, action, params)
    if not self.cfg.enabled then
        self.notify(src, 'O painel do governo está desligado neste servidor.')
        return 'disabled'
    end
    local citizenid = self.get_citizenid(src)
    if not citizenid then return 'no_player' end
    local payload, err = M.build_action(citizenid, action, params)
    if not payload then
        self.log('warn', ('gov.action descartado (source %s): %s'):format(tostring(src), tostring(err)))
        return 'invalid'
    end
    local limiter = payload.action == 'panel.view' and self.views or self.actions
    if not limiter:allow(citizenid, self.now_ms()) then
        self.notify(src, 'Muitas ações seguidas. Espere alguns segundos.')
        return 'rate_limited'
    end
    self.emit('gov.action', payload)
    return 'emitted'
end

---Handler assíncrono do comando `gov.panel`.
---@param cmd table
---@param complete fun(status: string, detail?: string, data?: table): boolean
---@return string? status, string? detail
function M:panel_command(cmd, complete)
    local p = cmd.payload
    local had_data = type(p) == 'table' and p.data ~= nil
    local ok, err = M.validate_panel(p)
    if ok and had_data and p.data == nil then self.log('warn', 'gov.panel: campo data fora do formato; painel segue só com o texto') end
    if not ok then
        -- O motor só conhece os códigos genéricos (privacy.ts KNOWN_DETAIL_CODES): o específico vai ao log.
        self.log('warn', ('gov.panel recusado: %s'):format(tostring(err)))
        return 'rejected', err == 'invalid_citizenid' and err or 'invalid_payload'
    end
    local src = self.get_source(p.citizenid)
    if not src then return 'rejected', 'player_offline' end
    self.show(src, p, function(shown)
        if shown == nil then
            complete('failed', 'client_timeout')
        else
            complete('ok', nil, { shown = shown == true })
        end
    end)
    return nil
end

---Saída do jogador: esquece as janelas do limite.
---@param citizenid string
function M:forget(citizenid)
    self.actions:forget(citizenid)
    self.views:forget(citizenid)
end

return M
