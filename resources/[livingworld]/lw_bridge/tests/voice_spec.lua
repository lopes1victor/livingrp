-- Voz no jogo (capacidade voice): a lógica pura da ponte (modules/voice/voice.lua e scene.lua).
local Voice = require 'modules.voice.voice'
local VoiceScene = require 'modules.voice.scene'

local B64 = 'UklGRiQAAABXQVZFZm10IBAAAAA='

describe('voz: pedido e resposta do áudio da fala', function()
    it('o pedido leva só o que serve de quem fala', function()
        assert.are.same({ speaker = { citizen_id = 'c1', name = 'Roberto', sex = 'm' }, text = 'Bom dia.' },
            Voice.render_request({ citizen_id = 'c1', name = 'Roberto', sex = 'm', ped = 12 }, 'Bom dia.'))
        assert.are.same({ speaker = {}, text = 'Oi.' }, Voice.render_request({ name = '', sex = 'x' }, 'Oi.'))
        assert.are.same({ speaker = {}, text = 'Oi.' }, Voice.render_request(nil, 'Oi.'))
    end)

    it('aceita o áudio válido e recusa o resto, com o motivo', function()
        local a = assert(Voice.parse_render(200, { id = 'abc123', ms = 1500, audio_b64 = B64 }))
        assert.are.same({ id = 'abc123', ms = 1500, b64 = B64 }, a)
        local function why(status, body) return select(2, Voice.parse_render(status, body)) end
        assert.are.equal('http_500', why(500, {}))
        assert.are.equal('body_invalid', why(200, 'x'))
        -- {audio: null, reason}: só legenda, com o motivo do motor
        assert.are.equal('kokoro_unavailable', why(200, { audio = nil, reason = 'kokoro_unavailable' }))
        assert.are.equal('no_audio', why(200, {}))
        assert.are.equal('ms_invalid', why(200, { id = 'a', ms = 10, audio_b64 = B64 }))
        assert.are.equal('ms_invalid', why(200, { id = 'a', ms = Voice.MAX_AUDIO_MS + 1, audio_b64 = B64 }))
        assert.are.equal('id_invalid', why(200, { id = 'a b', ms = 1000, audio_b64 = B64 }))
        assert.are.equal('audio_invalid', why(200, { id = 'a', ms = 1000, audio_b64 = 'não é base64!' }))
    end)

    it('voz do Kokoro em síntese (pending): o id e o intervalo para pedir de novo, dentro dos limites', function()
        local a, reason, pending = Voice.parse_render(200, { reason = 'pending', id = 'abc', retry_ms = 1000 })
        assert.is_nil(a)
        assert.are.equal('pending', reason)
        assert.are.same({ id = 'abc', retry_ms = 1000, wait_ms = Voice.PENDING_MAX_MS }, pending)
        assert.are.equal(Voice.PENDING_RETRY_MIN_MS, select(3, Voice.parse_render(200, { reason = 'pending', id = 'abc', retry_ms = 1 })).retry_ms)
        assert.are.equal(Voice.PENDING_RETRY_MAX_MS, select(3, Voice.parse_render(200, { reason = 'pending', id = 'abc', retry_ms = 999999 })).retry_ms)
        assert.are.equal(1000, select(3, Voice.parse_render(200, { reason = 'pending', id = 'abc' })).retry_ms)
        assert.are.equal('id_invalid', select(2, Voice.parse_render(200, { reason = 'pending', id = 'a b' })))
        -- outros motivos não trazem pendência
        assert.is_nil(select(3, Voice.parse_render(200, { reason = 'synth_failed', id = 'abc' })))
    end)

    it('o prazo da fala pendente vem do motor (wait_ms), dentro dos limites, e é revisto a cada resposta (B5)', function()
        local function wait(v) return select(3, Voice.parse_render(200, { reason = 'pending', id = 'abc', retry_ms = 1000, wait_ms = v })).wait_ms end
        assert.are.equal(8000, wait(8000))
        assert.are.equal(Voice.PENDING_WAIT_MIN_MS, wait(10))
        assert.are.equal(Voice.PENDING_WAIT_MAX_MS, wait(10 ^ 7))
        assert.are.equal(Voice.PENDING_MAX_MS, wait('x'))
        -- o prazo anda com a estimativa nova, nunca além do teto desde o primeiro pedido
        assert.are.equal(1000 + 8000, Voice.late_deadline(1000, 1000, 8000))
        assert.are.equal(5000 + 4000, Voice.late_deadline(1000, 5000, 4000))
        assert.are.equal(1000 + Voice.PENDING_WAIT_MAX_MS, Voice.late_deadline(1000, 40000, 45000))
        assert.are.equal(1000 + Voice.PENDING_MAX_MS, Voice.late_deadline(1000, 1000, nil))
    end)
end)

