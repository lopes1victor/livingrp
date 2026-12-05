-- Cenas da história (capacidade story; prólogo "A Posse"): validação do story.scene, preparo para o
-- cliente (falas em legenda, roupa em componentes), convar de pular, prompts e o evento story.signal.
local Scene = require 'modules.story.scene'
local Actors = require 'modules.story.actors'
local Speech = require 'modules.talk.speech'
local validate = require 'modules.validate'

local RUN = '0b6f1f3e-6c2e-4b8a-9d55-3f2a1c7e9b10'

local function scene(ops, extra)
    local p = { to_citizenid = 'QBX123', story = 'prologo', run_id = RUN, step = 'p1_estacionamento', seq = 0, ops = ops }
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
    { op = 'wait_lines', max_ms = 45000 },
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
        assert.is_nil(Scene.parse(scene(P1, { seq = -1 })))
        assert.is_nil(Scene.parse(scene(P1, { seq = 1.5 })))
        assert.is_nil(Scene.parse(scene(P1, { seq = false })))
        assert.is_nil(Scene.parse(scene({})))
        local bad = {
            { op = 'explode' },
            { op = 'fade', dir = 'up', ms = 100 },
            { op = 'fade', dir = 'in', ms = 20000 },
            { op = 'teleport', coords = { x = 0, y = 20000, z = 0 }, heading = 0 },
            { op = 'teleport', coords = { x = 0 / 0, y = 0, z = 0 }, heading = 0 },
            { op = 'outfit', preset = 'Terno' },
            { op = 'outfit', preset = 'governor_suit', backup = 'sim' },
            { op = 'outfit', preset = 'governor_suit', persist = 1 },
            { op = 'actors', actors = {} },
            { op = 'actors', actors = { { id = 'a', model = 'x y', coords = { x = 0, y = 0, z = 0 }, heading = 0 } } },
            { op = 'actors', actors = { { id = 'a', model = 'm', coords = { x = 0, y = 0, z = 0 }, heading = 0, anim = 'dance' } } },
            { op = 'line', name = 'Roberto', text = 'oi', tone = 'gritar' },
            { op = 'line', name = 'Roberto\nX', text = 'oi', tone = 'neutro' },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = {} },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = { { id = 'a', label = '1' }, { id = 'b', label = '2' }, { id = 'c', label = '3' }, { id = 'd', label = '4' } } },
            { op = 'prompt', prompt_id = 'p_b', title = 'Porto', options = { { id = 'a', label = '1' }, { id = 'a', label = '2' } } },
            { op = 'wait', ms = 60000 },
            { op = 'wait_lines', max_ms = 60001 },
            { op = 'wait_lines' },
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

    it('seq e as marcas da roupa (backup, persist) chegam ao cliente', function()
        local s = Scene.prepare(assert(Scene.parse(scene({ { op = 'outfit', preset = 'governor_suit', backup = true, persist = true } }, { seq = 7 }))),
            plan_line, function(p) return Scene.outfit(p) end)
        assert.are.equal(7, s.seq)
        assert.is_true(s.ops[1].backup)
        assert.is_true(s.ops[1].persist)
        local only = Scene.prepare(assert(Scene.parse(scene({ { op = 'outfit', preset = 'governor_suit' } }))), plan_line,
            function(p) return Scene.outfit(p) end)
        assert.is_false(only.ops[1].backup)
        assert.is_false(only.ops[1].persist)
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
        -- longe demais (sem chão carregado) não nasce; longe o bastante, nascer na tela não se nota
        assert.is_false(Actors.may_spawn(false, false, Actors.SPAWN_NEAR_M + 1))
        assert.is_true(Actors.may_spawn(false, true, Actors.SPAWN_UNSEEN_M + 1))
    end)

    it('nascem no chão achado perto do ponto; sem chão (ou chão longe demais), 1 m abaixo do ponto', function()
        assert.are.equal(30.1, Actors.spawn_z(true, 30.1, 31.0))
        assert.are.equal(30.0, Actors.spawn_z(false, 0, 31.0))
        assert.are.equal(30.0, Actors.spawn_z(true, 80.0, 31.0))
    end)

    it('a vaia vaia: gesto ou placa, e grito; a placa varia por ped e é sempre a mesma para o mesmo id', function()
        assert.is_true(Actors.ANIMS.boo.jeer)
        assert.are.equal('table', type(Actors.ANIMS.boo))
        local seen = {}
        for i = 0, 10 do
            local a = Actors.anim_for('protest', 'crowd_boo_' .. i)
            assert.is_true(a.jeer)
            assert.truthy(a.prop.model:match('^prop_cs_protest_sign'))
            assert.are.equal(a, Actors.anim_for('protest', 'crowd_boo_' .. i))
            seen[a.prop.model] = true
        end
        local n = 0
        for _ in pairs(seen) do n = n + 1 end
        assert.is_true(n >= 2)
        -- comemorar não é vaiar
        assert.are.equal('WORLD_HUMAN_CHEERING', Actors.anim_for('sign', 'x'))
        assert.are.equal('WORLD_HUMAN_CHEERING', Actors.anim_for('clap', 'x'))
    end)

    it('somem fora da tela ou longe', function()
        assert.is_true(Actors.may_despawn(false, 10.0))
        assert.is_false(Actors.may_despawn(true, 10.0))
        assert.is_true(Actors.may_despawn(true, 150.0))
    end)

    it('a roupa da cena tira máscara, mochila, colete e decalques; chapéu é prop', function()
        local list = Actors.outfit_components({ { 11, 4, 0 }, { 4, 10, 0 }, { 9, 3, 1 } })
        local by = {}
        for _, c in ipairs(list) do by[c.component_id] = c end
        assert.are.same({ component_id = 11, drawable = 4, texture = 0 }, by[11])
        -- componente que a roupa define não é zerado
        assert.are.same({ component_id = 9, drawable = 3, texture = 1 }, by[9])
        for _, id in ipairs({ 1, 5, 10 }) do assert.are.same({ component_id = id, drawable = 0, texture = 0 }, by[id]) end
        assert.are.same({ 0 }, Actors.CLEAR_PROPS)
    end)

    it('já de terno (reiniciou o prólogo): não guarda o terno como roupa anterior', function()
        local suit = { { 11, 4, 0 }, { 4, 10, 0 } }
        local wearing = { { component_id = 4, drawable = 10, texture = 0 }, { component_id = 11, drawable = 4, texture = 0 }, { component_id = 6, drawable = 1, texture = 0 } }
        assert.is_true(Actors.wearing(wearing, suit))
        assert.is_false(Actors.wearing({ { component_id = 4, drawable = 10, texture = 0 }, { component_id = 11, drawable = 4, texture = 2 } }, suit))
        assert.is_false(Actors.wearing(nil, suit))
    end)

    it('toda animação aceita tem cenário, animação em laço (dict, clip) ou fica parada', function()
        for name, a in pairs(Actors.ANIMS) do
            local ok = a == false or (type(a) == 'string' and a:match('^WORLD_HUMAN_[A-Z_]+$') ~= nil)
                or (type(a) == 'table' and type(a.dict) == 'string' and type(a.clip) == 'string')
            assert.is_true(ok, name)
        end
        assert.are.equal(Actors.ANIMS, Scene.ANIMS)
    end)
