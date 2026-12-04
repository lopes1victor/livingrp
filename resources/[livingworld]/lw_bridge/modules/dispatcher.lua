-- Roteia comandos do motor para handlers registrados por tipo.
-- Garante: dedupe por id (nunca reexecuta), deadline vencido -> failed, tipo do contrato
-- sem handler -> rejected "não implementado", erro no handler -> failed.
-- Handlers assíncronos (register_async): o comando fica pendente no ledger até complete().
-- Lógica pura: relógio e handlers injetados.
local validate = require 'modules.validate'
local time = require 'modules.time'
local uuid = require 'modules.uuid'
local ErrText = require 'modules.errtext'

local Dispatcher = {}
Dispatcher.__index = Dispatcher

local STATUS = { ok = true, failed = true, rejected = true }

---@param opts { ledger: table, now?: fun(): number, log?: fun(level: string, msg: string), deadline_grace_s?: number }
function Dispatcher.new(opts)
    return setmetatable({
        ledger = opts.ledger,
        now = opts.now or os.time,
        log = opts.log or function() end,
        -- Tolerância de relógio entre motor e servidor (docs/CONTRACT.md §2).
        deadline_grace_s = opts.deadline_grace_s or 0,
        handlers = {},
        replays = {},
    }, Dispatcher)
end

---Registra o handler de um tipo. handler(cmd) -> status, detail?, data?
---Opcional: opts.replay(cmd) -> status?, detail?, data? devolve o resultado JÁ GRAVADO em estado
---persistente (ex.: idempotency_key no KVP) ou nil. O replay é consultado antes do deadline:
---um resultado já gravado sempre vence o deadline (o efeito já aconteceu).
---@param cmd_type string
---@param handler fun(cmd: table): string, string?, table?
---@param opts? { replay?: fun(cmd: table): string?, string?, table? }
function Dispatcher:register(cmd_type, handler, opts)
    self.handlers[cmd_type] = handler
    self.replays[cmd_type] = opts and opts.replay or nil
    self.async = self.async or {}
    self.async[cmd_type] = opts and opts.async or nil
end

---Registra um handler ASSÍNCRONO (comandos físicos de longa duração). handler(cmd, complete):
--- - pode devolver status, detail?, data? na hora (ex.: rejected por payload inválido);
--- - ou devolver nil e chamar complete(status, detail?, data?) depois, de qualquer thread.
---Enquanto não completa, o comando fica "pendente" no ledger: conta para o dedupe (reentrega
---não reexecuta) mas não é reportado. complete só vale na primeira chamada.
---opts.on_pending(cmd) / opts.on_done(cmd, result): ganchos para persistir (journal em KVP);
---opts.replay: como em register (resultado gravado vence o deadline).
---@param cmd_type string
---@param handler fun(cmd: table, complete: fun(status: string, detail?: string, data?: table): boolean): string?, string?, table?
---@param opts? { replay?: function, on_pending?: fun(cmd: table), on_done?: fun(cmd: table, r: table) }
function Dispatcher:register_async(cmd_type, handler, opts)
    opts = opts or {}
    self:register(cmd_type, handler, { replay = opts.replay, async = opts })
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

local PENDING = { status = 'pending' } -- resultado ainda não existe (comando assíncrono em execução)

