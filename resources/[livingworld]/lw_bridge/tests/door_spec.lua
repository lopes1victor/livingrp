-- Segurança abre a porta do carro oficial (modules/physical/door.lua): escolha da porta, ponto de
-- espera, gatilho e máquina approach -> open -> wait -> close -> return, com timeout e fallbacks.
local Door = require 'modules.physical.door'
local S = Door.S

local function kinds(actions)
    local out = {}
    for i, a in ipairs(actions) do out[i] = a[1] end
    return out
end

local function sense(now, over)
    local s = { now = now, gov_present = true, veh_ok = true, guard_alive = true, gov_in_veh = false,
        gov_dist_veh = 3.0, guard_dist_stand = 5.0 }
    for k, v in pairs(over or {}) do s[k] = v end
    return s
end

describe('porta do carro oficial: escolha e ponto', function()
    it('escolhe a porta traseira do lado do governador (heading 0 = norte, direita = +x)', function()
        local veh = { x = 0.0, y = 0.0 }
        local r = Door.choose(veh, 0.0, { x = 2.0, y = 0.0 })
        assert.are.same({ side = 'right', index = 3, bone = 'door_pside_r' }, r)
        local l = Door.choose(veh, 0.0, { x = -2.0, y = 1.0 })
        assert.are.same({ side = 'left', index = 2, bone = 'door_dside_r' }, l)
        -- carro virado para leste (heading 270): a direita dele é o sul (-y)
        assert.are.equal('right', Door.side_of(veh, 270.0, { x = 0.0, y = -3.0 }))
        assert.are.equal('left', Door.side_of(veh, 270.0, { x = 0.0, y = 3.0 }))
        -- carro virado para o sul (heading 180): a direita dele é -x
        assert.are.equal('right', Door.side_of(veh, 180.0, { x = -3.0, y = 0.0 }))
    end)

    it('ponto do segurança: 0,9 m para fora da porta; porta no centro não quebra', function()
        local p = Door.stand_point({ x = 1.0, y = 0.0, z = 30.0 }, { x = 0.0, y = 0.0 })
        assert.is_true(math.abs(p.x - 1.9) < 1e-6 and math.abs(p.y) < 1e-6 and p.z == 30.0)
        local c = Door.stand_point({ x = 0.0, y = 0.0, z = 5.0 }, { x = 0.0, y = 0.0 })
        assert.are.same({ x = 0.0, y = 0.0, z = 5.0 }, c)
    end)
end)

describe('porta do carro oficial: gatilho', function()
    local base = { now = 100000, waiting = true, gov_on_foot = true, gov_dist_veh = 5.0, veh_speed = 0.0, guard_dist_veh = 8.0 }
    local function with(over)
        local s = {}
        for k, v in pairs(base) do s[k] = v end
        for k, v in pairs(over) do s[k] = v end
        return s
    end

    it('governador a pé a até 6 m, carro parado, segurança perto', function()
        assert.is_true(Door.should_start(with({})))
        assert.is_false(Door.should_start(with({ gov_dist_veh = 6.5 })))
        assert.is_false(Door.should_start(with({ gov_on_foot = false })))
        assert.is_false(Door.should_start(with({ veh_speed = 5.0 })))
        assert.is_false(Door.should_start(with({ guard_dist_veh = 30.0 })))
        assert.is_false(Door.should_start(with({ gov_dist_veh = false })))
    end)

    it('cooldown de 30 s depois da última cerimônia', function()
        assert.is_false(Door.should_start(with({ last_end = 100000 - 10000 })))
        assert.is_true(Door.should_start(with({ last_end = 100000 - 30000 })))
    end)
end)