describe('voz: fila do áudio atrasado no cliente (nota 1 da revisão do PR 118)', function()
    it('toca depois da fala que está tocando, nunca por cima', function()
        local p = Voice.Playback.new()
        p:said(1, 0, nil) -- fala 1 sem áudio (Kokoro pendente)
        p:said(nil, 100, 3000) -- outra voz qualquer tocando até 3100 (sem número: voz desligada não muda a ordem)
        assert.are.equal(2100, p:late(1, 1000, 2000)) -- espera a outra acabar
        assert.is_nil(p:late(1, 1000 + Voice.LATE_AUDIO_MAX_MS * 2, 500))
    end)

    it('áudio de uma fala velha é descartado; o de uma fala que ainda não saiu fica guardado', function()
        local p = Voice.Playback.new()
        p:said(1, 0, nil)
        p:said(2, 500, 1500) -- a fala 2 já saiu, com áudio
        assert.is_nil(p:late(1, 900, 2000)) -- a 1 tocaria depois da 2: fora de ordem
        assert.are.equal('stash', p:late(3, 900, 2000)) -- a 3 ainda está na fila da legenda
        assert.is_nil(p:late(nil, 900, 2000))
    end)

    it('áudio que chegaria muito depois da legenda não toca (a cena já seguiu)', function()
        local p = Voice.Playback.new()
        p:said(4, 0, nil)
        assert.are.equal(0, p:late(4, Voice.LATE_AUDIO_MAX_MS, 1000))
        local q = Voice.Playback.new()
        q:said(4, 0, nil)
        assert.is_nil(q:late(4, Voice.LATE_AUDIO_MAX_MS + 1, 1000))
    end)

    it('a ponte numera as falas e manda o número com o áudio atrasado', function()
        local src = io.open('server/voice.lua'):read('a')
        assert.truthy(src:find('data.seq = seqs[src]', 1, true))
        assert.truthy(src:find('seq = job.data.seq', 1, true))
        local cli = io.open('client/talk.lua'):read('a')
        assert.truthy(cli:find('playback:late(', 1, true))
        assert.truthy(cli:find('playback:said(', 1, true))
    end)
end)

describe('voz: a legenda dura o áudio', function()
    it('estica as partes na proporção e a última fecha a conta, com o rabo do áudio', function()
        local parts, total = Voice.scale_parts({ { text = 'a', ms = 1000 }, { text = 'b', ms = 3000 } }, 6000)
        assert.are.equal(6000 + Voice.AUDIO_TAIL_MS, total)
        assert.are.equal(math.floor((6000 + Voice.AUDIO_TAIL_MS) * 0.25 + 0.5), parts[1].ms)
        assert.are.equal('b', parts[2].text)
    end)

    it('nenhuma parte fica menos que o mínimo; sem áudio, as partes vêm como estavam', function()
        local parts = Voice.scale_parts({ { text = 'a', ms = 100 }, { text = 'b', ms = 9900 } }, 1000)
        assert.are.equal(Voice.MIN_PART_MS, parts[1].ms)
        local same, total = Voice.scale_parts({ { text = 'a', ms = 1200 } }, nil)
        assert.are.same({ { text = 'a', ms = 1200 } }, same)
        assert.are.equal(1200, total)
        assert.are.same({}, (Voice.scale_parts(nil, 1000)))
    end)
end)

