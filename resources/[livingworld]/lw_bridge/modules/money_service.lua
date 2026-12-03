-- money.charge_player / money.pay_player com idempotência por idempotency_key.
-- Lógica pura: o armazenamento (KVP do servidor) e o adaptador do Qbox são injetados.
--
-- Protocolo de idempotência (store persistente, chave 'money:<idempotency_key>'):
--   1. registro 'done' com a mesma impressão digital  -> devolve o resultado gravado (não move dinheiro);
--   2. registro com impressão digital diferente       -> rejected (chave reutilizada);
--   3. registro 'applying' (queda no meio da operação) -> failed 'estado incerto' (não move dinheiro de novo);
--   4. sem registro: grava 'applying', move o dinheiro, persiste o jogador (Save), grava 'done'.
-- Os casos 1 e 3 ficam em replay(), que o dispatcher consulta ANTES do deadline: um resultado já
-- gravado sempre vence o deadline (o dinheiro já se moveu ou pode ter se movido).
--
-- Impressão digital = tipo|citizenid|conta|amount_cents. O `reason` fica de FORA de propósito:
-- é texto descritivo; a mesma chave com outro reason devolve o resultado gravado (docs/CONTRACT.md).
--
-- Só operações que moveram dinheiro (ou podem ter movido) ficam gravadas; recusas sem efeito
-- (jogador offline, saldo insuficiente) não consomem a chave.
local validate = require 'modules.validate'
local time = require 'modules.time'

local MoneyService = {}
MoneyService.__index = MoneyService

MoneyService.KEY_PREFIX = 'money:'

---@class MoneyPlayers
---@field get_source fun(citizenid: string): integer? fonte do jogador se ONLINE e logado
---@field get_balance fun(src: integer, account: string): number?
---@field remove fun(src: integer, account: string, units: integer, reason: string): boolean
---@field add fun(src: integer, account: string, units: integer, reason: string): boolean
---@field persist? fun(src: integer) grava o jogador no banco agora (qbx_core Save)
---@field statement? fun(kind: 'charge'|'pay', src: integer, citizenid: string, units: integer, reason: string)

---@class MoneyStore
---@field get fun(key: string): table?
---@field set fun(key: string, value: table)
---@field delete fun(key: string)

---@param opts { store: MoneyStore, players: MoneyPlayers, max_cents: integer, now_iso?: fun(): string, log?: fun(level: string, msg: string) }
function MoneyService.new(opts)
    return setmetatable({
        store = opts.store,
        players = opts.players,
        max_cents = opts.max_cents,
        now_iso = opts.now_iso or function() return '' end,
        log = opts.log or function() end,
    }, MoneyService)
end

local function fingerprint(kind, p)
    return table.concat({ kind, p.citizenid, p.account, tostring(p.amount_cents) }, '|')
end

local function store_key(idem)
    return MoneyService.KEY_PREFIX .. idem
end

local function flag_of(kind)
    return (kind == 'charge') and 'charged' or 'paid'
end

---Resultado já gravado para a idempotency_key deste comando, se houver.
---Não move dinheiro. Devolve nil quando não há registro aplicável (o comando segue o fluxo normal).
---@param kind 'charge'|'pay'
---@param cmd table
---@return string? status, string? detail, table? data
function MoneyService:replay(kind, cmd)
    local p = validate.money_payload(cmd.payload, self.max_cents)
    if not p then return nil end
    local key = store_key(p.idempotency_key)
    local rec = self.store.get(key)
    if not rec then return nil end
    local fp = fingerprint(kind, p)
    if rec.fp ~= fp then return nil end -- tratado em execute(): rejected
    if rec.state == 'done' then
        return rec.status, rec.detail, rec.data
    end
    -- 'applying': a ponte caiu entre gravar a intenção e confirmar. Não arrisca cobrar 2x.
    local detail = 'estado incerto após reinício; conciliar manualmente'
    local data = { [flag_of(kind)] = false, uncertain = true }
    self.store.set(key, { state = 'done', fp = fp, command_id = cmd.id, status = 'failed',
        detail = detail, data = data, at = self.now_iso() })
    self.log('error', ('idempotency_key %s ficou em estado incerto; requer conciliação manual'):format(p.idempotency_key))
    return 'failed', detail, data
