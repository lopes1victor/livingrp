-- Roteia comandos do motor para handlers registrados por tipo.
-- Garante: dedupe por id (nunca reexecuta), deadline vencido -> failed, tipo do contrato
-- sem handler -> rejected "não implementado", erro no handler -> failed.
-- Lógica pura: relógio e handlers injetados.
local validate = require 'modules.validate'
local time = require 'modules.time'
local uuid = require 'modules.uuid'

local Dispatcher = {}
Dispatcher.__index = Dispatcher

local STATUS = { ok = true, failed = true, rejected = true }

---@param opts { ledger: table, now?: fun(): number, log?: fun(level: string, msg: string) }
function Dispatcher.new(opts)
    return setmetatable({
        ledger = opts.ledger,
        now = opts.now or os.time,
        log = opts.log or function() end,
        handlers = {},
    }, Dispatcher)
end

---Registra o handler de um tipo. handler(cmd) -> status, detail?, data?
---@param cmd_type string
---@param handler fun(cmd: table): string, string?, table?
function Dispatcher:register(cmd_type, handler)
    self.handlers[cmd_type] = handler
end

---Ordena um lote de comandos por seq (sem confiar na ordem recebida).
---@param commands table[]
---@return table[]
function Dispatcher.sort(commands)
    local list = {}
    for _, c in ipairs(commands) do
        if type(c) == 'table' then list[#list + 1] = c end
    end
    table.sort(list, function(a, b)
        local sa = type(a.seq) == 'number' and a.seq or math.huge
        local sb = type(b.seq) == 'number' and b.seq or math.huge
        return sa < sb
    end)
    return list
end

local function result(status, detail, data)
    return { status = status, detail = detail, data = data }
end

---Processa um comando.
---@param cmd table
---@return string action 'report' (novo resultado), 'resend' (já executado; reenviar resultado), 'skip' (sem id válido)
---@return table? result
function Dispatcher:process(cmd)
    if type(cmd) == 'table' and type(cmd.seq) == 'number' then
        self.ledger:observe_seq(cmd.seq)
    end

    local ok, err = validate.command(cmd)
    if not ok then
        if type(cmd) == 'table' and uuid.is_valid(cmd.id) then
            if self.ledger:get(cmd.id) then
                self.ledger:requeue(cmd.id)
                return 'resend', self.ledger:get(cmd.id).result
            end
            local r = result('rejected', err)
            self.ledger:put(cmd.id, r)
            return 'report', r
        end
        self.log('warn', 'comando descartado sem id válido: ' .. tostring(err))
        return 'skip', nil
    end

    local existing = self.ledger:get(cmd.id)
    if existing then
        -- O motor reentregou: nunca reexecuta, só reenvia o mesmo resultado (idempotente no motor).
        self.ledger:requeue(cmd.id)
        return 'resend', existing.result
    end

    local r
    if cmd.deadline and time.parse_iso8601(cmd.deadline) <= self.now() then
        r = result('failed', 'deadline')
    else
        local handler = self.handlers[cmd.type]
        if not handler then
            if validate.COMMAND_TYPES[cmd.type] then
                r = result('rejected', 'não implementado')
            else
                r = result('rejected', 'tipo de comando desconhecido')
            end
        else
            local okh, status, detail, data = pcall(handler, cmd)
            if not okh then
                self.log('error', ('handler de %s falhou: %s'):format(cmd.type, tostring(status)))
                r = result('failed', 'erro interno da ponte')
            elseif not STATUS[status] then
                self.log('error', ('handler de %s devolveu status inválido'):format(cmd.type))
                r = result('failed', 'erro interno da ponte')
            else
                r = result(status, detail, data)
            end
        end
    end

    self.ledger:put(cmd.id, r)
    return 'report', r
end

return Dispatcher
