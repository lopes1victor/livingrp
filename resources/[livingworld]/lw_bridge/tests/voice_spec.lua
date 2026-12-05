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
        assert.are.equal('female_not_pregen', why(200, { audio = nil, reason = 'female_not_pregen' }))
        assert.are.equal('no_audio', why(200, {}))
        assert.are.equal('ms_invalid', why(200, { id = 'a', ms = 10, audio_b64 = B64 }))
        assert.are.equal('ms_invalid', why(200, { id = 'a', ms = Voice.MAX_AUDIO_MS + 1, audio_b64 = B64 }))
        assert.are.equal('id_invalid', why(200, { id = 'a b', ms = 1000, audio_b64 = B64 }))
        assert.are.equal('audio_invalid', why(200, { id = 'a', ms = 1000, audio_b64 = 'não é base64!' }))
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
        local four = Voice.clean_prompt({ prompt_id = 'p_b', options = { { id = 'a', label = '1' }, { id = 'b', label = '2' }, { id = 'c', label = '3' }, { id = 'd', label = '4' } } })
        assert.are.equal(3, #four.options)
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