end

---@param kind 'charge'|'pay'
---@param cmd table comando do contrato
---@return string status, string? detail, table? data
function MoneyService:execute(kind, cmd)
    local flag = flag_of(kind)
    local p, err = validate.money_payload(cmd.payload, self.max_cents)
    if not p then return 'rejected', err end

    local rs, rd, rdata = self:replay(kind, cmd)
    if rs then return rs, rd, rdata end

    local key = store_key(p.idempotency_key)
    local fp = fingerprint(kind, p)
    if self.store.get(key) then
        return 'rejected', 'idempotency_key já usada com outro payload'
    end

    local src = self.players.get_source(p.citizenid)
    if not src then return 'rejected', 'jogador offline' end

    if kind == 'charge' then
        local balance = self.players.get_balance(src, p.account)
        if type(balance) ~= 'number' then return 'failed', 'saldo indisponível', { [flag] = false } end
        if balance < p.units then return 'failed', 'saldo insuficiente', { [flag] = false } end
    end

    self.store.set(key, { state = 'applying', fp = fp, command_id = cmd.id, at = self.now_iso() })

    local op = (kind == 'charge') and self.players.remove or self.players.add
    local okcall, moved = pcall(op, src, p.account, p.units, p.reason)
    if not okcall then
        -- Erro lançado no meio da operação: não dá para saber se o saldo mudou. Mantém a chave
        -- consumida como incerta para nunca repetir.
        local data = { [flag] = false, uncertain = true }
        self.store.set(key, { state = 'done', fp = fp, command_id = cmd.id, status = 'failed',
            detail = 'erro no adaptador; estado incerto', data = data, at = self.now_iso() })
        self.log('error', ('erro ao movimentar dinheiro (%s): %s'):format(p.idempotency_key, tostring(moved)))
        return 'failed', 'erro no adaptador; estado incerto', data
    end
    if not moved then
        -- qbx_core recusou (hook, tipo de conta): nada mudou, a chave fica livre.
        self.store.delete(key)
        return 'failed', 'operação recusada pelo qbx_core', { [flag] = false }
    end

    -- AddMoney/RemoveMoney só mudam PlayerData em memória; o qbx_core grava no banco a cada
    -- updateInterval. Salvamos agora para encurtar a janela em que o KVP diz 'done' mas o banco não.
    if self.players.persist then
        local okp, perr = pcall(self.players.persist, src)
        if not okp then
            self.log('warn', ('Save do jogador após %s falhou: %s'):format(p.idempotency_key, tostring(perr)))
        end
    end

    local data = { [flag] = true }
    self.store.set(key, { state = 'done', fp = fp, command_id = cmd.id, status = 'ok', detail = nil,
        data = data, at = self.now_iso() })

    if self.players.statement then
        -- Extrato no banco é cosmético: falha aqui não desfaz nem repete a operação.
        pcall(self.players.statement, kind, src, p.citizenid, p.units, p.reason)
    end
    return 'ok', nil, data
end

---Registro pode ser apagado na limpeza periódica do KVP?
---Só registros 'done' mais antigos que ttl_s. 'applying' nunca (exige conciliação manual).
---@param rec any
---@param now_epoch number
---@param ttl_s number
---@return boolean
function MoneyService.should_purge(rec, now_epoch, ttl_s)
    if type(rec) ~= 'table' or rec.state ~= 'done' then return false end
    local at = time.parse_iso8601(rec.at)
    if not at then return false end
    return now_epoch - at > ttl_s
end

return MoneyService
