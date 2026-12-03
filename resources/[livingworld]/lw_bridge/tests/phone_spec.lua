local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'
local Directory = require 'modules.phone.directory'
local Registry = require 'modules.phone.registry'
local Inbound = require 'modules.phone.inbound'
local Acks = require 'modules.phone.acks'
local PhoneConfig = require 'modules.phone.config'
local PhoneService = require 'modules.phone.service'
local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'

local CARLOS = { number = '5550100001', citizen_id = '0b7a1c52-4a43-4a3f-9d0e-1f2a3b4c5d6e', display_name = 'Carlos' }
local ZE = { number = '5550100002', citizen_id = '1b7a1c52-4a43-4a3f-9d0e-1f2a3b4c5d6e', display_name = 'Zé' }
local CMD_ID = '22222222-2222-4222-8222-222222222222'

local function dir_with(...)
    local d = Directory.new()
    d:replace({ ... })
    return d
end

local function new_store()
    local data = {}
    return {
        data = data,
        get = function(k) return data[k] end,
        set = function(k, v) data[k] = v end,
        delete = function(k) data[k] = nil end,
    }
end

describe('phone: normalização de número', function()
    it('mantém a forma canônica (só dígitos)', function()
        assert.are.equal('5550100001', Number.normalize('5550100001'))
    end)
    it('remove hífens, espaços, pontos e parênteses', function()
        assert.are.equal('5550100001', Number.normalize('555-010-0001'))
        assert.are.equal('5550100001', Number.normalize('(555) 010 0001'))
        assert.are.equal('5550100001', Number.normalize('555.010.0001'))
    end)
    it('aceita número inteiro ou float inteiro vindo do JSON', function()
        assert.are.equal('5550100001', Number.normalize(5550100001))
        assert.are.equal('5550100001', Number.normalize(5550100001.0))
    end)
    it('recusa lixo', function()
        for _, v in ipairs({ nil, '', 'abc', '555-01a-0001', '+5550100001', 12.5, -1, {}, true, '12',
            string.rep('1', 16), string.rep('1', 40) }) do
            assert.is_nil(Number.normalize(v), tostring(v))
        end
    end)
    it('reconhece a faixa de NPC ^5550\\d{6}$', function()
        assert.is_true((Number.is_npc('5550100001')))
        assert.is_true((Number.is_npc('555-010-0001')))
        assert.is_false((Number.is_npc('5551100001')))  -- 4º dígito != 0 (faixa do qbx_core)
        assert.is_false((Number.is_npc('555010000')))   -- 9 dígitos
        assert.is_false((Number.is_npc('55501000011'))) -- 11 dígitos
        assert.is_false((Number.is_npc('1234567890')))
    end)
    it('o gerador do qbx_core nunca cai na faixa de NPC', function()
        for _ = 1, 2000 do
            local n = tostring(math.random(100, 999)) .. tostring(math.random(1000000, 9999999))
            assert.is_false((Number.is_npc(n)), n)
        end
    end)
end)

describe('phone: texto', function()
    it('conta caracteres UTF-8, não bytes', function()
        assert.are.equal('ã', Text.check('ã', 1))
        assert.are.same({ nil, 'text_too_long' }, { Text.check('ãã', 1) })
    end)
    it('recusa vazio, só espaços, não-string, UTF-8 inválido e controle', function()
        assert.are.same({ nil, 'text_empty' }, { Text.check('   ', 10) })
        assert.are.same({ nil, 'text_invalid' }, { Text.check(42, 10) })
        assert.are.same({ nil, 'text_invalid' }, { Text.check('\255\254', 10) })
        assert.are.same({ nil, 'text_invalid' }, { Text.check('a\0b', 10) })
        assert.are.same({ nil, 'text_invalid' }, { Text.check('a\nb', 10, { single_line = true }) })
    end)
    it('aceita quebra de linha em mensagem', function()
        assert.are.equal('oi\ntudo bem?', Text.check('oi\ntudo bem?', 500))
    end)
end)

