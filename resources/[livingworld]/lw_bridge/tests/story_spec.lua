-- Cenas da história (capacidade story; prólogo "A Posse"): validação do story.scene, preparo para o
-- cliente (falas em legenda, roupa em componentes), convar de pular, prompts e o evento story.signal.
local Scene = require 'modules.story.scene'
local Actors = require 'modules.story.actors'
local Speech = require 'modules.talk.speech'
local validate = require 'modules.validate'

local RUN = '0b6f1f3e-6c2e-4b8a-9d55-3f2a1c7e9b10'

local function scene(ops, extra)
    local p = { to_citizenid = 'QBX123', story = 'prologo', run_id = RUN, step = 'p1_estacionamento', ops = ops }
    for k, v in pairs(extra or {}) do p[k] = v end
    return p
end

local P1 = {
    { op = 'fade', dir = 'out', ms = 800 },
    { op = 'clear', mode = 'now' },
    { op = 'teleport', coords = { x = -520.3, y = -262.1, z = 35.4 }, heading = 205 },
    { op = 'outfit', preset = 'governor_suit' },
    { op = 'actors', actors = {
        { id = 'roberto', model = 's_m_m_highsec_02', coords = { x = -519.6, y = -263.6, z = 35.4 }, heading = 25, name = 'Roberto', anim = 'talk' },
        { id = 'seg_1', model = 's_m_m_highsec_01', coords = { x = -514.2, y = -270.0, z = 35.4 }, heading = 25, name = 'Segurança', anim = 'guard' },
    } },
    { op = 'wait', ms = 600 },
    { op = 'fade', dir = 'in', ms = 3000 },
    { op = 'line', actor = 'roberto', name = 'Roberto', text = 'Bom dia, senhor. A posse é às dez. O trânsito lá embaixo já travou.', tone = 'saudacao' },
    { op = 'objective', text = 'Acompanhe o Roberto até o carro', coords = { x = -516.1, y = -271.2, z = 35.4 }, radius_m = 6 },
}

describe('story.scene: validação', function()
    it('é um tipo do contrato (sempre com handler)', function()
        assert.is_true(validate.COMMAND_TYPES['story.scene'])
    end)

    it('aceita a cena do estacionamento e normaliza o run_id', function()
        local s = assert(Scene.parse(scene(P1, { run_id = RUN:upper() })))
        assert.are.equal(RUN, s.run_id)
        assert.are.equal(#P1, #s.ops)
        assert.are.equal('when_hidden', Scene.parse(scene({ { op = 'clear' } })).ops[1].mode)
    end)

    it('recusa envelope e operações fora do contrato', function()
        assert.is_nil(Scene.parse(nil))
        assert.is_nil(Scene.parse(scene(P1, { to_citizenid = 'QBX-1' })))
        assert.is_nil(Scene.parse(scene(P1, { run_id = 'x' })))
        assert.is_nil(Scene.parse(scene(P1, { step = 'P1' })))
        assert.is_nil(Scene.parse(scene({})))
        local bad = {
            { op = 'explode' },
            { op = 'fade', dir = 'up', ms = 100 },
            { op = 'fade', dir = 'in', ms = 20000 },
            { op = 'teleport', coords = { x = 0, y = 20000, z = 0 }, heading = 0 },
            { op = 'teleport', coords = { x = 0 / 0, y = 0, z = 0 }, heading = 0 },
            { op = 'outfit', preset = 'Terno' },
            { op = 'actors', actors = {} },
            { op = 'actors', actors = { { id = 'a', model = 'x y', coords = { x = 0, y = 0, z = 0 }, heading = 0 } } },
            { op = 'actors', actors = { { id = 'a', model = 'm', coords = { x = 0, y = 0, z = 0 }, heading = 0, anim = 'dance' } } },
            { op = 'line', name = 'Roberto', text = 'oi', tone = 'gritar' },
            { op = 'line', name = 'Roberto\nX', text = 'oi', tone = 'neutro' },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = {} },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = { { id = 'a', label = '1' }, { id = 'b', label = '2' }, { id = 'c', label = '3' }, { id = 'd', label = '4' } } },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = { { id = 'a', label = '1' }, { id = 'a', label = '2' } } },
            { op = 'wait', ms = 60000 },
            { op = 'clear', mode = 'later' },
        }
        for i, o in ipairs(bad) do
            local s, why = Scene.parse(scene({ o }))
            assert.is_nil(s, 'op ' .. i)
            assert.are.equal('op_1', why)
        end
    end)

    it('atores com id repetido e cena grande demais são recusados', function()
        local a = { id = 'a', model = 'm', coords = { x = 0, y = 0, z = 0 }, heading = 0 }
        assert.is_nil(Scene.parse(scene({ { op = 'actors', actors = { a, a } } })))
        local many = {}
        for i = 1, Scene.MAX_OPS + 1 do many[i] = { op = 'wait', ms = 1 } end
        assert.is_nil(Scene.parse(scene(many)))
    end)
end)