end)

describe('cenários montados e ambiente', function()
    local function plan_line(text, tone, name) return Speech.plan({ text = text, tone = tone }, name) end

    it('set_piece: num ponto ou à frente (um dos dois, 40..400 m), kit conhecido, fala opcional em legenda', function()
        local ok = assert(Scene.parse(scene({
            { op = 'set_piece', id = 'p3_posto', kit = 'posto_fechado', ahead_m = 220, say = { name = 'Carlos', text = 'Mais um posto sem combustível.', tone = 'neutro' } },
            { op = 'set_piece', id = 'p4_van', kit = 'van_radio', coords = { x = 1, y = 2, z = 3 }, heading = 90 },
        })))
        assert.are.equal(220, ok.ops[1].ahead_m)
        assert.are.same({ x = 1.0, y = 2.0, z = 3.0 }, ok.ops[2].coords)
        local s = Scene.prepare(ok, plan_line, function(p) return Scene.outfit(p) end)
        assert.truthy(s.ops[1].say.parts[1].text:find('^Carlos: Mais um posto'))
        assert.is_nil(s.ops[1].say.text)
        assert.is_nil(s.ops[2].say)
        for _, bad in ipairs({
            { op = 'set_piece', id = 'x', kit = 'circo', ahead_m = 200 },
            { op = 'set_piece', id = 'x', kit = 'obra_parada' },
            { op = 'set_piece', id = 'x', kit = 'obra_parada', ahead_m = 10 },
            { op = 'set_piece', id = 'X', kit = 'obra_parada', ahead_m = 200 },
            { op = 'set_piece', id = 'x', kit = 'obra_parada', ahead_m = 200, say = { name = 'C', text = 'oi', tone = 'cantar' } },
        }) do
            assert.is_nil(Scene.parse(scene({ bad })))
        end
    end)

    it('ambient: multiplicadores 0..1 e limpeza num raio', function()
        local s = assert(Scene.parse(scene({ { op = 'ambient', peds = 0.15, vehicles = 0.25, clear = { coords = { x = 1, y = 2, z = 3 }, radius_m = 70 } } })))
        assert.are.equal(0.15, s.ops[1].peds)
        assert.are.equal(70, s.ops[1].clear.radius_m)
        assert.is_nil(Scene.parse(scene({ { op = 'ambient', peds = 2, vehicles = 1 } })))
        assert.is_nil(Scene.parse(scene({ { op = 'ambient', peds = 1, vehicles = 1, clear = { coords = { x = 1, y = 2, z = 3 }, radius_m = 500 } } })))
        assert.is_true(Actors.ambient_active({ peds = 0.15, vehicles = 1 }))
        assert.is_false(Actors.ambient_active({ peds = 1, vehicles = 1 }))
    end)

    it('o cenário gira com o heading: com heading 0, right é +x e fwd é +y', function()
        local list = Actors.kit_layout('van_radio', { x = 10, y = 20, z = 30 }, 0)
        assert.are.same({ x = 10, y = 20, z = 30 }, list[1].coords)
        local posto = Actors.kit_layout('posto_fechado', { x = 0, y = 0, z = 0 }, 0)
        local pump = posto[1]
        assert.are.equal('object', pump.kind)
        assert.is_true(math.abs(pump.coords.x - 9) < 1e-9 and math.abs(pump.coords.y + 3) < 1e-9)
        local turned = Actors.kit_layout('posto_fechado', { x = 0, y = 0, z = 0 }, 90)[1]
        -- heading 90 (oeste): fwd aponta para -x e right para +y
        assert.is_true(math.abs(turned.coords.x - 3) < 1e-9 and math.abs(turned.coords.y - 9) < 1e-9)
        local kinds = {}
        for _, p in ipairs(posto) do kinds[p.kind] = (kinds[p.kind] or 0) + 1 end
        assert.are.same({ object = 5, vehicle = 3, ped = 3 }, kinds)
        assert.is_nil(Actors.kit_layout('circo', { x = 0, y = 0, z = 0 }, 0))
    end)

    it('na beira da estrada o cenário vira para o sentido de quem vem', function()
        assert.are.equal(10.0, Actors.road_heading(10, 20))
        assert.are.equal(190.0, Actors.road_heading(10, 200))
        assert.are.equal(350.0, Actors.road_heading(350, 5))
    end)
end)

