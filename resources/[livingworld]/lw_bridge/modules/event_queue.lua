-- Fila de eventos ponte -> motor (memória), com envio em lote, backoff e limite.
-- Lógica pura: o relógio (now_ms) e o gerador aleatório são injetados.
local backoff = require 'modules.backoff'

local Queue = {}
Queue.__index = Queue

---@class EventQueueOpts
---@field max? integer limite de eventos na fila (padrão 1000)
---@field batch_size? integer eventos por POST (padrão 50)
---@field base_ms? integer backoff inicial (padrão 1000)
---@field max_backoff_ms? integer backoff máximo (padrão 30000)
---@field rand? fun(a: integer, b: integer): integer

---@param opts? EventQueueOpts
function Queue.new(opts)
    opts = opts or {}
    return setmetatable({
        max = opts.max or 1000,
        batch_size = opts.batch_size or 50,
        base_ms = opts.base_ms or 1000,
        max_backoff_ms = opts.max_backoff_ms or 30000,
        rand = opts.rand,
        items = {},        -- { event = table, key = string? }
        in_flight = nil,   -- set de ids enviados no POST em andamento
        failures = 0,
        next_at = 0,
        dropped = 0,
    }, Queue)
end

function Queue:size()
    return #self.items
end

---Enfileira um evento. Com coalesce_key, substitui um evento pendente (não em voo) com a mesma chave
---(usado em player.position: só a posição mais recente interessa).
---Se a fila estiver cheia, descarta o coalescível mais antigo (ou, sem nenhum, o mais antigo).
---@param event table { id, type, occurred_at, payload }
---@param coalesce_key? string
---@return table? dropped evento descartado, se houver
function Queue:push(event, coalesce_key)
    if coalesce_key then
        for i = 1, #self.items do
            local it = self.items[i]
            if it.key == coalesce_key and not (self.in_flight and self.in_flight[it.event.id]) then
                self.items[i] = { event = event, key = coalesce_key }
                return nil
            end
        end
    end
    local dropped
    if #self.items >= self.max then
        -- Descarta primeiro o item coalescível mais antigo (ex.: player.position, logo substituída
        -- por outra amostra); só sem nenhum deles descarta o mais antigo de qualquer tipo
        -- (player.loaded/dropped valem mais).
        local victim = 1
        for i = 1, #self.items do
            if self.items[i].key ~= nil then victim = i; break end
        end
        dropped = table.remove(self.items, victim).event
        self.dropped = self.dropped + 1
    end
    self.items[#self.items + 1] = { event = event, key = coalesce_key }
    return dropped
end

---Pronto para enviar agora?
---@param now_ms integer
function Queue:ready(now_ms)
    return #self.items > 0 and self.in_flight == nil and now_ms >= self.next_at
end

---Retira (sem remover) o próximo lote e o marca como em voo.
---@return table[] events
function Queue:take_batch()
    local batch, flight = {}, {}
    for i = 1, math.min(self.batch_size, #self.items) do
        local ev = self.items[i].event
        batch[#batch + 1] = ev
        flight[ev.id] = true
    end
    self.in_flight = flight
    return batch
end

---Processa a resposta 200 do motor: remove aceitos, duplicados e rejeitados.
---Ids do lote que o motor não mencionou continuam na fila (serão reenviados).
---Se a resposta não confirmou nenhum evento, conta como falha (evita laço de reenvio sem pausa).
---@param resp table { accepted?: string[], duplicates?: string[], rejected?: {id: string, reason: string}[] }
---@param now_ms integer
---@return integer removed, table[] rejected
function Queue:ack(resp, now_ms)
    local done, rejected = {}, {}
    if type(resp) == 'table' then
        for _, list in ipairs({ resp.accepted, resp.duplicates }) do
            if type(list) == 'table' then
                for _, id in ipairs(list) do done[id] = true end
            end
        end
        if type(resp.rejected) == 'table' then
            for _, r in ipairs(resp.rejected) do
                if type(r) == 'table' and r.id ~= nil then
                    done[r.id] = true
                    rejected[#rejected + 1] = r
                end
            end
        end
    end
    local kept, removed = {}, 0
    for _, it in ipairs(self.items) do
        if done[it.event.id] then
            removed = removed + 1
        else
            kept[#kept + 1] = it
        end
    end
    self.items = kept
    if removed == 0 then
        self:fail(now_ms or 0)
    else
        self.in_flight = nil
        self.failures = 0
        self.next_at = 0
    end
    return removed, rejected
end

---Falha de envio (rede, 5xx, 401...): mantém os eventos e agenda nova tentativa.
---@param now_ms integer
---@return integer delay_ms
function Queue:fail(now_ms)
    self.in_flight = nil
    self.failures = self.failures + 1
    local d = backoff.delay(self.failures, self.base_ms, self.max_backoff_ms, self.rand)
    self.next_at = now_ms + d
    return d
end

return Queue
