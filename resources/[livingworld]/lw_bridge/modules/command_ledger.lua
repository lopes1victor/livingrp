-- Registro dos comandos já executados (dedupe por id), maior seq visto
-- e caixa de saída dos resultados a reportar ao motor, com backoff por resultado.
-- Lógica pura.
local backoff = require 'modules.backoff'

local Ledger = {}
Ledger.__index = Ledger

---@param opts? { max?: integer, base_ms?: integer, max_backoff_ms?: integer, rand?: function }
function Ledger.new(opts)
    opts = opts or {}
    return setmetatable({
        max = opts.max or 2000,
        base_ms = opts.base_ms or 1000,
        max_backoff_ms = opts.max_backoff_ms or 30000,
        rand = opts.rand,
        max_seq = 0,
        records = {}, -- id -> { result, reported, failures, next_at, pending? }
        order = {},   -- ids por ordem de inserção (para despejo)
    }, Ledger)
end

---Atualiza o maior seq processado.
---@param seq integer
function Ledger:observe_seq(seq)
    if type(seq) == 'number' and seq > self.max_seq then
        self.max_seq = math.tointeger(seq) or self.max_seq
    end
end

---@param id string
---@return table? record
function Ledger:get(id)
    return self.records[id]
end

---Registra o resultado final de um comando (a reportar).
---@param id string
---@param result table { status, detail?, data? }
function Ledger:put(id, result)
    if self.records[id] then return end
    self.records[id] = { result = result, reported = false, failures = 0, next_at = 0 }
    self.order[#self.order + 1] = id
    self:_evict()
end

---Registra um comando aceito cujo resultado ainda não existe (handler assíncrono).
---Conta para o dedupe, mas só entra na caixa de saída depois de `resolve`.
---@param id string
function Ledger:put_pending(id)
    if self.records[id] then return end
    self.records[id] = { result = nil, pending = true, reported = false, failures = 0, next_at = 0 }
    self.order[#self.order + 1] = id
    self:_evict()
end

---Grava o resultado final de um comando pendente. Só a primeira chamada vale.
---@param id string
---@param result table { status, detail?, data? }
---@return boolean resolved
function Ledger:resolve(id, result)
    local rec = self.records[id]
    if not rec or not rec.pending then return false end
    rec.pending = nil
    rec.result = result
    rec.reported = false
    rec.next_at = 0
    return true
end

---Despeja os registros mais antigos JÁ reportados quando passa do limite.
---Resultados ainda não entregues nunca são despejados.
function Ledger:_evict()
    local excess = #self.order - self.max
    if excess <= 0 then return end
    local kept = {}
    for _, id in ipairs(self.order) do
        local rec = self.records[id]
        if excess > 0 and rec and rec.reported then
            self.records[id] = nil
            excess = excess - 1
        else
            kept[#kept + 1] = id
        end
    end
    self.order = kept
end

---Marca um registro para ser reportado de novo (ex.: o motor reentregou o comando).
---@param id string
function Ledger:requeue(id)
    local rec = self.records[id]
    if rec and not rec.pending then
        rec.reported = false
        rec.next_at = 0
    end
end

---Ids com resultado pendente de envio e prontos agora.
---@param now_ms integer
---@return string[]
function Ledger:due(now_ms)
    local out = {}
    for _, id in ipairs(self.order) do
        local rec = self.records[id]
        if rec and not rec.pending and not rec.reported and now_ms >= rec.next_at then
            out[#out + 1] = id
        end
    end
    return out
end

---Resultado entregue (200) ou descartado de vez (409/400/404).
---@param id string
function Ledger:mark_reported(id)
    local rec = self.records[id]
    if rec then
        rec.reported = true
        rec.failures = 0
    end
    self:_evict()
end

---Falha transitória ao reportar: agenda nova tentativa.
---@param id string
---@param now_ms integer
---@return integer? delay_ms
function Ledger:report_failed(id, now_ms)
    local rec = self.records[id]
    if not rec then return nil end
    rec.failures = rec.failures + 1
    local d = backoff.delay(rec.failures, self.base_ms, self.max_backoff_ms, self.rand)
    rec.next_at = now_ms + d
    return d
end

return Ledger