describe('porta do carro oficial: máquina', function()
    it('caminho feliz: approach -> open -> wait -> close -> return', function()
        local m = Door.new(0, true)
        assert.are.equal(S.APPROACH, m.state)
        assert.are.same({ 'go' }, kinds(m:step(sense(0))))
        assert.are.same({}, kinds(m:step(sense(250)))) -- 'go' só uma vez
        assert.are.same({ 'face' }, kinds(m:step(sense(2000, { guard_dist_stand = 1.0 }))))
        assert.are.equal(S.OPENING, m.state)
        assert.are.same({}, m:step(sense(2300, { guard_dist_stand = 0.5 })))
        assert.are.same({ 'open' }, kinds(m:step(sense(2700, { guard_dist_stand = 0.5 }))))
        assert.are.equal(S.WAITING, m.state)
        assert.are.same({}, m:step(sense(4000, { guard_dist_stand = 0.5 }))) -- espera
        assert.are.same({}, m:step(sense(5000, { gov_in_veh = true })))      -- sentou: vai fechar
        assert.are.equal(S.CLOSING, m.state)
        assert.are.same({}, m:step(sense(5300, { gov_in_veh = true })))
        local out = m:step(sense(5700, { gov_in_veh = true }))
        assert.are.same({ 'close', 'release' }, kinds(out))
        assert.are.equal('ok', out[2].reason)
        assert.are.equal(S.DONE, m.state)
        assert.is_false(m:needs_close())
        assert.are.same({}, m:step(sense(6000)))
    end)

    it('não chegou à porta em 6 s: solta o segurança, sem fechar nada nem teleportar', function()
        local m = Door.new(0, true)
        m:step(sense(0))
        assert.are.same({}, m:step(sense(5900)))
        local out = m:step(sense(6000))
        assert.are.same({ 'release' }, kinds(out))
        assert.are.equal('timeout', out[1].reason)
        assert.is_false(m:needs_close())
    end)

    it('sem osso da porta: libera na hora, uma vez só', function()
        local m = Door.new(0, false)
        local out = m:step(sense(0))
        assert.are.same({ 'release' }, kinds(out))
        assert.are.equal('no_door', out[1].reason)
        assert.are.same({}, m:step(sense(250)))
    end)

    it('governador não entra em 12 s: fecha a porta e solta', function()
        local m = Door.new(0, true)
        m:step(sense(0)); m:step(sense(1000, { guard_dist_stand = 1.0 })); m:step(sense(2000))
        assert.are.equal(S.WAITING, m.state)
        assert.are.same({}, m:step(sense(13900)))
        local out = m:step(sense(14000))
        assert.are.same({ 'release', 'close' }, { out[2][1], out[1][1] }) -- close vem primeiro
        assert.are.equal('timeout', out[2].reason)
        assert.is_false(m:needs_close())
    end)

    it('governador se afastou: desiste (aproximando, ou esperando e fechando a porta)', function()
        local a = Door.new(0, true)
        a:step(sense(0))
        local out = a:step(sense(500, { gov_dist_veh = 20.0 }))
        assert.are.same({ 'release' }, kinds(out))
        assert.are.equal('gave_up', out[1].reason)

        local w = Door.new(0, true)
        w:step(sense(0)); w:step(sense(1000, { guard_dist_stand = 1.0 })); w:step(sense(2000))
        out = w:step(sense(3000, { gov_dist_veh = 20.0 }))
        assert.are.same({ 'close', 'release' }, kinds(out))
        assert.are.equal('gave_up', out[2].reason)
    end)

    it('governador embarca sozinho antes da porta: não faz nada, ok', function()
        local m = Door.new(0, true)
        local out = m:step(sense(0, { gov_in_veh = true }))
        assert.are.same({ 'release' }, kinds(out))
        assert.are.equal('ok', out[1].reason)
        local o = Door.new(0, true)
        o:step(sense(0)); o:step(sense(1000, { guard_dist_stand = 1.0 }))
        assert.are.equal('ok', o:step(sense(1200, { gov_in_veh = true }))[1].reason)
        assert.is_false(o:needs_close()) -- nunca abriu
    end)

    it('segurança morto, carro sumido ou governador offline: solta; porta aberta fica para o cliente fechar', function()
        for _, over in ipairs({ { guard_alive = false }, { veh_ok = false }, { gov_present = false } }) do
            local m = Door.new(0, true)
            m:step(sense(0)); m:step(sense(1000, { guard_dist_stand = 1.0 })); m:step(sense(2000))
            assert.is_true(m.open)
            local out = m:step(sense(3000, over))
            assert.are.same({ 'release' }, kinds(out))
            assert.are.equal('gave_up', out[1].reason)
            assert.is_true(m:needs_close())
        end
    end)
end)