describe('phone: diretório npc-numbers', function()
    it('aceita entradas válidas e normaliza', function()
        local entries, problems = Directory.parse({ numbers = {
            { number = '555-010-0001', citizen_id = CARLOS.citizen_id:upper(), display_name = '  Carlos ' },
        } })
        assert.are.same({}, problems)
        assert.are.same({ { number = '5550100001', citizen_id = CARLOS.citizen_id, display_name = 'Carlos' } }, entries)
    end)
    it('ignora (com motivo) número fora do padrão, citizen_id inválido, nome inválido e repetidos', function()
        local entries, problems = Directory.parse({ numbers = {
            CARLOS,
            { number = '5551234567', citizen_id = CARLOS.citizen_id, display_name = 'X' },
            { number = '5550100003', citizen_id = 'nao-uuid', display_name = 'X' },
            { number = '5550100004', citizen_id = CARLOS.citizen_id, display_name = '' },
            { number = '5550100001', citizen_id = ZE.citizen_id, display_name = 'Dup' },
            'lixo',
        } })
        assert.are.equal(1, #entries)
        assert.are.equal('Carlos', entries[1].display_name)
        assert.are.equal(5, #problems)
    end)
    it('corpo inválido devolve nil (mantém a lista anterior)', function()
        assert.is_nil((Directory.parse(nil)))
        assert.is_nil((Directory.parse({ numbers = 'x' })))
    end)
    it('replace devolve adicionados e removidos; lookup normaliza', function()
        local d = Directory.new()
        local added, removed = d:replace({ CARLOS, ZE })
        assert.are.same({ '5550100001', '5550100002' }, added)
        assert.are.same({}, removed)
        added, removed = d:replace({ ZE })
        assert.are.same({}, added)
        assert.are.same({ '5550100001' }, removed)
        assert.is_nil(d:lookup('5550100001'))
        assert.are.equal('Zé', d:lookup('555-010-0002').display_name)
        assert.are.same({ '5550100002' }, d:numbers())
    end)
    it('filter separa números já usados por jogador', function()
        local kept, taken = Directory.filter({ CARLOS, ZE }, function(n) return n == ZE.number end)
        assert.are.equal(1, #kept)
        assert.are.same({ ZE.number }, taken)
    end)
end)

describe('phone: registro no npwd', function()
    it('registra cada número uma única vez (onCall acumula handlers)', function()
        local r = Registry.new()
        local plan = r:plan({ '5550100001', '5550100002' })
        assert.are.equal(2, #plan)
        r:mark('message', '5550100001')
        r:mark('call', '5550100001')
        plan = r:plan({ '5550100001', '5550100002' })
        assert.are.same({ { number = '5550100002', message = true, call = true } }, plan)
    end)
    it('reset (npwd reiniciou) obriga a registrar tudo de novo', function()
        local r = Registry.new()
        r:mark('message', '5550100001'); r:mark('call', '5550100001')
        assert.are.equal(0, #r:plan({ '5550100001' }))
        r:reset()
        assert.are.equal(1, #r:plan({ '5550100001' }))
    end)
    it('falha parcial: só o que faltou volta no plano', function()
        local r = Registry.new()
        r:mark('message', '5550100001')
        assert.are.same({ { number = '5550100001', message = false, call = true } }, r:plan({ '5550100001' }))
    end)
end)

describe('phone: roteamento de entrada (onMessage)', function()
    local d = dir_with(CARLOS)
    local player = { citizenid = 'ABC12345', phone_number = 3105551234 }
    local function ctx(over)
        local data = { tgtPhoneNumber = '5550100001', message = 'me busca', conversationId = 17,
            sourcePhoneNumber = '9999999999' }
        for k, v in pairs(over or {}) do data[k] = v end
        return { data = data, source = 3 }
    end

    it('monta phone.message.inbound com número de origem do Qbox (não do cliente)', function()
        local p = Inbound.message_event(ctx(), player, d)
        assert.are.same({
            from_citizenid = 'ABC12345', from_number = '3105551234', to_number = '5550100001',
            text = 'me busca', npwd_conversation_id = '17', has_embed = false,
        }, p)
    end)
    it('destino fora do diretório (ou removido) é descartado', function()
        local p, why = Inbound.message_event(ctx({ tgtPhoneNumber = '5550199999' }), player, d)
        assert.is_nil(p)
        assert.are.equal('not_npc_number', why)
    end)
    it('destino com hífen cai no mesmo NPC (normalizado)', function()
        assert.are.equal('5550100001', Inbound.message_event(ctx({ tgtPhoneNumber = '555-010-0001' }), player, d).to_number)
    end)
    it('embed: has_embed=true e texto vazio permitido', function()
        local p = Inbound.message_event(ctx({ message = '', is_embed = true, embed = '{"type":"location"}' }), player, d)
        assert.is_true(p.has_embed)
        assert.are.equal('', p.text)
    end)
    it('texto vazio sem embed, acima de 512 ou inválido é descartado', function()
        assert.is_nil((Inbound.message_event(ctx({ message = '' }), player, d)))
        assert.is_nil((Inbound.message_event(ctx({ message = string.rep('a', 513) }), player, d)))
        assert.is_nil((Inbound.message_event(ctx({ message = { 'x' } }), player, d)))
    end)
    it('jogador sem número ou contexto quebrado é descartado', function()
        assert.is_nil((Inbound.message_event(ctx(), { citizenid = 'ABC12345' }, d)))
        assert.is_nil((Inbound.message_event({}, player, d)))
        assert.is_nil((Inbound.message_event(ctx(), nil, d)))
    end)
    it('conversationId estranho vira nil', function()
        assert.is_nil(Inbound.message_event(ctx({ conversationId = 'a b;drop' }), player, d).npwd_conversation_id)
    end)
end)

describe('phone: ligação (onCall)', function()
    it('evento auto_declined', function()
        local p = Inbound.call_event({ citizenid = 'ABC12345', phone_number = '3105551234' },
            { source = 3, number = '3105551234' }, '5550100001')
        assert.are.same({ from_citizenid = 'ABC12345', from_number = '3105551234', to_number = '5550100001',
            outcome = 'auto_declined' }, p)
    end)
    it('usa o número do npwd se o Qbox não tiver', function()
        local p = Inbound.call_event({ citizenid = 'ABC12345' }, { number = '310-555-1234' }, '5550100001')
        assert.are.equal('3105551234', p.from_number)
    end)
    it('sem jogador: sem evento', function()
        assert.is_nil((Inbound.call_event(nil, { number = '3105551234' }, '5550100001')))
    end)
end)

describe('phone: confirmações do cliente', function()
    local n = 0
    local function gen() n = n + 1; return 'tok' .. n end
    it('só o mesmo source confirma, uma única vez', function()
        local a = Acks.new(gen)
        local got = {}
        local t = a:open(7, function(v) got[#got + 1] = v end)
        assert.is_false(a:resolve(t, 8, true))
        assert.is_false(a:resolve(42, 7, true))
        assert.is_true(a:resolve(t, '7', true))
        assert.is_false(a:resolve(t, 7, false))
        assert.are.same({ true }, got)
        assert.are.equal(0, a:count())
    end)
    it('cancel (timeout) impede resposta tardia', function()
        local a = Acks.new(gen)
        local called = false
        local t = a:open(7, function() called = true end)
        assert.is_true(a:cancel(t))
        assert.is_false(a:cancel(t))
        assert.is_false(a:resolve(t, 7, true))
        assert.is_false(called)
    end)
end)

describe('phone: config', function()
    it('usa padrões e limita valores', function()
        local c = PhoneConfig.load(function(_, d) return d end, function(_, d) return d end)
        assert.are.equal(60, c.refresh_s)
        assert.are.equal(7 * 86400, c.dedupe_ttl_s)
        c = PhoneConfig.load(function() return 'a\nb' end, function() return 1 end)
        assert.are.equal(10, c.refresh_s)
        assert.are.equal(PhoneConfig.DEFAULTS.lw_phone_call_reply, c.call_reply)
        assert.are.equal(1000, c.contact_timeout_ms)
        c = PhoneConfig.load(function(_, d) return d end, function(_, d) return d end)
        assert.are.equal(10000, c.contact_timeout_ms) -- ADR: 10 s
    end)
end)

describe('phone.send_message', function()
    local function setup(opts)
        opts = opts or {}
        local store = opts.store or new_store()
        local sent = {}
        local svc = PhoneService.new({
            store = store,
            directory = dir_with(CARLOS),
            npwd = {
                available = function() return opts.npwd_down ~= true end,
                emit_message = function(s, t, m)
                    if opts.npwd_error then error('boom') end
                    sent[#sent + 1] = { s, t, m }
                end,
            },
            players = {
                get_source = function(cid) return (opts.online ~= false and cid == 'ABC12345') and 3 or nil end,
                get_phone = function() return opts.phone or '3105551234' end,
            },
            now = function() return 1000 end,
        })
        return svc, store, sent
    end
    local function cmd(over, id)
        local p = { from_number = '5550100001', to_citizenid = 'ABC12345', to_number = '3105551234', text = 'Tô chegando.' }
        for k, v in pairs(over or {}) do p[k] = v end
        return { id = id or CMD_ID, type = 'phone.send_message', payload = p }
    end

    it('entrega via emitMessage e informa online', function()
        local svc, _, sent = setup()
        local st, det, data = svc:send_message(cmd())
        assert.are.equal('ok', st)
        assert.is_nil(det)
        assert.are.same({ delivered = true, online = true }, data)
        assert.are.same({ { '5550100001', '3105551234', 'Tô chegando.' } }, sent)
    end)
    it('jogador offline NÃO é recusa (fica gravada no npwd)', function()
        local svc, _, sent = setup({ online = false })
        local st, _, data = svc:send_message(cmd())
        assert.are.equal('ok', st)
        assert.are.same({ delivered = true, online = false }, data)
        assert.are.equal(1, #sent)
    end)
    it('normaliza números do payload', function()
        local svc, _, sent = setup()
        assert.are.equal('ok', (svc:send_message(cmd({ from_number = '555-010-0001', to_number = '310-555-1234' }))))
        assert.are.same({ '5550100001', '3105551234', 'Tô chegando.' }, sent[1])
    end)
    it('recusa origem que não é NPC da lista', function()
        local svc, store, sent = setup()
        assert.are.same({ 'rejected', 'unknown_from_number' }, { svc:send_message(cmd({ from_number = '5550199999' })) })
        assert.are.same({ 'rejected', 'unknown_from_number' }, { svc:send_message(cmd({ from_number = '3105550000' }, '33333333-3333-4333-8333-333333333333')) })
        assert.are.equal(0, #sent)
        assert.is_nil(next(store.data)) -- recusa não consome o id
    end)
    it('recusa destino inválido ou de NPC', function()
        local svc = setup()
        assert.are.same({ 'rejected', 'invalid_to_number' }, { svc:send_message(cmd({ to_number = 'abc' })) })
        assert.are.same({ 'rejected', 'invalid_to_number' }, { svc:send_message(cmd({ to_number = '5550100001' })) })
        assert.are.same({ 'rejected', 'invalid_to_number' }, { svc:send_message(cmd({ to_number = false })) })
    end)
    it('recusa to_number que não é o do jogador online', function()
        local svc = setup({ phone = '3109999999' })
        assert.are.same({ 'rejected', 'to_number_mismatch' }, { svc:send_message(cmd()) })
    end)
    it('texto: 1 a 500 caracteres', function()
        local svc, _, sent = setup()
        assert.are.same({ 'rejected', 'text_empty' }, { svc:send_message(cmd({ text = '' })) })
        assert.are.same({ 'rejected', 'text_empty' }, { svc:send_message(cmd({ text = '  ' })) })
        assert.are.same({ 'rejected', 'text_too_long' }, { svc:send_message(cmd({ text = string.rep('a', 501) })) })
        assert.are.same({ 'rejected', 'text_invalid' }, { svc:send_message(cmd({ text = 7 })) })
        assert.are.same({ 'rejected', 'invalid_citizenid' }, { svc:send_message(cmd({ to_citizenid = 'a b' })) })
        assert.are.equal(0, #sent)
        assert.are.equal('ok', (svc:send_message(cmd({ text = string.rep('ã', 500) }))))
    end)
    it('npwd parado: failed sem consumir o id (pode tentar de novo)', function()
        local store = new_store()
        local svc = setup({ store = store, npwd_down = true })
        assert.are.same({ 'failed', 'npwd_unavailable', { delivered = false } }, { svc:send_message(cmd()) })
        assert.is_nil(next(store.data))
    end)
    it('dedupe persistente: mesmo id após "reinício" devolve o resultado gravado sem reenviar', function()
        local store = new_store()
        local svc1, _, sent1 = setup({ store = store })
        local r1 = { svc1:send_message(cmd()) }
        local svc2, _, sent2 = setup({ store = store }) -- ponte reiniciada, mesmo KVP
        local r2 = { svc2:send_message(cmd()) }
        assert.are.same(r1, r2)
        assert.are.equal(1, #sent1)
        assert.are.equal(0, #sent2)
        assert.are.equal('ok', select(1, svc2:recorded(cmd())))
    end)
    it('queda entre gravar e confirmar: failed unknown_after_restart, sem reenviar', function()
        local store = new_store()
        store.set(PhoneService.key(CMD_ID), { state = 'sending', at = 900 })
        local svc, _, sent = setup({ store = store })
        local st, det, data = svc:send_message(cmd())
        assert.are.equal('failed', st)
        assert.are.equal('unknown_after_restart', det)
        assert.is_false(data.delivered)
        assert.are.equal(0, #sent)
        assert.are.equal('done', store.get(PhoneService.key(CMD_ID)).state)
    end)
    it('erro no emitMessage: failed incerto e o id fica consumido', function()
        local store = new_store()
        local svc = setup({ store = store, npwd_error = true })
        local st, det, data = svc:send_message(cmd())
        assert.are.equal('failed', st)
        assert.are.equal('npwd_error', det)
        assert.is_true(data.uncertain)
        local svc2, _, sent = setup({ store = store })
        assert.are.equal('failed', (svc2:send_message(cmd())))
        assert.are.equal(0, #sent)
    end)
    it('recorded: nada gravado -> nil; sending -> unknown_after_restart', function()
        local store = new_store()
        local svc = setup({ store = store })
        assert.is_nil(svc:recorded(cmd()))
        store.set(PhoneService.key(CMD_ID), { state = 'sending', at = 1 })
        local st, det = svc:recorded(cmd())
        assert.are.same({ 'failed', 'unknown_after_restart' }, { st, det })
    end)
    it('limpeza do dedupe: expirado, mantido e malformado (este não é apagado)', function()
        assert.are.equal('expired', PhoneService.classify({ state = 'done', at = 0 }, 100, 50))
        assert.are.equal('keep', PhoneService.classify({ state = 'done', at = 80 }, 100, 50))
        assert.are.equal('expired', PhoneService.classify({ state = 'sending', at = 0 }, 100, 50))
        assert.are.equal('malformed', PhoneService.classify('x', 100, 50))
        assert.are.equal('malformed', PhoneService.classify(nil, 100, 50))
        assert.are.equal('malformed', PhoneService.classify({ state = 'done' }, 100, 50))
        assert.are.equal('malformed', PhoneService.classify({ state = '?', at = 0 }, 100, 50))
    end)
    it('pelo dispatcher: reentrega do mesmo id não reexecuta', function()
        local svc, _, sent = setup()
        local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return 0 end })
        d:register('phone.send_message', function(c) return svc:send_message(c) end)
        local c = cmd(); c.seq = 1
        assert.are.equal('report', (d:process(c)))
        assert.are.equal('resend', (d:process(c)))
        assert.are.equal(1, #sent)
    end)
end)

describe('phone.suggest_contact', function()
    local function setup(opts)
        opts = opts or {}
        local asked = {}
        local svc = PhoneService.new({
            store = new_store(),
            directory = dir_with(CARLOS),
            npwd = { available = function() return true end, emit_message = function() end },
            players = {
                get_source = function(cid) return (opts.online ~= false and cid == 'ABC12345') and 3 or nil end,
                get_phone = function() return '3105551234' end,
            },
            contacts = {
                suggest = function(src, contact)
                    asked[#asked + 1] = { src, contact }
                    if opts.timeout then return nil, 'client_timeout' end
                    return opts.has_phone ~= false
                end,
            },
        })
        return svc, asked
    end
    local function cmd(over)
        local p = { to_citizenid = 'ABC12345', number = '5550100001', display_name = 'Carlos' }
        for k, v in pairs(over or {}) do p[k] = v end
        return { id = CMD_ID, type = 'phone.suggest_contact', payload = p }
    end

    it('pede ao cliente e devolve shown=true', function()
        local svc, asked = setup()
        assert.are.same({ 'ok', nil, { shown = true } }, { svc:suggest_contact(cmd()) })
        assert.are.same({ 3, { name = 'Carlos', number = '5550100001', avatar = '' } }, asked[1])
    end)
    it('sem celular: shown=false', function()
        local svc = setup({ has_phone = false })
        assert.are.same({ 'ok', nil, { shown = false } }, { svc:suggest_contact(cmd()) })
    end)
    it('timeout do cliente: failed client_timeout', function()
        local svc = setup({ timeout = true })
        assert.are.same({ 'failed', 'client_timeout', { shown = false } }, { svc:suggest_contact(cmd()) })
    end)
    it('jogador offline: rejected player_offline', function()
        local svc, asked = setup({ online = false })
        assert.are.same({ 'rejected', 'player_offline' }, { svc:suggest_contact(cmd()) })
        assert.are.equal(0, #asked)
    end)
    it('valida número (só NPC da lista), nome e avatar https', function()
        local svc, asked = setup()
        assert.are.same({ 'rejected', 'unknown_number' }, { svc:suggest_contact(cmd({ number = '3105551234' })) })
        assert.are.equal('rejected', (svc:suggest_contact(cmd({ display_name = string.rep('a', 65) }))))
        assert.are.same({ 'rejected', 'invalid_display_name' }, { svc:suggest_contact(cmd({ display_name = 'a\nb' })) })
        assert.are.same({ 'rejected', 'invalid_avatar_url' }, { svc:suggest_contact(cmd({ avatar_url = 'http://x.com/a.png' })) })
        assert.are.equal('rejected', (svc:suggest_contact(cmd({ avatar_url = 'javascript:alert(1)' }))))
        assert.are.equal(0, #asked)
        assert.are.equal('ok', (svc:suggest_contact(cmd({ avatar_url = 'https://cdn.exemplo.com/carlos.png' }))))
        assert.are.equal('https://cdn.exemplo.com/carlos.png', asked[1][2].avatar)
    end)
end)

describe('phone.send_message: reinício + deadline (dispatcher com replay)', function()
    local function svc_with(store, sent)
        return PhoneService.new({
            store = store,
            directory = dir_with(CARLOS),
            npwd = { available = function() return true end, emit_message = function(...) sent[#sent + 1] = { ... } end },
            players = { get_source = function() return nil end, get_phone = function() return nil end },
            now = function() return 1000 end,
        })
    end
    local function dispatcher_for(svc, now)
        local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return now end })
        d:register('phone.send_message', function(c) return svc:send_message(c) end,
            { replay = function(c) return svc:recorded(c) end })
        return d
    end
    local function cmd()
        return { id = CMD_ID, seq = 1, type = 'phone.send_message', deadline = '2026-12-03T04:00:00Z',
            payload = { from_number = '5550100001', to_citizenid = 'ABC12345', to_number = '3105551234', text = 'oi' } }
    end
    local BEFORE, AFTER = 1796270000, 1796272000 -- antes / depois de 2026-12-03T04:00:00Z

    it('resultado gravado vence o deadline após reinício e não reenvia', function()
        local store, sent = new_store(), {}
        local _, r1 = dispatcher_for(svc_with(store, sent), BEFORE):process(cmd())
        assert.are.equal('ok', r1.status)
        -- ponte reinicia (ledger em memória zerado), comando reentregue depois do deadline
        local _, r2 = dispatcher_for(svc_with(store, sent), AFTER):process(cmd())
        assert.are.same(r1, r2)
        assert.are.equal(1, #sent)
    end)
    it('registro sending após reinício: unknown_after_restart (não deadline) e não reenvia', function()
        local store, sent = new_store(), {}
        store.set(PhoneService.key(CMD_ID), { state = 'sending', at = 900 })
        local _, r = dispatcher_for(svc_with(store, sent), AFTER):process(cmd())
        assert.are.equal('failed', r.status)
        assert.are.equal('unknown_after_restart', r.detail)
        assert.are.equal(0, #sent)
        assert.are.equal('done', store.get(PhoneService.key(CMD_ID)).state)
    end)
    it('sem registro e vencido: failed deadline sem enviar', function()
        local store, sent = new_store(), {}
        local _, r = dispatcher_for(svc_with(store, sent), AFTER):process(cmd())
        assert.are.same({ 'failed', 'deadline' }, { r.status, r.detail })
        assert.are.equal(0, #sent)
    end)
end)
