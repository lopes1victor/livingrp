-- Locais do governo: escolha da residência pelo build, fachada e gabinete, postos ligados aos
-- seguranças do motor, decisão de spawn em casa e materialização por proximidade (módulos puros).
local Config = require 'modules.places.config'
local Home = require 'modules.places.home'
local Materializer = require 'modules.places.materialize'
local Rules = require 'modules.places.rules'

describe('residência: escolha pelo build', function()
    it('auto: Richman Villa a partir do build 3717; abaixo, a casa do Michael', function()
        assert.are.same({ 'richman', 'auto' }, { Config.pick_residence(3717, 'auto') })
        assert.are.same({ 'richman', 'auto' }, { Config.pick_residence(3751, nil) })
        assert.are.same({ 'michael', 'auto' }, { Config.pick_residence(3716, 'auto') })
        assert.are.same({ 'michael', 'auto' }, { Config.pick_residence(3258, 'auto') })
        assert.are.same({ 'michael', 'auto' }, { Config.pick_residence(0, 'auto') })
        assert.are.same({ 'michael', 'auto' }, { Config.pick_residence(nil, 'auto') })
    end)

    it('escolha explícita vale se o build deixa; senão cai na casa do Michael', function()
        assert.are.same({ 'michael', 'preferred' }, { Config.pick_residence(3717, 'michael') })
        assert.are.same({ 'richman', 'preferred' }, { Config.pick_residence(3717, 'richman') })
        assert.are.same({ 'michael', 'build_too_low' }, { Config.pick_residence(3258, 'richman') })
        assert.are.same({ 'michael', 'preferred' }, { Config.pick_residence(3258, 'MICHAEL') })
    end)

    it('nome desconhecido cai no automático (sem quebrar)', function()
        assert.are.same({ 'michael', 'unknown' }, { Config.pick_residence(3258, 'palacete') })
        assert.are.same({ 'richman', 'unknown' }, { Config.pick_residence(3717, 'palacete') })
    end)

    it('cada residência tem 8 postos (2 portão, 2 porta, jardim, fundos, garagem, lateral), viatura e 2 policiais', function()
        for key, r in pairs(Config.RESIDENCES) do
            assert.are.equal(key, r.key)
            local names, slots = {}, {}
            for _, p in ipairs(r.posts) do names[#names + 1] = p.name; slots[#slots + 1] = p.slot end
            assert.are.same({ 'portao_1', 'portao_2', 'porta_1', 'porta_2', 'jardim', 'fundos', 'garagem', 'lateral' }, names)
            assert.are.same({ 1, 2, 3, 4, 5, 6, 7, 8 }, slots)
            assert.are.equal('police', r.police.model)
            assert.are.equal(2, #r.police.officers)
            assert.is_number(r.door.x)
            assert.is_number(r.inside.z)
        end
        assert.are.equal(0, Config.RESIDENCES.michael.min_build)
        assert.are.equal(3717, Config.RESIDENCES.richman.min_build)
        assert.are.equal(302593, Config.RESIDENCES.richman.interior_id)
        assert.are.equal(166657, Config.RESIDENCES.michael.interior_id)
    end)
end)

describe('palácio: fachada e gabinete', function()
    it('fachada: só Rockford Hills (a opção Davis saiu); qualquer pedido cai nela', function()
        assert.are.equal('rockford', select(2, Config.pick_facade(nil)))
        assert.are.equal('rockford', select(2, Config.pick_facade('davis')))
        assert.are.equal('rockford', select(2, Config.pick_facade('xyz')))
    end)

    it('gabinete: Arcadius (classical) ou Maze Bank Tower (conservative), sem swag e com equipe', function()
        local a, key = Config.pick_office('arcadius')
        assert.are.equal('arcadius', key)
        assert.are.equal('classical', a.theme)
        assert.are.equal('GetFinanceOffice1Object', a.export)
        local m = Config.pick_office('MAZE')
        assert.are.equal('conservative', m.theme)
        assert.are.equal('GetFinanceOffice2Object', m.export)
        assert.are.equal('arcadius', select(2, Config.pick_office('xyz')))
        for _, o in pairs(Config.OFFICES) do
            assert.is_number(o.desk.x)
            assert.is_number(o.reception.x)
            assert.is_true(#o.staff >= 1 and #o.staff <= 2)
            for _, s in ipairs(o.staff) do assert.is_string(s.scenario) end
        end
    end)
end)

describe('postos: ligação com os seguranças do motor', function()
    local r = Config.RESIDENCES.michael

    it('liga cada posto ao segurança do mesmo slot', function()
        local posts = Config.assign_posts(r, {
            { citizen_id = 'c-porta', slot = 2, name = 'Rafael Bittencourt' },
            { citizen_id = 'c-portao', slot = 1, name = 'Marcos Teixeira' },
        })
        assert.are.equal(8, #posts)
        assert.are.equal('michael:portao_1', posts[1].id)
        assert.are.equal('c-portao', posts[1].citizen_id)
        assert.are.equal('Rafael Bittencourt', posts[2].display_name)
        assert.is_nil(posts[3].citizen_id) -- sem gente no slot: segurança anônimo no posto
    end)

    it('sem lista do motor, os postos existem do mesmo jeito (anônimos)', function()
        for _, g in ipairs({ nil, {} }) do
            local posts = Config.assign_posts(r, g)
            assert.are.equal(8, #posts)
            assert.is_nil(posts[1].citizen_id)
        end
    end)

    it('ignora slot inválido e entrada sem citizen_id', function()
        local posts = Config.assign_posts(r, { { slot = 'x', citizen_id = 'a' }, { slot = 1 } })
        for _, p in ipairs(posts) do assert.is_nil(p.citizen_id) end
    end)
end)

describe('lar do governador: quando o spawn vira a residência', function()
    it('first: só na primeira vez; always: sempre; off: nunca; não governador: nunca', function()
        assert.is_true(Home.should_spawn_home('first', true, false))
        assert.is_false(Home.should_spawn_home('first', true, true))
        assert.is_true(Home.should_spawn_home('always', true, true))
        assert.is_false(Home.should_spawn_home('off', true, false))
        assert.is_false(Home.should_spawn_home('always', false, false))
    end)

    it('modo inválido volta ao padrão (first)', function()
        assert.are.equal('first', Home.normalize_mode('talvez'))
        assert.are.equal('first', Home.normalize_mode(nil))
        assert.are.equal('always', Home.normalize_mode('ALWAYS'))
        assert.is_true(Home.should_spawn_home('talvez', true, false))
    end)
end)

describe('materialização por proximidade', function()
    local HIDDEN = function() return true end
    local VISIBLE = function() return false end

    local function post(id, x, present, hidden)
        return { id = id, pos = { x = x, y = 0.0, z = 0.0 }, present = present or false, hidden = hidden or HIDDEN }
    end
    local function ids(actions, kind)
        local out = {}
        for _, a in ipairs(actions) do if a[1] == kind then out[#out + 1] = a[2] end end
        return out
    end

    it('cria só perto (até spawn_m) e escondido', function()
        local m = Materializer.new()
        local at = function(x, hidden) return m:step({ now_ms = 0, pos = { x = x, y = 0, z = 0 }, posts = { post('a', 0.0, false, hidden) } }) end
        assert.are.same({}, at(200.0, HIDDEN)) -- longe
        assert.are.same({}, at(100.0, VISIBLE)) -- perto, mas à vista: espera
        assert.are.same({ 'a' }, ids(at(100.0, HIDDEN), 'spawn'))
    end)

    it('tela apagada (fade) cria mesmo à vista: o governador não vê', function()
        local m = Materializer.new()
        local a = m:step({ now_ms = 0, faded = true, pos = { x = 5.0, y = 0, z = 0 }, posts = { post('a', 0.0, false, VISIBLE) } })
        assert.are.same({ 'a' }, ids(a, 'spawn'))
    end)

    it('apaga só longe (despawn_m), escondido; com histerese entre spawn_m e despawn_m', function()
        local m = Materializer.new()
        local step = function(x, hidden)
            return m:step({ now_ms = 0, pos = { x = x, y = 0, z = 0 }, posts = { post('a', 0.0, true, hidden) } })
        end
        assert.are.same({}, step(140.0, HIDDEN)) -- entre 120 e 160: fica
        assert.are.same({}, step(200.0, VISIBLE)) -- longe mas à vista: não some na cara dele
        assert.are.same({ 'a' }, ids(step(200.0, HIDDEN), 'despawn'))
    end)

    it('além de hard_m apaga mesmo à vista (longe demais para perceber)', function()
        local m = Materializer.new()
        local a = m:step({ now_ms = 0, pos = { x = 500.0, y = 0, z = 0 }, posts = { post('a', 0.0, true, VISIBLE) } })
        assert.are.same({ 'a' }, ids(a, 'despawn'))
    end)

    it('governador ausente: nada nasce; o que existe sai quando escondido', function()
        local m = Materializer.new()
        local a = m:step({ now_ms = 0, pos = nil, posts = { post('a', 0.0, false), post('b', 0.0, true, VISIBLE), post('c', 0.0, true, HIDDEN) } })
        assert.are.same({}, ids(a, 'spawn'))
        assert.are.same({ 'c' }, ids(a, 'despawn'))
    end)

    it('no máximo max_spawn_per_step criações por passo', function()
        local m = Materializer.new({ max_spawn_per_step = 2 })
        local posts = { post('a', 0.0), post('b', 1.0), post('c', 2.0), post('d', 3.0) }
        local a = m:step({ now_ms = 0, pos = { x = 0, y = 0, z = 0 }, posts = posts })
        assert.are.same({ 'a', 'b' }, ids(a, 'spawn'))
    end)

    it('entidade que sumiu (morreu) só volta depois de respawn_s; apagada por nós volta já', function()
        local m = Materializer.new({ respawn_s = 120 })
        local here = { x = 0, y = 0, z = 0 }
        -- existe, depois some (perda)
        m:step({ now_ms = 0, pos = here, posts = { post('a', 0.0, true) } })
        assert.are.same({}, ids(m:step({ now_ms = 1000, pos = here, posts = { post('a', 0.0, false) } }), 'spawn'))
        assert.are.same({}, ids(m:step({ now_ms = 60000, pos = here, posts = { post('a', 0.0, false) } }), 'spawn'))
        assert.are.same({ 'a' }, ids(m:step({ now_ms = 122000, pos = here, posts = { post('a', 0.0, false) } }), 'spawn'))

        -- apagado por nós (longe e escondido): ao voltar, cria sem espera
        local n = Materializer.new({ respawn_s = 120 })
        n:step({ now_ms = 0, pos = here, posts = { post('b', 0.0, true) } })
        local far = { x = 300.0, y = 0, z = 0 }
        assert.are.same({ 'b' }, ids(n:step({ now_ms = 1000, pos = far, posts = { post('b', 0.0, true) } }), 'despawn'))
        n:step({ now_ms = 2000, pos = far, posts = { post('b', 0.0, false) } })
        assert.are.same({ 'b' }, ids(n:step({ now_ms = 3000, pos = here, posts = { post('b', 0.0, false) } }), 'spawn'))
    end)

    it('hidden() só é consultado quando preciso (caro: tem sonda de linha de visão)', function()
        local m = Materializer.new()
        local calls = 0
        local counting = function() calls = calls + 1; return true end
        -- longe e ausente: nada a decidir
        m:step({ now_ms = 0, pos = { x = 1000, y = 0, z = 0 }, posts = { post('a', 0.0, false, counting) } })
        -- perto e presente: nada a decidir
        m:step({ now_ms = 0, pos = { x = 10, y = 0, z = 0 }, posts = { post('a', 0.0, true, counting) } })
        assert.are.equal(0, calls)
        Materializer.new():step({ now_ms = 0, pos = { x = 10, y = 0, z = 0 }, posts = { post('a', 0.0, false, counting) } })
        assert.are.equal(1, calls)
    end)
end)

describe('resposta do motor para a residência', function()
    local Remote = require 'modules.places.remote'

    it('governador com seguranças: valida e ordena por slot', function()
        local s = Remote.parse(200, { governor = true, guards = {
            { citizen_id = 'b', slot = 2, post = 'porta', name = 'Rafael' },
            { citizen_id = 'a', slot = 1, post = 'portao', name = 'Marcos' },
        } })
        assert.is_true(s.ok)
        assert.is_true(s.governor)
        assert.are.same({ 1, 2 }, { s.guards[1].slot, s.guards[2].slot })
        assert.are.equal('Marcos', s.guards[1].name)
    end)

    it('não governador, erro e corpo torto: nunca governador e sem seguranças', function()
        assert.are.same({ ok = true, governor = false, home_spawn_hold = false, guards = {} }, Remote.parse(200, { governor = false, guards = { { slot = 1, citizen_id = 'x' } } }))
        for _, args in ipairs({ { 404 }, { 401 }, { 0 }, { 500, { governor = true } }, { 200, 'x' }, { 200, { governor = 'true' } } }) do
            local s = Remote.parse(args[1], args[2])
            assert.is_false(s.governor)
            assert.are.same({}, s.guards)
        end
    end)

    it('descarta segurança malformado, slot repetido e fora de 1 a 9', function()
        local s = Remote.parse(200, { governor = true, guards = {
            { citizen_id = 'a', slot = 1 }, { citizen_id = 'dup', slot = 1 }, { citizen_id = 'z', slot = 10 },
            { citizen_id = 5, slot = 3 }, { slot = 4 }, 'x', { citizen_id = 'ok', slot = 3, name = 7 },
        } })
        assert.are.equal(2, #s.guards)
        assert.are.equal('a', s.guards[1].citizen_id)
        assert.are.equal('ok', s.guards[2].citizen_id)
        assert.are.equal('', s.guards[2].name)
    end)

    it('governadores forçados por convar', function()
        assert.is_true(Remote.forced('QBX1, QBX2', 'QBX2'))
        assert.is_false(Remote.forced('QBX1,QBX2', 'QBX3'))
        assert.is_false(Remote.forced('', 'QBX1'))
        assert.is_false(Remote.forced(nil, 'QBX1'))
        assert.is_false(Remote.forced('QBX1', nil))
    end)
end)

describe('regras do cliente dos locais', function()
    it('sai do palácio por outro caminho: só desfaz se estava dentro e passou do limite', function()
        assert.is_false(Rules.left_palace(false, 500))
        assert.is_false(Rules.left_palace(true, 10))
        assert.is_false(Rules.left_palace(true, nil))
        assert.is_true(Rules.left_palace(true, 61))
        assert.is_true(Rules.left_palace(true, 30, 20))
    end)

    it('morte: native BOOL como true/false ou 1/0, ou IsEntityDead (corpo no chão)', function()
        assert.is_true(Rules.is_dead(true, false))
        assert.is_true(Rules.is_dead(1, false))
        assert.is_true(Rules.is_dead(false, true))
        assert.is_true(Rules.is_dead(0, 1))
        assert.is_false(Rules.is_dead(false, false))
        assert.is_false(Rules.is_dead(0, 0))
        assert.is_false(Rules.is_dead(nil, nil))
    end)

    it('corpo (dead = true): perto fica; longe só some escondido; e não nasce outro por cima', function()
        local m = Materializer.new()
        local seen = true
        local function post(x) return { id = 'a', pos = { x = x, y = 0, z = 0 }, present = true, dead = true, hidden = function() return not seen end } end
        local function kinds(acts) local k = {} for _, a in ipairs(acts) do k[#k + 1] = a[1] end return k end
        -- perto (10 m), escondido ou não: o corpo fica e nada nasce
        assert.are.same({}, kinds(m:step({ now_ms = 1000, pos = { x = 0, y = 0, z = 0 }, faded = false, posts = { post(10) } })))
        seen = false
        assert.are.same({}, kinds(m:step({ now_ms = 2000, pos = { x = 0, y = 0, z = 0 }, faded = false, posts = { post(10) } })))
        -- longe (200 m): à vista fica; escondido, some
        seen = true
        assert.are.same({}, kinds(m:step({ now_ms = 3000, pos = { x = 0, y = 0, z = 0 }, faded = false, posts = { post(200) } })))
        seen = false
        assert.are.same({ 'despawn' }, kinds(m:step({ now_ms = 4000, pos = { x = 0, y = 0, z = 0 }, faded = false, posts = { post(200) } })))
    end)

    it('ronda volta ao primeiro ponto', function()
        assert.are.equal(2, Rules.patrol_next(1, 3))
        assert.are.equal(1, Rules.patrol_next(3, 3))
        assert.are.equal(1, Rules.patrol_next(1, 1))
    end)

    it('TextUI: só esconde o que mostrou e não repete o show', function()
        local t = Rules.text_ui()
        assert.is_nil(t:want(nil)) -- nada mostrado: não esconde (não apaga o objetivo do prólogo)
        assert.are.same({ 'show', '[E] x' }, { t:want('[E] x') })
        assert.is_nil(t:want('[E] x'))
        assert.are.equal('hide', (t:want(nil)))
        assert.is_false(t:release())
    end)

    it('motor fora do ar mantém o último estado bom', function()
        local good = { ok = true, governor = true, guards = { { slot = 1 } } }
        assert.are.equal(good, Rules.keep_last_good(good, { ok = false, governor = false, guards = {} }))
        local novo = { ok = true, governor = false, guards = {} }
        assert.are.equal(novo, Rules.keep_last_good(good, novo))
        local fail = { ok = false, governor = false, guards = {} }
        assert.are.equal(fail, Rules.keep_last_good(nil, fail))
    end)
end)