describe('porta do carro oficial: intenção de embarcar e histerese', function()
    local base = { now = 100000, waiting = true, gov_on_foot = true, gov_dist_veh = 5.0, veh_speed = 0.0, guard_dist_veh = 8.0 }
    local function with(over)
        local s = {}
        for k, v in pairs(base) do s[k] = v end
        for k, v in pairs(over) do s[k] = v end
        return s
    end

    it('sem lw:waiting para o governador (chegada, carro trancado) não começa', function()
        assert.is_true(Door.should_start(with({})))
        assert.is_false(Door.should_start(with({ waiting = false })))
        assert.is_false(Door.should_start(with({ waiting = 0 })))
    end)

    it('governador já entrando no carro, ou modelo sem porta traseira: não começa', function()
        assert.is_false(Door.should_start(with({ gov_entering = true })))
        assert.is_false(Door.should_start(with({ bad_model = true })))
    end)

    it('histerese: depois da cerimônia só rearma com o governador a mais de 10 m', function()
        local armed = nil
        assert.is_true(Door.next_armed(armed, 3.0)) -- nunca rodou: armado
        armed = false -- fim de uma cerimônia
        for _, d in ipairs({ 2.0, 6.0, 10.0 }) do armed = Door.next_armed(armed, d) end
        assert.is_false(armed) -- ficou parado perto: sem ciclo
        assert.is_false(Door.should_start(with({ armed = armed })))
        armed = Door.next_armed(armed, 10.5)
        assert.is_true(armed)
        assert.is_true(Door.should_start(with({ armed = armed })))
        assert.is_true(Door.next_armed(armed, 3.0)) -- armado continua armado perto
    end)
end)

describe('porta do carro oficial: banco do ox_target e aproximação', function()
    local all_free = function() return true end
    local function opens(...)
        local set = {}
        for _, d in ipairs({ ... }) do set[d] = true end
        return function(d) return set[d] == true end
    end

    it('prefere o banco livre cuja porta está aberta (calçada: porta 3 = banco 2)', function()
        assert.are.equal(2, Door.pick_seat(nil, all_free, opens(3)))
        assert.are.equal(1, Door.pick_seat(nil, all_free, opens(2)))
        assert.are.equal(1, Door.pick_seat(nil, all_free, opens())) -- nenhuma aberta: o primeiro livre (padrão)
        -- banco da porta aberta ocupado: cai no primeiro livre
        assert.are.equal(1, Door.pick_seat(nil, function(s) return s ~= 2 end, opens(3)))
        assert.is_nil(Door.pick_seat(nil, function() return false end, opens(3)))
        -- w.seats do motor é respeitado
        assert.are.equal(0, Door.pick_seat({ 0 }, all_free, opens(3)))
    end)

    it('a porta escolhida pelo lado do governador é a do banco que será usado', function()
        local right = Door.choose({ x = 0, y = 0 }, 0.0, { x = 3, y = 0 }) -- calçada à direita
        assert.are.equal(2, Door.pick_seat(nil, all_free, opens(right.index)))
        local left = Door.choose({ x = 0, y = 0 }, 0.0, { x = -3, y = 0 })
        assert.are.equal(1, Door.pick_seat(nil, all_free, opens(left.index)))
    end)

    it('timeout da aproximação cresce com a distância (mínimo 6 s, máximo 14 s)', function()
        assert.are.equal(6000, Door.approach_timeout(nil))
        assert.are.equal(6000, Door.approach_timeout(2.0))
        assert.are.equal(3000 + 10 * 700, Door.approach_timeout(10.0))
        assert.are.equal(14000, Door.approach_timeout(40.0))
        local m = Door.new(0, true, 10.0)
        m:step(sense(0))
        assert.are.same({}, m:step(sense(9000))) -- 6 s fixos não valem mais
        assert.are.same({ 'release' }, kinds(m:step(sense(10000))))
    end)

    it('governador entrando (TaskEnterVehicle): não fecha a porta no timeout; fecha quando para de entrar', function()
        local m = Door.new(0, true)
        m:step(sense(0)); m:step(sense(1000, { guard_dist_stand = 1.0 })); m:step(sense(2000))
        assert.are.equal(S.WAITING, m.state)
        assert.are.same({}, m:step(sense(20000, { gov_entering = true })))
        assert.are.equal(S.WAITING, m.state)
        assert.are.same({ 'close', 'release' }, kinds(m:step(sense(21000, { gov_entering = false }))))
    end)
end)