describe('story.scene: preparo para o cliente', function()
    local function plan_line(text, tone, name) return Speech.plan({ text = text, tone = tone }, name) end

    it('fala vira partes de legenda com o nome e a fala ambiente do tom; roupa vira componentes', function()
        local s = Scene.prepare(assert(Scene.parse(scene(P1))), plan_line, function(p) return Scene.outfit(p) end)
        local line, outfit
        for _, o in ipairs(s.ops) do
            if o.op == 'line' then line = o elseif o.op == 'outfit' then outfit = o end
        end
        assert.are.equal('roberto', line.actor)
        assert.is_true(#line.parts >= 1)
        assert.truthy(line.parts[1].text:find('^Roberto: Bom dia'))
        assert.are.equal('GENERIC_HI', line.speech[1])
        assert.is_nil(line.text)
        assert.are.same(Scene.OUTFITS.governor_suit.m, outfit.components.m)
        assert.are.same(Scene.OUTFITS.governor_suit.f, outfit.components.f)
        -- o envelope do cliente não leva o citizenid (o cliente já é o destinatário)
        assert.is_nil(s.to_citizenid)
        assert.are.equal(RUN, s.run_id)
    end)

    it('preset desconhecido sai da cena sem derrubar o resto', function()
        local s = Scene.prepare(assert(Scene.parse(scene({ { op = 'outfit', preset = 'farda' }, { op = 'wait', ms = 1 } }))), plan_line,
            function(p) return Scene.outfit(p) end)
        assert.are.equal(1, #s.ops)
        assert.are.equal('wait', s.ops[1].op)
    end)

    it('a convar troca a roupa por sexo; JSON fora do formato mantém o padrão', function()
        local o = Scene.outfit('governor_suit', { m = { { 11, 20, 1 }, { 4, 24 } }, f = { { 99, 1, 0 } } })
        assert.are.same({ { 11, 20, 1 }, { 4, 24, 0 } }, o.m)
        assert.are.same(Scene.OUTFITS.governor_suit.f, o.f)
        assert.is_nil(Scene.outfit('farda'))
    end)
end)

describe('pular o prólogo (convar) e sinais', function()
    it('lw_story_skip_prologue só vale para o prólogo', function()
        local s = assert(Scene.parse(scene(P1)))
        assert.is_true(Scene.skipped_by_convar(s, true))
        assert.is_false(Scene.skipped_by_convar(s, false))
        assert.is_false(Scene.skipped_by_convar(assert(Scene.parse(scene(P1, { story = 'capitulo1' }))), true))
    end)

    it('story.signal: tipos do contrato; choice exige run_id, prompt e opção', function()
        assert.are.same({ citizenid = 'QBX1', story = 'prologo', kind = 'skip_all', run_id = RUN },
            Scene.signal('QBX1', 'prologo', 'skip_all', { run_id = RUN:upper() }))
        assert.are.same({ citizenid = 'QBX1', story = 'prologo', kind = 'restart' }, Scene.signal('QBX1', 'prologo', 'restart'))
        assert.is_nil(Scene.signal('QBX1', 'prologo', 'pular'))
        assert.is_nil(Scene.signal('QBX1', 'prologo', 'choice', { run_id = RUN, prompt_id = 'p_b' }))
        assert.is_nil(Scene.signal('QBX 1', 'prologo', 'skip'))
        assert.are.equal('p_b', Scene.signal('QBX1', 'prologo', 'choice', { run_id = RUN, prompt_id = 'p_b', option = 'sim' }).prompt_id)
    end)

    it('comando do admin: pular, encerrar e reiniciar', function()
        assert.are.same({ pular = 'skip', encerrar = 'skip_all', reiniciar = 'restart' }, Scene.ADMIN)
    end)
end)

describe('prompts da cena', function()
    local prompt = { op = 'prompt', prompt_id = 'p_b', title = 'Porto Livre', options = {
        { id = 'sim', label = 'Sim.' }, { id = 'duvida', label = 'Vamos ver.' }, { id = 'silencio', label = '(Silêncio)' },
    } }

    it('só uma opção oferecida, para o mesmo jogador, uma vez', function()
        local s = Scene.prepare(assert(Scene.parse(scene({ prompt }))), function() return { parts = {}, speech = {} } end, function() return nil end)
        local p = Scene.Prompts.new()
        p:offer(7, s)
        assert.is_nil(p:take(8, RUN, 'p_b', 'sim'))
        assert.is_nil(p:take(7, RUN, 'p_b', 'talvez'))
        assert.is_nil(p:take(7, RUN, 'p_c', 'sim'))
        assert.are.equal('prologo', p:take(7, RUN:upper(), 'p_b', 'duvida'))
        assert.is_nil(p:take(7, RUN, 'p_b', 'sim'))
        p:offer(7, s)
        p:forget(7)
        assert.is_nil(p:take(7, RUN, 'p_b', 'sim'))
    end)
end)

describe('peds de cena', function()
    it('nascem só com a tela escura ou fora da vista, e nunca em cima do jogador', function()
        assert.is_true(Actors.may_spawn(true, true, 1.0))
        assert.is_false(Actors.may_spawn(false, true, 30.0))
        assert.is_true(Actors.may_spawn(false, false, 30.0))
        assert.is_false(Actors.may_spawn(false, false, 1.0))
    end)

    it('somem fora da tela ou longe', function()
        assert.is_true(Actors.may_despawn(false, 10.0))
        assert.is_false(Actors.may_despawn(true, 10.0))
        assert.is_true(Actors.may_despawn(true, 150.0))
    end)

    it('toda animação aceita tem cenário (ou fica parado)', function()
        for name, scenario in pairs(Actors.ANIMS) do
            assert.is_true(scenario == false or scenario:match('^WORLD_HUMAN_[A-Z_]+$') ~= nil, name)
        end
        assert.are.equal(Actors.ANIMS, Scene.ANIMS)
    end)
end)