describe('voz: áudio posicional', function()
    local here, north = { x = 0, y = 0, z = 0 }, { x = 0, y = 1 }

    it('volume cheio perto, mudo longe, queda suave no meio', function()
        assert.are.equal(1.0, (Voice.spatial(here, north, { x = 0, y = 1.5, z = 0 })))
        assert.are.equal(0.0, (Voice.spatial(here, north, { x = 0, y = 40, z = 0 })))
        local mid = Voice.spatial(here, north, { x = 0, y = 16, z = 0 })
        assert.is_true(mid > 0 and mid < 1)
    end)

    it('lado pelo ângulo da câmera, nunca 100% num ouvido; sem ped, centro e um pouco mais baixo', function()
        local _, right = Voice.spatial(here, north, { x = 5, y = 0, z = 0 })
        local _, left = Voice.spatial(here, north, { x = -5, y = 0, z = 0 })
        local _, ahead = Voice.spatial(here, north, { x = 0, y = 5, z = 0 })
        assert.are.equal(Voice.MAX_PAN, right)
        assert.are.equal(-Voice.MAX_PAN, left)
        assert.is_true(math.abs(ahead) < 1e-9)
        local v, pan = Voice.spatial(here, north, nil)
        assert.are.equal(Voice.UNPLACED_VOLUME, v)
        assert.are.equal(0.0, pan)
    end)
end)

describe('voz: microfone e escolha da história', function()
    local prompt = {
        prompt_id = 'p_b',
        title = 'Porto Livre',
        run_id = 'run-1',
        options = { { id = 'sim', label = 'Sim.' }, { id = 'duvida', label = 'Vamos ver.' }, { id = 'silencio', label = 'Silêncio.' } },
        confirm_by = { name = 'Roberto', ped_net_id = 77, ped = 5 },
    }

    it('limpa o contexto de escolha que o cliente manda (até 3 opções, ids válidos)', function()
        local p = assert(Voice.clean_prompt(prompt))
        assert.are.equal(3, #p.options)
        assert.are.same({ name = 'Roberto', ped_net_id = 77 }, p.confirm_by)
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p b', options = prompt.options }))
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = {} }))
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = { { id = 'a', label = '' } } }))
        local four = Voice.clean_prompt({ prompt_id = 'p_b', options = { { id = 'a', label = '1' }, { id = 'b', label = '2' }, { id = 'c', label = '3' }, { id = 'd', label = '4' } }, confirm_by = { name = 'Roberto' } })
        assert.are.equal(3, #four.options)
    end)

    it('sem quem confirma (confirm_by.name), a escolha não vale para a voz (B1)', function()
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = prompt.options }))
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = prompt.options, confirm_by = {} }))
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = prompt.options, confirm_by = { name = '', ped_net_id = 3 } }))
        assert.is_nil(Voice.clean_prompt({ prompt_id = 'p_b', options = prompt.options, confirm_by = 'Roberto' }))
        assert.are.same({ name = 'Roberto' }, Voice.clean_prompt({ prompt_id = 'p_b', options = prompt.options, confirm_by = { name = 'Roberto' } }).confirm_by)
    end)

    it('quem fala a confirmação: o NPC da cena, senão o mais perto, senão uma legenda com nome (B1)', function()
        assert.are.same({ name = 'Roberto', ped_net_id = 77 }, Voice.confirm_speaker({ name = 'Roberto', ped_net_id = 77 }, { name = 'Carlos', ped_net_id = 5 }))
        assert.are.same({ name = 'Carlos', ped_net_id = 5 }, Voice.confirm_speaker(nil, { name = 'Carlos', ped_net_id = 5 }))
        assert.are.same({ name = 'Carlos' }, Voice.confirm_speaker({ name = '' }, { name = 'Carlos' }))
        assert.are.same({ name = Voice.FALLBACK_SPEAKER }, Voice.confirm_speaker(nil, nil))
        assert.are.same({ name = Voice.FALLBACK_SPEAKER }, Voice.confirm_speaker('x', { ped_net_id = 3 }))
    end)

    it('a confirmação nunca vira pop-up: server/voice.lua não usa lib.notify (B1)', function()
        local fh = assert(io.open('server/voice.lua', 'r'))
        local src = fh:read('a')
        fh:close()
        assert.is_nil(src:find('lib.notify', 1, true))
        assert.is_not_nil(src:find('Voice.confirm_speaker', 1, true))
    end)

    it('uma fala gravada por jogador de cada vez', function()
        local b = Voice.Busy.new()
        assert.is_true(b:take(1))
        assert.is_false(b:take(1))
        assert.is_true(b:take(2))
        b:release(1)
        assert.is_true(b:take(1))
    end)

    it('o pedido da fala gravada leva a escolha e a confirmação só do mesmo prompt', function()
        local p = Voice.clean_prompt(prompt)
        local body = Voice.utterance_request('ABC123', B64, p, { prompt_id = 'p_b', option = 'sim' })
        assert.are.equal('p_b', body.prompt.prompt_id)
        assert.are.same({ prompt_id = 'p_b', option = 'sim' }, body.confirming)
        assert.is_nil(Voice.utterance_request('ABC123', B64, p, { prompt_id = 'p_c', option = 'x' }).confirming)
        assert.is_nil(Voice.utterance_request('ABC123', B64, nil).prompt)
        assert.is_true(Voice.valid_utterance_audio(B64))
        assert.is_false(Voice.valid_utterance_audio(('A'):rep(Voice.MAX_UTTERANCE_B64 + 1)))
    end)

    it('resposta da fala gravada: tipos conhecidos e campos de cada um', function()
        assert.are.same({ kind = 'say', text = 'oi' }, Voice.parse_utterance(200, { kind = 'say', text = 'oi' }))
        assert.are.same({ kind = 'choice', prompt_id = 'p_b', option = 'sim', text = 'sim' },
            Voice.parse_utterance(200, { kind = 'choice', prompt_id = 'p_b', option = 'sim', text = 'sim' }))
        assert.are.same({ kind = 'unclear', line = 'O senhor quer dizer: Sim?' }, Voice.parse_utterance(200, { kind = 'unclear', line = 'O senhor quer dizer: Sim?' }))
        local function why(body) return select(2, Voice.parse_utterance(200, body)) end
        assert.are.equal('body_invalid', why({ kind = 'cantar' }))
        assert.are.equal('text_missing', why({ kind = 'say' }))
        assert.are.equal('option_invalid', why({ kind = 'confirm', prompt_id = 'p_b' }))
        assert.are.equal('prompt_invalid', why({ kind = 'cancel' }))
        assert.are.equal('http_503', select(2, Voice.parse_utterance(503, {})))
    end)

    it('a pendência "O senhor quer dizer?" vence e é do prompt certo', function()
        local p = Voice.Pending.new(1000)
        p:set(1, 'p_b', 'sim', 0)
        assert.are.same({ prompt_id = 'p_b', option = 'sim' }, p:get(1, 'p_b', 500))
        assert.is_nil(p:get(1, 'p_c', 600))
        p:set(1, 'p_b', 'sim', 0)
        assert.is_nil(p:get(1, 'p_b', 1001))
        p:set(2, 'p_b', 'duvida', 0)
        p:clear(2)
        assert.is_nil(p:get(2, nil, 1))
    end)

    it('fila por jogador: em ordem, cheia recusa, vazia para', function()
        local s = Voice.Serial.new(2)
        assert.are.same({ true, true }, { s:push(1, 'a') })
        assert.are.same({ false, true }, { s:push(1, 'b') })
        assert.are.same({ false, false }, { s:push(1, 'c') })
        assert.are.equal('a', s:next(1))
        assert.are.equal('b', s:next(1))
        assert.is_nil(s:next(1))
        assert.are.same({ true, true }, { s:push(1, 'e') })
        s:forget(1)
        assert.are.same({ true, true }, { s:push(1, 'f') })
    end)