---Processa um comando.
---@param cmd table
---@return string action 'report' (novo resultado), 'resend' (já executado; reenviar resultado),
---  'pending' (assíncrono aceito, resultado ainda não existe), 'skip' (sem id válido)
---@return table? result ({status='pending'} quando action == 'pending')
function Dispatcher:process(cmd)
    if type(cmd) == 'table' and type(cmd.seq) == 'number' then
        self.ledger:observe_seq(cmd.seq)
    end

    local ok, err = validate.command(cmd)
    if not ok then
        if type(cmd) == 'table' and uuid.is_valid(cmd.id) then
            local rec = self.ledger:get(cmd.id)
            if rec then
                if rec.pending then return 'pending', PENDING end
                self.ledger:requeue(cmd.id)
                return 'resend', rec.result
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
        -- Ainda em execução (assíncrono): reentrega não reexecuta e não há o que reenviar.
        if existing.pending then return 'pending', PENDING end
        -- O motor reentregou: nunca reexecuta, só reenvia o mesmo resultado (idempotente no motor).
        self.ledger:requeue(cmd.id)
        return 'resend', existing.result
    end

    local hooks = self.async and self.async[cmd.type]
    local r = self:_replay(cmd)
    if r == nil then
        if self:expired(cmd) then
            r = result('failed', 'deadline')
        elseif hooks and self.handlers[cmd.type] then
            return self:_run_async(cmd, hooks)
        else
            r = self:_run(cmd)
        end
    end

    self.ledger:put(cmd.id, r)
    if hooks and hooks.on_done then pcall(hooks.on_done, cmd, r) end
    return 'report', r
end

-- Handler assíncrono: o comando fica pendente (dedupe) até complete().
function Dispatcher:_run_async(cmd, hooks)
    local id = cmd.id
    self.ledger:put_pending(id)
    if hooks.on_pending then pcall(hooks.on_pending, cmd) end

    local function complete(status, detail, data)
        if not STATUS[status] then
            self.log('error', ('handler de %s completou com status inválido'):format(cmd.type))
            status, detail, data = 'failed', 'bridge_internal_error', nil
        end
        local r = result(status, detail, data)
        if not self.ledger:resolve(id, r) then return false end
        if hooks.on_done then pcall(hooks.on_done, cmd, r) end
        return true
    end

    local okh, status, detail, data = pcall(self.handlers[cmd.type], cmd, complete)
    if not okh then
        self.log('error', ('handler de %s falhou: %s'):format(cmd.type, tostring(status)))
        complete('failed', 'bridge_internal_error', { error = ErrText.sanitize(status) })
    elseif status ~= nil then
        complete(status, detail, data)
    end

    local rec = self.ledger:get(id)
    if rec and not rec.pending then return 'report', rec.result end
    return 'pending', PENDING
end


---O deadline do comando já passou (com a tolerância de relógio)?
---@param cmd table
---@return boolean
function Dispatcher:expired(cmd)
    if not cmd.deadline then return false end
    return time.parse_iso8601(cmd.deadline) + self.deadline_grace_s <= self.now()
end

-- Resultado já gravado em estado persistente do handler (vence o deadline).
function Dispatcher:_replay(cmd)
    local replay = self.replays[cmd.type]
    if not replay then return nil end
    local ok, status, detail, data = pcall(replay, cmd)
    if not ok then
        self.log('error', ('replay de %s falhou: %s'):format(cmd.type, tostring(status)))
        return nil
    end
    if status == nil then return nil end
    if not STATUS[status] then
        self.log('error', ('replay de %s devolveu status inválido'):format(cmd.type))
        return nil
    end
    return result(status, detail, data)
end

function Dispatcher:_run(cmd)
    local handler = self.handlers[cmd.type]
    if not handler then
        if validate.COMMAND_TYPES[cmd.type] then
            return result('rejected', 'not_implemented')
        end
        return result('rejected', 'unknown_command_type')
    end
    local okh, status, detail, data = pcall(handler, cmd)
    if not okh then
        self.log('error', ('handler de %s falhou: %s'):format(cmd.type, tostring(status)))
        -- o texto do erro (curto, saneado) vai em data.error: o motor grava e loga
        return result('failed', 'bridge_internal_error', { error = ErrText.sanitize(status) })
    elseif not STATUS[status] then
        self.log('error', ('handler de %s devolveu status inválido'):format(cmd.type))
        return result('failed', 'bridge_internal_error')
    end
    return result(status, detail, data)
end

return Dispatcher
