-- Journal persistente de ids de comando (dedupe que sobrevive a reinício da ponte).
-- Guarda, por id, o resultado final ou a marca "pendente" (comando assíncrono em execução).
-- Lógica pura: o armazenamento é injetado (no servidor: KVP do recurso, JSON).
-- Limite de entradas: as mais antigas saem primeiro (o motor só reentrega comandos pendentes,
-- então só precisamos lembrar dos recentes).
local Journal = {}
Journal.__index = Journal

local KEY = 'lw:cmd_journal'

---@param opts { store: { get: fun(key: string): table?, set: fun(key: string, value: table) }, max?: integer, key?: string }
function Journal.new(opts)
    local self = setmetatable({
        store = opts.store,
        max = opts.max or 500,
        key = opts.key or KEY,
        entries = {}, -- lista { id, r? = {status, detail?, data?}, p? = true }
        index = {},   -- id -> entrada
    }, Journal)
    local saved = self.store.get(self.key)
    if type(saved) == 'table' and type(saved.entries) == 'table' then
        for _, e in ipairs(saved.entries) do
            if type(e) == 'table' and type(e.id) == 'string' and not self.index[e.id] then
                local entry = { id = e.id }
                if type(e.r) == 'table' and type(e.r.status) == 'string' then
                    entry.r = { status = e.r.status, detail = e.r.detail, data = e.r.data }
                else
                    entry.p = true
                end
                self.entries[#self.entries + 1] = entry
                self.index[e.id] = entry
            end
        end
    end
    return self
end

---Despeja as entradas mais antigas JÁ RESOLVIDAS acima do limite. Pendentes nunca saem
---(um comando longo despejado seria reexecutado após reinício); o limite pode ser excedido
---enquanto houver mais pendentes que `max`.
function Journal:_save()
    local excess = #self.entries - self.max
    if excess > 0 then
        local kept = {}
        for _, e in ipairs(self.entries) do
            if excess > 0 and e.r then
                self.index[e.id] = nil
                excess = excess - 1
            else
                kept[#kept + 1] = e
            end
        end
        self.entries = kept
    end
    self.store.set(self.key, { v = 1, entries = self.entries })
end

---@param id string
---@return { result: table? }? nil = id nunca visto; result nil = estava pendente
function Journal:get(id)
    local e = self.index[id]
    if not e then return nil end
    return { result = e.r }
end

---Marca o comando como aceito e em execução.
---@param id string
function Journal:pending(id)
    if self.index[id] then return end
    local e = { id = id, p = true }
    self.entries[#self.entries + 1] = e
    self.index[id] = e
    self:_save()
end

---Grava o resultado final (não sobrescreve um resultado já gravado).
---@param id string
---@param result table { status, detail?, data? }
function Journal:done(id, result)
    local e = self.index[id]
    if e and e.r then return end
    if not e then
        e = { id = id }
        self.entries[#self.entries + 1] = e
        self.index[id] = e
    end
    e.p = nil
    e.r = { status = result.status, detail = result.detail, data = result.data }
    self:_save()
end

return Journal
