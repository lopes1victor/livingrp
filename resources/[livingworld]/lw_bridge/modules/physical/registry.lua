-- Registro PERSISTIDO (KVP) das entidades físicas que a ponte criou, por citizen_id.
-- Serve para, ao reiniciar a ponte (ou o servidor), avisar o motor que essas entidades sumiram
-- (`npc.entity.state` dematerialized {detail:"bridge_restart"}) com task_id/command_id/coords.
-- Lógica pura: armazenamento injetado.
--
-- Também gera o `state_seq` dos eventos npc.entity.state: inteiro crescente por citizen_id
-- que continua crescendo depois de um reinício (base no relógio em ms).
local uuid = require 'modules.uuid'
local geo = require 'modules.physical.geo'

local Registry = {}
Registry.__index = Registry

local KEY = 'lw:phys_entities'

---Eventos bridge_restart a emitir a partir do registro drenado. Só cidadãos com citizen_id UUID e
---task_id string; ids e posição vêm SÓ do registro do servidor (nunca de state bag de entidade).
---@param items table<string, table> resultado de :drain()
---@return { citizen_id: string, task_id: string, command_id?: string, coords?: table, heading: number }[], integer invalid
function Registry.restart_events(items)
    local out, invalid = {}, 0
    for cid, k in pairs(items or {}) do
        if uuid.is_valid(cid) and type(k) == 'table' and type(k.task_id) == 'string' and #k.task_id <= 64 then
            out[#out + 1] = {
                citizen_id = cid,
                task_id = k.task_id,
                command_id = uuid.is_valid(k.command_id) and k.command_id or nil,
                coords = type(k.coords) == 'table' and geo.coords(k.coords) or nil,
                heading = geo.finite(k.heading) and k.heading or 0.0,
            }
        else
            invalid = invalid + 1
        end
    end
    table.sort(out, function(a, b) return a.citizen_id < b.citizen_id end)
    return out, invalid
end

---Plano de limpeza no start: quais entidades marcadas com lw:citizen_id apagar.
---Só apaga se o citizen_id está no registro do SERVIDOR **e** o net id da entidade é um dos
---net ids gravados para ele (ped_net/veh_net/crew_nets: os ocupantes do carro). Marca fora do registro (ou com net id que não
---bate) é IGNORADA: um cliente pode marcar qualquer entidade que controla (inclusive o carro de
---outro jogador) e a ponte não pode apagar por isso.
---@param tagged { ent: integer, cid: any, net: integer? }[]
---@param items table<string, table> registro drenado
---@return integer[] to_delete, integer ignored
local function listed(list, net)
    if type(list) ~= 'table' then return false end
    for _, n in ipairs(list) do
        if n == net then return true end
    end
    return false
end

function Registry.cleanup_plan(tagged, items)
    local del, ignored = {}, 0
    for _, t in ipairs(tagged or {}) do
        local k = type(t.cid) == 'string' and items and items[t.cid] or nil
        local net = math.tointeger(t.net)
        if type(k) == 'table' and net and net > 0 and (net == k.ped_net or net == k.veh_net or listed(k.crew_nets, net)) then
            del[#del + 1] = t.ent
        else
            ignored = ignored + 1
        end
    end
    return del, ignored
end

---@param opts { store: { get: fun(k: string): table?, set: fun(k: string, v: table) }, key?: string }
function Registry.new(opts)
    local self = setmetatable({ store = opts.store, key = opts.key or KEY, items = {}, seqs = {} }, Registry)
    local saved = self.store.get(self.key)
    if type(saved) == 'table' and type(saved.items) == 'table' then
        for cid, it in pairs(saved.items) do
            if type(cid) == 'string' and type(it) == 'table' then self.items[cid] = it end
        end
    end
    return self
end

function Registry:_save()
    self.store.set(self.key, { v = 1, items = self.items })
end

---@param citizen_id string
---@param info table { task_id, command_id?, coords?, heading?, ped_net?, veh_net? }
function Registry:put(citizen_id, info)
    self.items[citizen_id] = info
    self:_save()
end

---Atualiza campos de um registro existente (ex.: última posição, task/command atuais).
function Registry:update(citizen_id, fields)
    local it = self.items[citizen_id]
    if not it then return end
    for k, v in pairs(fields) do it[k] = v end
    self:_save()
end

---Esquece o net id de uma entidade que sumiu sem a ponte apagar (entity_lost): o net id pode
---ser reaproveitado pelo jogo para a entidade de outro jogador, e a limpeza no start não pode
---apagá-la por engano.
---@param citizen_id string
---@param field 'ped_net'|'veh_net'
function Registry:clear_net(citizen_id, field)
    local it = self.items[citizen_id]
    if not it or it[field] == nil then return end
    it[field] = nil
    self:_save()
end

function Registry:get(citizen_id)
    return self.items[citizen_id]
end

function Registry:remove(citizen_id)
    if self.items[citizen_id] == nil then return end
    self.items[citizen_id] = nil
    self:_save()
end

---Retira e devolve tudo (usado no start da ponte).
---@return table<string, table>
function Registry:drain()
    local all = self.items
    self.items = {}
    self:_save()
    return all
end

---Próximo state_seq do cidadão: sempre > anterior e >= relógio em ms (monotônico entre reinícios).
---@param citizen_id string
---@param now_s number os.time()
---@return integer
function Registry:next_state_seq(citizen_id, now_s)
    local last = self.seqs[citizen_id] or 0
    local base = math.floor(now_s) * 1000
    local n = last + 1
    if base > n then n = base end
    self.seqs[citizen_id] = n
    return n
end

return Registry