end)

describe('voz: a escolha aberta na cena', function()
    after_each(function() VoiceScene.close() end)

    it('abre, troca e fecha só a mesma; o ped local não vai ao servidor', function()
        assert.is_false(VoiceScene.open({}))
        -- sem quem confirma por nome, não abre para a voz (B1)
        assert.is_false(VoiceScene.open({ prompt_id = 'p_b', options = {} }))
        assert.is_false(VoiceScene.open({ prompt_id = 'p_b', options = {}, confirm_by = { ped = 9 } }))
        assert.is_nil(VoiceScene.current)
        assert.is_true(VoiceScene.open({ prompt_id = 'p_b', title = 'Porto', options = {}, run_id = 'r', confirm_by = { name = 'Roberto', ped = 9, ped_net_id = 4 } }))
        assert.are.equal(9, VoiceScene.ped_for('Roberto'))
        assert.is_nil(VoiceScene.ped_for('Helena'))
        assert.are.same({ prompt_id = 'p_b', title = 'Porto', options = {}, run_id = 'r', confirm_by = { name = 'Roberto', ped_net_id = 4 } }, VoiceScene.wire())
        VoiceScene.close('p_c')
        assert.is_not_nil(VoiceScene.current)
        VoiceScene.close('p_b')
        assert.is_nil(VoiceScene.wire())
    end)
end)

