-- Cliente HTTP mínimo sobre PerformHttpRequest, síncrono dentro de uma thread (Citizen.Await).
-- Nunca loga headers nem o token.
local Http = {}
Http.__index = Http

---@param base_url string
---@param token string
function Http.new(base_url, token)
    return setmetatable({ base_url = base_url, token = token }, Http)
end

---Executa uma requisição e espera a resposta (ou o timeout local).
---@param method string
---@param path string
---@param body? table será codificado em JSON
---@param opts? { auth?: boolean, timeout_ms?: integer }
---@return integer status 0 = sem resposta (rede/timeout)
---@return table? json corpo decodificado (quando JSON)
---@return string? err
function Http:request(method, path, body, opts)
    opts = opts or {}
    local headers = { ['Accept'] = 'application/json' }
    local payload = ''
    if body ~= nil then
        headers['Content-Type'] = 'application/json'
        payload = json.encode(body)
    end
    if opts.auth ~= false and self.token ~= '' then
        headers['Authorization'] = 'Bearer ' .. self.token
    end

    local p = promise.new()
    local done = false
    local function finish(status, text, err)
        if done then return end
        done = true
        p:resolve({ status = status, text = text, err = err })
    end

    -- Watchdog próprio: não depende do timeout interno do PerformHttpRequest.
    SetTimeout(opts.timeout_ms or 10000, function()
        finish(0, nil, 'timeout')
    end)

    PerformHttpRequest(self.base_url .. path, function(status, text, _, err_data)
        -- Em status != 2xx o FiveM entrega o corpo em err_data (string).
        if (text == nil or text == '') and type(err_data) == 'string' and err_data:sub(1, 1) == '{' then
            text = err_data
        end
        finish(tonumber(status) or 0, text, (tonumber(status) or 0) == 0 and tostring(err_data) or nil)
    end, method, payload, headers)

    local r = Citizen.Await(p)
    local decoded
    if type(r.text) == 'string' and r.text ~= '' then
        local ok, value = pcall(json.decode, r.text)
        if ok and type(value) == 'table' then decoded = value end
    end
    return r.status, decoded, r.err
end

return Http
