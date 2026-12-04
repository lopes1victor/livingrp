-- Conversa presencial (capacidade talk): npc.say (tom -> fala, quebra da legenda) e o evento de entrada.
local Speech = require 'modules.talk.speech'
local Talk = require 'modules.talk.service'
local Directory = require 'modules.phone.directory'
local Dispatcher = require 'modules.dispatcher'
local validate = require 'modules.validate'

local NPC = '7f9281d9-7592-4eb6-b7d1-01cd9b44c139'

describe('tabela tom -> fala ambiente', function()
    it('cobre os sete tons do contrato, cada um com cadeia não vazia de falas em maiúsculas', function()
        for _, tone in ipairs({ 'saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro' }) do
            assert.is_true(Speech.is_tone(tone), tone)
            local chain = Speech.speech_chain(tone)
            assert.is_true(#chain >= 1, tone)
            for _, name in ipairs(chain) do assert.is_truthy(name:match('^[A-Z_]+$')) end
        end
    end)

    it('usa as falas pedidas na primeira posição', function()
        assert.are.equal('GENERIC_HI', Speech.speech_chain('saudacao')[1])
        assert.are.equal('GENERIC_YES', Speech.speech_chain('concordar')[1])
        assert.are.equal('GENERIC_NO', Speech.speech_chain('recusar')[1])
        assert.are.equal('GENERIC_THANKS', Speech.speech_chain('agradecer')[1])
        assert.are.equal('GENERIC_CURSE_MED', Speech.speech_chain('xingar')[1])
        assert.are.equal('CHAT_STATE', Speech.speech_chain('neutro')[1])
    end)

    it('tom desconhecido cai em neutro e a cópia não altera a tabela', function()
        assert.are.same({ 'CHAT_STATE' }, Speech.speech_chain('gritar'))
        local c = Speech.speech_chain('saudacao')
        c[1] = 'X'
        assert.are.equal('GENERIC_HI', Speech.SPEECH.saudacao[1])
    end)
end)

describe('quebra da legenda', function()
    it('texto curto fica numa parte só', function()
        assert.are.same({ 'Já tô indo, chefe.' }, Speech.split_caption('Já tô indo, chefe.'))
    end)

    it('texto longo quebra entre palavras e nenhuma parte passa do limite em bytes', function()
        local text = ('Cheguei perto do carro, segura Alt e escolhe a opção de entrar como passageiro que eu te levo. '):rep(4)
        local parts = Speech.split_caption(text)
        assert.is_true(#parts > 1)
        for _, p in ipairs(parts) do
            assert.is_true(#p <= Speech.CAPTION_MAX_BYTES, p)
            assert.is_nil(p:match('^%s'))
            assert.is_nil(p:match('%s$'))
        end
        -- Nada se perde: as partes juntas reconstroem o texto (espaços normalizados).
        assert.are.equal(text:gsub('%s+$', ''), table.concat(parts, ' '))
    end)

    it('palavra maior que o limite é cortada sem partir caractere UTF-8', function()
        local parts = Speech.split_caption(('ã'):rep(120), 90)
        assert.is_true(#parts >= 3)
        for _, p in ipairs(parts) do
            assert.is_true(#p <= 90)
            assert.is_truthy(utf8.len(p))
        end
        assert.are.equal(('ã'):rep(120), table.concat(parts))
    end)

    it('fecha a parte no fim de frase quando a linha já está meio cheia', function()
        local a = 'Beleza, chefe, já saí daqui agora mesmo e vou chegar rapidinho.'
        local parts = Speech.split_caption(a .. ' Segura aí.', 90)
        assert.are.same({ a, 'Segura aí.' }, parts)
    end)

    it('duração proporcional ao tamanho, com piso e teto', function()
        assert.are.equal(Speech.MIN_MS, Speech.duration_ms('oi'))
        assert.is_true(Speech.duration_ms(('a'):rep(40)) > Speech.duration_ms(('a'):rep(20)))
        assert.are.equal(Speech.MAX_MS, Speech.duration_ms(('a'):rep(500)))
    end)
end)

describe('parse_say e plano', function()
    local ok = { npc_citizen_id = NPC, to_citizenid = 'ABC123', text = 'Já tô indo, chefe.', tone = 'concordar' }

    it('aceita o payload do contrato e monta o plano', function()
        local say = assert(Speech.parse_say(ok))
        local plan = Speech.plan(say)
        assert.are.equal(1, #plan.parts)
        assert.are.equal('Já tô indo, chefe.', plan.parts[1].text)
        assert.are.equal('GENERIC_YES', plan.speech[1])
        assert.are.equal(plan.parts[1].ms, plan.total_ms)
    end)

    it('recusa tom, texto, citizenid e npc inválidos com códigos estáveis', function()
        local function bad(over)
            local p = {}
            for k, v in pairs(ok) do p[k] = v end
            for k, v in pairs(over) do p[k] = v end
            return select(2, Speech.parse_say(p))
        end
        assert.are.equal('tone_invalid', bad({ tone = 'gritar' }))
        assert.are.equal('text_empty', bad({ text = '   ' }))
        assert.are.equal('text_too_long', bad({ text = ('x'):rep(501) }))
        assert.are.equal('to_citizenid_invalid', bad({ to_citizenid = 'a b' }))
        assert.are.equal('npc_citizen_id_invalid', bad({ npc_citizen_id = 'nao-uuid' }))
        assert.are.equal('payload_invalid', select(2, Speech.parse_say(nil)))
    end)

    it('speaker_name (nome do NPC no motor) é opcional; inválido é descartado sem recusar a fala', function()
        local function with(name)
            local p = {}
            for k, v in pairs(ok) do p[k] = v end
            p.speaker_name = name
            return assert(Speech.parse_say(p))
        end
        assert.is_nil(assert(Speech.parse_say(ok)).speaker_name)
        assert.are.equal('Carlos', with('Carlos').speaker_name)
        assert.are.equal('Carlos', with('  Carlos ').speaker_name)
        assert.is_nil(with('Car' .. string.char(10) .. 'los').speaker_name)
        assert.is_nil(with(('x'):rep(65)).speaker_name)
        assert.is_nil(with(42).speaker_name)
        assert.is_nil(with('   ').speaker_name)
        -- códigos do GTA saem do nome, e ele entra na legenda como o do diretório
        local say = with('~r~Carlos~s~')
        assert.are.equal('Carlos', say.speaker_name)
        assert.are.equal('Carlos: Já tô indo, chefe.', Speech.plan(say, say.speaker_name).parts[1].text)
    end)
end)

describe('conversa presencial: jogador -> NPC', function()
    local entries = {
        { number = '5550000001', citizen_id = NPC, display_name = 'Carlos' },
    }
    local dir = Directory.new()
    dir:replace(entries)
    local entry_of = function(cid) return dir:by_citizen(cid) end
    local me = { x = 0.0, y = 0.0, z = 30.0 }

    it('escolhe o NPC materializado mais próximo dentro do alcance, com ou sem número', function()
        local other = '11111111-1111-4111-8111-111111111111'
        local t = Talk.pick_target(me, {
            { citizen_id = NPC, coords = { x = 3.0, y = 0.0, z = 30.0 } },
            { citizen_id = other, coords = { x = 4.0, y = 0.0, z = 30.0 } },
        }, entry_of, 5.0)
        assert.are.equal(NPC, t.citizen_id)
        assert.are.equal('Carlos', t.entry.display_name)
        -- fora do diretório, mais perto: é ele o alvo (sem nome nem número)
        local u = Talk.pick_target(me, {
            { citizen_id = other, coords = { x = 1.0, y = 0.0, z = 30.0 } },
            { citizen_id = NPC, coords = { x = 3.0, y = 0.0, z = 30.0 } },
        }, entry_of, 5.0)
        assert.are.equal(other, u.citizen_id)
        assert.is_nil(u.entry)
        -- id que não é UUID (não é NPC do motor) nunca é alvo
        assert.is_nil(Talk.pick_target(me, { { citizen_id = 'ped-ambiente', coords = { x = 1.0, y = 0.0, z = 30.0 } } }, entry_of, 5.0))
    end)

    it('prioridade: o NPC no mesmo carro do jogador, depois o que está na frente dele, e só então o mais perto', function()
        local guard = '33333333-3333-4333-8333-333333333333'
        local driver = '44444444-4444-4444-8444-444444444444'
        local npcs = {
            -- o segurança ao lado, colado no jogador
            { citizen_id = guard, coords = { x = 0.8, y = 0.0, z = 30.0 }, vehicle = 0 },
            -- o motorista no banco da frente do carro em que o jogador está (um pouco mais longe)
            { citizen_id = driver, coords = { x = 0.0, y = 1.5, z = 30.0 }, vehicle = 77 },
        }
        -- a pé, olhando para o leste: o segurança (na frente e mais perto)
        assert.are.equal(guard, Talk.pick_target(me, npcs, entry_of, 5.0, { vehicle = 0, facing = { x = 1, y = 0 } }).citizen_id)
        -- dentro do carro 77: o motorista, mesmo com o segurança mais perto e na frente da câmera
        assert.are.equal(driver, Talk.pick_target(me, npcs, entry_of, 5.0, { vehicle = 77, facing = { x = 1, y = 0 } }).citizen_id)
        -- a pé, olhando para o norte: o motorista (na frente), não o segurança ao lado
        assert.are.equal(driver, Talk.pick_target(me, npcs, entry_of, 5.0, { vehicle = 0, facing = { x = 0, y = 1 } }).citizen_id)
        -- olhando para o sul (ninguém na frente): o mais perto
        assert.are.equal(guard, Talk.pick_target(me, npcs, entry_of, 5.0, { vehicle = 0, facing = { x = 0, y = -1 } }).citizen_id)
        -- sem opções: o mais perto, como antes
        assert.are.equal(guard, Talk.pick_target(me, npcs, entry_of, 5.0).citizen_id)
        -- carro do jogador não vale fora do alcance
        local far = { { citizen_id = driver, coords = { x = 0.0, y = 9.0, z = 30.0 }, vehicle = 77 } }
        assert.is_nil(Talk.pick_target(me, far, entry_of, 5.0, { vehicle = 77 }))
        -- dois na frente: o mais perto deles
        local two = {
            { citizen_id = driver, coords = { x = 3.0, y = 0.2, z = 30.0 } },
            { citizen_id = guard, coords = { x = 2.0, y = -0.2, z = 30.0 } },
            { citizen_id = NPC, coords = { x = -1.0, y = 0.0, z = 30.0 } },
        }
        assert.are.equal(guard, Talk.pick_target(me, two, entry_of, 5.0, { facing = { x = 1, y = 0 } }).citizen_id)
    end)

    it('facing: só vetores numéricos e não nulos, normalizados (a câmera vem do cliente)', function()
        assert.are.same({ x = 1, y = 0 }, Talk.facing({ x = 5, y = 0 }))
        local f = Talk.facing({ x = 3, y = 4 })
        assert.are.near(0.6, f.x, 1e-9)
        assert.are.near(0.8, f.y, 1e-9)
        assert.is_nil(Talk.facing(nil))
        assert.is_nil(Talk.facing('norte'))
        assert.is_nil(Talk.facing({ x = 0, y = 0 }))
        assert.is_nil(Talk.facing({ x = 0 / 0, y = 1 }))
        assert.is_nil(Talk.facing({ x = math.huge, y = 1 }))
        assert.is_nil(Talk.facing({ x = 'a', y = 1 }))
    end)

    it('NPC fora do alcance não é alvo', function()
        assert.is_nil(Talk.pick_target(me, { { citizen_id = NPC, coords = { x = 9.0, y = 0.0, z = 30.0 } } }, entry_of, 5.0))
        assert.is_nil(Talk.pick_target(me, {}, entry_of))
    end)

    local carlos = { citizen_id = NPC, entry = entries[1] }

    it('monta phone.message.inbound com channel presencial, o NPC por to_citizen_id e os números que existem', function()
        local p = assert(Talk.message_event({ citizenid = 'ABC123', phone_number = '555-1234' }, carlos, '  oi Carlos  '))
        assert.are.same({
            from_citizenid = 'ABC123', from_number = '5551234', to_citizen_id = NPC, to_number = '5550000001',
            text = 'oi Carlos', has_embed = false, channel = 'presencial',
        }, p)
    end)

    it('sem número: NPC fora do diretório e jogador sem celular conversam (só os ids)', function()
        local p = assert(Talk.message_event({ citizenid = 'ABC123' }, { citizen_id = NPC }, 'oi'))
        assert.are.same({ from_citizenid = 'ABC123', to_citizen_id = NPC, text = 'oi', has_embed = false, channel = 'presencial' }, p)
        assert.is_nil(p.from_number)
        assert.is_nil(p.to_number)
    end)

    it('recusa NPC sem UUID, texto vazio e texto longo', function()
        assert.are.equal('npc_unresolved', select(2, Talk.message_event({ citizenid = 'ABC123' }, { citizen_id = 'x' }, 'oi')))
        assert.are.equal('npc_unresolved', select(2, Talk.message_event({ citizenid = 'ABC123' }, nil, 'oi')))
        assert.are.equal('player_unresolved', select(2, Talk.message_event(nil, carlos, 'oi')))
        assert.are.equal('invalid_text:text_empty', select(2, Talk.message_event({ citizenid = 'ABC123', phone_number = '5551234' }, carlos, '  ')))
        assert.are.equal('invalid_text:text_too_long',
            select(2, Talk.message_event({ citizenid = 'ABC123', phone_number = '5551234' }, carlos, ('x'):rep(301))))
    end)

    it('sessão: token vale uma vez, só para o mesmo source e dentro do prazo', function()
        local n = 0
        local s = Talk.Sessions.new({ gen_token = function() n = n + 1; return 't' .. n end, ttl_ms = 1000 })
        local t = s:open(7, NPC, 0)
        assert.are.equal(NPC, s:take(t, 7, 500))
        assert.are.equal('token_unknown', select(2, s:take(t, 7, 600)))
        local t2 = s:open(7, NPC, 0)
        assert.are.equal('token_other_source', select(2, s:take(t2, 8, 100)))
        local t3 = s:open(7, NPC, 0)
        assert.are.equal('token_expired', select(2, s:take(t3, 7, 2000)))
        -- Uma caixa por jogador: abrir de novo invalida a anterior.
        local a = s:open(9, NPC, 0)
        local b = s:open(9, NPC, 0)
        assert.are.equal('token_unknown', select(2, s:take(a, 9, 1)))
        assert.are.equal(NPC, s:take(b, 9, 1))
    end)
end)

describe('npc.say no despachante', function()
    it('é tipo do contrato (sem handler daria rejected not_implemented, com handler executa)', function()
        assert.is_true(validate.COMMAND_TYPES['npc.say'])
    end)

    it('handler registrado responde ok com data.shown', function()
        local ledger = require('modules.command_ledger').new({ rand = function(_, b) return b end })
        local d = Dispatcher.new({ ledger = ledger, now = function() return 1796271600 end })
        d:register('npc.say', function(cmd)
            local say, err = Speech.parse_say(cmd.payload)
            if not say then return 'rejected', 'invalid_payload:' .. err end
            return 'ok', nil, { shown = true, spoke = false }
        end)
        local action, r = d:process({
            id = '22222222-2222-4222-8222-222222222222', seq = 1, type = 'npc.say',
            issued_at = '2026-12-03T04:19:00Z', deadline = '2026-12-03T04:25:00Z',
            payload = { npc_citizen_id = NPC, to_citizenid = 'ABC123', text = 'Oi!', tone = 'saudacao' },
        })
        assert.are.equal('report', action)
        assert.are.equal('ok', r.status)
        assert.is_true(r.data.shown)
    end)
end)

describe('legenda segura (I1)', function()
    local ok = { npc_citizen_id = NPC, to_citizenid = 'ABC123', tone = 'neutro' }
    local function plan_of(text, name)
        local p = {}
        for k, v in pairs(ok) do p[k] = v end
        p.text = text
        return Speech.plan(assert(Speech.parse_say(p)), name)
    end

    it('remove ~r~, ~n~, ~INPUT_PICKUP~ e as tags <font>/<C> antes de quebrar', function()
        assert.are.equal('VOCÊ FOI BANIDO', Speech.sanitize('~r~~h~VOCÊ FOI BANIDO~n~~n~~n~'))
        assert.are.equal('aperta agora', Speech.sanitize('aperta ~INPUT_PICKUP~ agora'))
        assert.is_nil(Speech.sanitize("<font size='99'>oi<C>"):find('[<>~]'))
        assert.are.equal('...', Speech.sanitize('~r~ ~ <>'))
        -- ~ solto de texto legítimo não apaga o que está entre os dois (B-1)
        assert.are.equal('chego em 5 min, no máximo 10', Speech.sanitize('chego em ~5 min, no máximo ~10'))
        assert.are.equal(Speech.sanitize(Speech.sanitize('a ~r~ b')), Speech.sanitize('a ~r~ b'))
    end)

    it('nenhuma parte da legenda tem ~ ou <>, mesmo com código colado em texto longo', function()
        local text = ('palavra ~r~'):rep(40) .. "~INPUT_PICKUP~ <font size='99'>fim~n~"
        for _, part in ipairs(plan_of(text).parts) do
            assert.is_nil(part.text:find('[~<>]'), part.text)
            assert.is_true(#part.text <= Speech.CAPTION_MAX_BYTES)
        end
    end)

    it('o corte de 90 bytes não parte caractere UTF-8', function()
        for _, part in ipairs(plan_of(('ç'):rep(200)).parts) do
            assert.is_truthy(utf8.len(part.text), part.text)
            assert.is_true(#part.text <= Speech.CAPTION_MAX_BYTES)
        end
    end)

    it('parse_say já entrega o texto sanitizado', function()
        local say = assert(Speech.parse_say({ npc_citizen_id = NPC, to_citizenid = 'ABC123', tone = 'neutro', text = 'oi ~r~chefe~s~' }))
        assert.are.equal('oi chefe', say.text)
    end)
end)

describe('nome de quem fala na legenda (B3)', function()
    local say = { npc_citizen_id = NPC, to_citizenid = 'ABC123', tone = 'neutro' }
    it('prefixa cada parte com "Nome: " e respeita os 90 bytes', function()
        say.text = ('frase longa de teste. '):rep(12)
        local plan = Speech.plan(say, 'Carlos')
        assert.is_true(#plan.parts > 1)
        for _, p in ipairs(plan.parts) do
            assert.are.equal('Carlos: ', p.text:sub(1, 8))
            assert.is_true(#p.text <= Speech.CAPTION_MAX_BYTES)
        end
    end)
    it('nome com código de formatação, vazio ou enorme não quebra nada', function()
        say.text = 'oi'
        assert.are.equal('Carlos: oi', Speech.plan(say, '~r~Carlos').parts[1].text)
        assert.are.equal('oi', Speech.plan(say, '~~').parts[1].text)
        local long = Speech.plan(say, ('é'):rep(60)).parts[1].text
        assert.is_truthy(utf8.len(long))
        assert.is_true(#long <= Speech.CAPTION_MAX_BYTES)
    end)
end)

describe('alvo da conversa: sessão e NPC sem número (M1, M2)', function()
    local dir = Directory.new()
    local other = '11111111-1111-4111-8111-111111111111'
    dir:replace({
        { number = '5550000001', citizen_id = NPC, display_name = 'Carlos' },
        { number = '5550000002', citizen_id = other, display_name = 'Marta' },
    })
    local entry_of = function(cid) return dir:by_citizen(cid) end
    local me = { x = 0.0, y = 0.0, z = 30.0 }

    it('no envio vale o NPC da sessão, mesmo com outro NPC mais perto', function()
        local npcs = {
            { citizen_id = NPC, coords = { x = 4.0, y = 0.0, z = 30.0 } },
            { citizen_id = other, coords = { x = 1.5, y = 0.0, z = 30.0 } },
        }
        assert.are.equal(other, Talk.pick_target(me, npcs, entry_of, 5.0).citizen_id)
        local t = Talk.session_target(me, npcs, entry_of, NPC, 5.0 + Talk.SEND_SLACK_M)
        assert.are.equal(NPC, t.citizen_id)
    end)

    it('o NPC da sessão que saiu do alcance ou sumiu não é alvo', function()
        local far = { { citizen_id = NPC, coords = { x = 20.0, y = 0.0, z = 30.0 } } }
        assert.is_nil(Talk.session_target(me, far, entry_of, NPC, 8.0))
        assert.is_nil(Talk.session_target(me, {}, entry_of, NPC, 8.0))
    end)

    it('NPC materializado sem número no alcance também conversa (sessão e envio)', function()
        local ghost = '22222222-2222-4222-8222-222222222222'
        local npcs = { { citizen_id = ghost, coords = { x = 1.0, y = 0.0, z = 30.0 } } }
        local t = assert(Talk.pick_target(me, npcs, entry_of, 5.0))
        assert.are.equal(ghost, t.citizen_id)
        assert.is_nil(t.entry)
        local s = assert(Talk.session_target(me, npcs, entry_of, ghost, 5.0 + Talk.SEND_SLACK_M))
        assert.are.equal(ghost, s.citizen_id)
        assert.are.equal(ghost, Talk.message_event({ citizenid = 'ABC123' }, s, 'oi').to_citizen_id)
    end)
end)