describe('fila de cenas do cliente', function()
    local A, B = 'run-a', 'run-b'
    local function sc(run, seq, tag) return { run_id = run, seq = seq, tag = tag } end

    it('a mesma tentativa: cena de seq menor que a última aceita é velha e sai', function()
        local q = Actors.Queue.new()
        assert.is_true(q:push(sc(A, 2, 'reenvio')))
        assert.is_false(q:push(sc(A, 1, 'atrasada')))
        assert.are.equal('reenvio', q:pop().tag)
        assert.is_nil(q:pop())
    end)

    it('cena nova tira da fila as anteriores; fala extra do mesmo passo (mesmo seq) fica', function()
        local q = Actors.Queue.new()
        q:push(sc(A, 0, 'p1'))
        q:push(sc(A, 0, 'repete'))
        q:push(sc(A, 1, 'p1 de novo'))
        q:push(sc(A, 1, 'repete 2'))
        assert.are.equal('p1 de novo', q:pop().tag)
        assert.are.equal('repete 2', q:pop().tag)
        assert.is_nil(q:pop())
    end)

    it('a cena rodando fica velha com um passo depois dela ou com outra tentativa', function()
        local q = Actors.Queue.new()
        q:push(sc(A, 0))
        local playing = q:pop()
        assert.is_false(q:stale(playing))
        q:push(sc(A, 0, 'extra'))
        assert.is_false(q:stale(playing))
        q:push(sc(A, 1))
        assert.is_true(q:stale(playing))
        local next_one = q:pop()
        q:push(sc(B, 0, 'reiniciou'))
        assert.is_true(q:stale(next_one))
        assert.are.equal('reiniciou', q:pop().tag)
    end)
end)

describe('portão de início da cena', function()
    it('espera a tela livre de NUI por alguns segundos seguidos', function()
        local g = Actors.Gate.new()
        assert.is_false(g:ready(0, false, true))
        assert.is_false(g:ready(Actors.NUI_FREE_MS - 1, false, true))
        -- abriu um menu no meio: a contagem recomeça
        assert.is_false(g:ready(Actors.NUI_FREE_MS, true, true))
        assert.is_false(g:ready(Actors.NUI_FREE_MS + 100, false, true))
        assert.is_true(g:ready(2 * Actors.NUI_FREE_MS + 100, false, true))
        assert.is_false(g:ready(2 * Actors.NUI_FREE_MS + 200, false, false))
    end)

    it('com a criação do personagem em curso não começa, mesmo com a tela livre (entre o apartamento e o illenium)', function()
        local g = Actors.Gate.new()
        g:creating(true, 0)
        assert.is_false(g:ready(60000, false, true))
        assert.is_false(g:ready(60000 + Actors.NUI_FREE_MS, false, true))
        g:creating(false, 70000)
        assert.is_false(g:ready(70000, false, true))
        assert.is_true(g:ready(70000 + Actors.NUI_FREE_MS, false, true))
    end)

    it('criação esquecida aberta não prende a cena para sempre', function()
        local g = Actors.Gate.new()
        g:creating(true, 0)
        assert.is_false(g:ready(Actors.CREATION_MAX_MS - 1, false, true))
        assert.is_false(g:ready(Actors.CREATION_MAX_MS, false, true))
        assert.is_true(g:ready(Actors.CREATION_MAX_MS + Actors.NUI_FREE_MS, false, true))
    end)
end)