describe('voz: fala de espera que esconde a latência da IA (VOZ-02)', function()
    local Speech = require 'modules.talk.speech'
    local Expression = require 'modules.talk.expression'
    local UUID = '7d1e9a4c-2b8f-4e0d-8a5c-7b9e1f4a6c8d'
    local function say_payload(extra)
        local p = { npc_citizen_id = UUID, to_citizenid = 'ABC1', text = 'Hum, deixa eu ver...', tone = 'neutro' }
        for k, v in pairs(extra or {}) do p[k] = v end
        return p
    end
    local AUDIO = { id = 'a1', ms = 3000, b64 = B64 }

    it('o npc.say leva a marca filler só com o true literal', function()
        assert.is_true(assert(Speech.parse_say(say_payload({ filler = true }))).filler)
        assert.is_nil(assert(Speech.parse_say(say_payload())).filler)
        assert.is_nil(assert(Speech.parse_say(say_payload({ filler = false }))).filler)
        assert.is_nil(assert(Speech.parse_say(say_payload({ filler = 'true' }))).filler)
        assert.is_nil(assert(Speech.parse_say(say_payload({ filler = 1 }))).filler)
    end)

    it('o áudio da fala de espera é pedido com prazo curto; o das outras falas, com o prazo de sempre', function()
        assert.are.equal(Voice.FILLER_RENDER_TIMEOUT_MS, Voice.render_timeout({ filler = true }))
        assert.are.equal(Voice.RENDER_TIMEOUT_MS, Voice.render_timeout({}))
        assert.is_true(Voice.FILLER_RENDER_TIMEOUT_MS < Voice.RENDER_TIMEOUT_MS)
    end)

    it('com a resposta da IA já na fila atrás, a fala de espera cai; a resposta nunca cai por isso', function()
        assert.is_true(Voice.filler_stale({ filler = true }, 1))
        assert.is_false(Voice.filler_stale({ filler = true }, 0))
        assert.is_false(Voice.filler_stale({}, 3))
        assert.is_false(Voice.filler_stale({ filler = true }, nil))
    end)

    it('sem áudio a fala de espera cai (nunca só legenda); a fala normal segue sem áudio', function()
        assert.is_true(Voice.filler_without_audio({ filler = true }, nil))
        assert.is_false(Voice.filler_without_audio({ filler = true }, AUDIO))
        assert.is_false(Voice.filler_without_audio({}, nil))
    end)

    it('process_job: com áudio pronto a fala de espera sai com ele', function()
        local timeout
        local act = Voice.process_job({ filler = true, data = { name = 'Carlos' } }, 0, function(t) timeout = t; return AUDIO end)
        assert.is_true(act.say)
        assert.are.equal(AUDIO, act.data.audio)
        assert.is_nil(act.late)
        assert.are.equal(Voice.FILLER_RENDER_TIMEOUT_MS, timeout)
    end)

    it('process_job: sem áudio, Kokoro em síntese ou erro do pedido, a fala de espera some sem esperar o áudio atrasado', function()
        local none = Voice.process_job({ filler = true, data = {} }, 0, function() return nil, 'no_audio' end)
        assert.same({ say = false, why = 'no_audio' }, none)
        local pending = Voice.process_job({ filler = true, data = {} }, 0, function() return nil, { id = 'k', retry_ms = 500, wait_ms = 8000 } end)
        assert.same({ say = false, why = 'no_audio' }, pending)
        local boom = Voice.process_job({ filler = true, data = {} }, 0, function() error('rede') end)
        assert.same({ say = false, why = 'no_audio' }, boom)
    end)

    it('process_job: com a resposta da IA já esperando atrás, nem pede o áudio', function()
        local called = false
        local act = Voice.process_job({ filler = true, data = {} }, 1, function() called = true; return AUDIO end)
        assert.same({ say = false, why = 'reply_waiting' }, act)
        assert.is_false(called)
    end)

    it('process_job: a fala normal não muda (legenda sem áudio, áudio do Kokoro atrasado, erro do pedido)', function()
        local timeout
        local plain = Voice.process_job({ data = { name = 'Carlos' } }, 5, function(t) timeout = t; return nil, 'synth_failed' end)
        assert.is_true(plain.say)
        assert.is_nil(plain.data.audio)
        assert.is_nil(plain.late)
        assert.are.equal(Voice.RENDER_TIMEOUT_MS, timeout)
        local pend = { id = 'k', retry_ms = 500, wait_ms = 8000 }
        local late = Voice.process_job({ data = {} }, 0, function() return nil, pend end)
        assert.is_true(late.say)
        assert.are.equal(pend, late.late)
        local boom = Voice.process_job({ data = {} }, 0, function() error('rede') end)
        assert.is_true(boom.say)
        assert.is_nil(boom.data.audio)
        assert.is_nil(boom.late)
    end)

    it('a fila por jogador mantém a ordem: a fala de espera sai antes da resposta, mesmo com a resposta pronta cedo', function()
        local serial = Voice.Serial.new(12)
        local out = {}
        local function step(key)
            local job = serial:next(key)
            if not job then return false end
            local act = Voice.process_job(job, serial:size(key), function() return job.audio end)
            if act.say then out[#out + 1] = job.data.name end
            return true
        end
        -- a fala de espera começa a ser processada (a fila estava parada); a resposta chega durante o pedido do áudio
        local start = serial:push(1, { data = { name = 'espera' }, filler = true, audio = AUDIO })
        assert.is_true(start)
        local job = serial:next(1)
        local act = Voice.process_job(job, serial:size(1), function() return AUDIO end)
        assert.is_true(act.say)
        out[#out + 1] = 'espera'
        local start2 = serial:push(1, { data = { name = 'resposta' }, audio = AUDIO })
        assert.is_false(start2) -- a fila está ocupada: a resposta espera a vez
        assert.is_true(step(1))
        assert.is_false(step(1))
        assert.same({ 'espera', 'resposta' }, out)
    end)

    it('resposta já na fila antes de a de espera ser processada: sai só a resposta, e a ordem das outras falas segue', function()
        local serial = Voice.Serial.new(12)
        local out = {}
        serial:push(1, { data = { name = 'espera' }, filler = true, audio = AUDIO })
        serial:push(1, { data = { name = 'resposta' }, audio = AUDIO })
        serial:push(1, { data = { name = 'outra' } })
        while true do
            local job = serial:next(1)
            if not job then break end
            local act = Voice.process_job(job, serial:size(1), function() return job.audio end)
            if act.say then out[#out + 1] = job.data.name end
        end
        assert.same({ 'resposta', 'outra' }, out)
        assert.are.equal(0, serial:size(1))
    end)

    it('fila de cada jogador é separada: a fala de espera de um não mexe na do outro', function()
        local serial = Voice.Serial.new(12)
        serial:push(1, { data = {}, filler = true })
        serial:push(2, { data = {} })
        serial:push(2, { data = {} })
        assert.are.equal(1, serial:size(1))
        assert.are.equal(2, serial:size(2))
    end)

    it('no cliente: a fala de espera não entra atrás de uma fala longa; a resposta entra sempre e espera o fim da de espera', function()
        local q = Expression.Lines.new(Expression.TALK_QUEUE_MAX, Expression.TALK_STALE_MS)
        assert.are.equal(0, q:wait_ms(0))
        -- a fala de espera de 3 s entra na fila livre (legenda esticada ao áudio, mais a pausa)
        local parts = Voice.scale_parts({ { text = 'Carlos: Hum, deixa eu ver...', ms = 1500 } }, AUDIO.ms)
        local filler = { filler = true, name = 'espera', parts = parts }
        assert.is_false(Voice.filler_too_late(filler, q:wait_ms(0)))
        assert.is_true(q:push(filler, 0, Expression.parts_ms(parts) + Expression.LINE_GAP_MS))
        -- a resposta da IA chega com a de espera ainda tocando: entra e começa depois dela (a fila é uma só)
        local reply = { name = 'resposta', parts = { { text = 'Carlos: Claro.', ms = 1500 } } }
        assert.is_false(Voice.filler_too_late(reply, q:wait_ms(1000)))
        assert.is_true(q:push(reply, 1000, 1950))
        assert.are.equal('espera', q:pop(1000).name)
        assert.are.equal('resposta', q:pop(1000).name)
        -- uma fala de espera nova, com a fila ocupada por muito tempo, é descartada
        local busy = Expression.Lines.new(Expression.TALK_QUEUE_MAX, Expression.TALK_STALE_MS)
        busy:push({ name = 'longa' }, 0, 9000)
        assert.is_true(Voice.filler_too_late({ filler = true }, busy:wait_ms(1000)))
        assert.is_false(Voice.filler_too_late({}, busy:wait_ms(1000)))
        assert.is_false(Voice.filler_too_late({ filler = true }, Voice.FILLER_MAX_WAIT_MS))
    end)

    it('o áudio da resposta nunca sobrepõe o da fala de espera (Kokoro atrasado espera o fim dela)', function()
        local p = Voice.Playback.new()
        -- fala de espera: legenda e áudio de 3 s começam em 0
        p:said(1, 0, 3000)
        -- a resposta (Kokoro pendente) sai na hora em que a legenda dela começa: depois da de espera e da pausa
        p:said(2, 3700, nil)
        -- o áudio dela chega em 3900: toca já (a de espera acabou em 3000)
        assert.are.equal(0, p:late(2, 3900, 2500))
        -- se chegasse com a de espera ainda tocando (legenda adiantada), esperaria o fim dela
        local q = Voice.Playback.new()
        q:said(1, 0, 3000)
        q:said(2, 500, nil)
        assert.are.equal(2500, q:late(2, 500, 2000))
    end)

    it('R1: a fala de espera respeita a voz da resposta anterior ainda tocando', function()
        local p = Voice.Playback.new()
        p:said(1, 0, 9000) -- resposta anterior com 9 s de voz
        assert.are.equal(8000, p:blocked_ms(1000))
        assert.is_true(Voice.filler_too_late({ filler = true }, p:blocked_ms(1000), p:late_expected(1000)))
        assert.are.equal(0, p:blocked_ms(9000))
        assert.is_false(Voice.filler_too_late({ filler = true }, p:blocked_ms(9500), p:late_expected(9500)))
    end)

    it('R1: com o áudio atrasado da resposta anterior por vir, a fala de espera cai; o áudio atrasado ainda toca', function()
        local p = Voice.Playback.new()
        p:said(1, 0, nil, true) -- resposta sem áudio ainda (Kokoro na hora)
        assert.is_true(p:late_expected(500))
        assert.is_true(Voice.filler_too_late({ filler = true }, 0, p:late_expected(500)))
        assert.is_false(Voice.filler_too_late({}, 0, p:late_expected(500))) -- só a fala de espera cai
        -- se a de espera tocasse mesmo assim, ela não avança o seq: o áudio da resposta 1 não vira "fora de ordem"
        p:said(2, 600, 2000, false, true)
        assert.are.equal(1, p.last_seq)
        local r = p:late(1, 700, 1500)
        assert.is_number(r)
        assert.is_false(p:late_expected(700))
        -- depois do prazo, o áudio que não veio deixa de bloquear
        local q = Voice.Playback.new()
        q:said(1, 0, nil, true)
        assert.is_false(q:late_expected(Voice.PENDING_WAIT_MAX_MS + 1))
    end)

    it('R1/R4: o servidor marca late_audio e registra o motivo do descarte; o cliente usa a voz anterior', function()
        local act = Voice.process_job({ data = { name = 'Carlos' } }, 0, function() return nil, { id = 'k', retry_ms = 500, wait_ms = 8000 } end)
        assert.is_true(act.say)
        assert.is_true(act.data.late_audio)
        local srv = io.open('server/voice.lua'):read('a')
        assert.truthy(srv:find('act.why', 1, true))
        local cli = io.open('client/talk.lua'):read('a')
        assert.truthy(cli:find('playback:blocked_ms(', 1, true))
        assert.truthy(cli:find('playback:late_expected(', 1, true))
    end)

    it('a ligação: o servidor repassa a marca, descarta sem voz e o cliente confere a fila', function()
        local talk = io.open('server/talk.lua'):read('a')
        assert.truthy(talk:find('say.filler', 1, true))
        assert.truthy(talk:find("'filler_no_voice'", 1, true))
        local srv = io.open('server/voice.lua'):read('a')
        assert.truthy(srv:find('Voice.process_job(', 1, true))
        assert.truthy(srv:find('data.filler = true', 1, true))
        local cli = io.open('client/talk.lua'):read('a')
        assert.truthy(cli:find('Voice.filler_too_late(', 1, true))
    end)
end)
