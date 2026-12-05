-- DIR-05 (revisão do #136, B4): npc.drive_to a pé (on_foot, extensão confront). O ped sem carro anda até
-- o ponto ou atrás do jogador; aqui o payload e a parte pura (modules/physical/walk.lua).
local Payload = require 'modules.physical.payload'
local Walk = require 'modules.physical.walk'

local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
local DEST = { x = 100, y = 200, z = 30 }

describe('payload: drive_to on_foot', function()
    it('aceita on_foot booleano e o normaliza (ausente ou false = nil)', function()
        local p = assert(Payload.drive_to({ citizen_id = CID, task_id = 't', destination = DEST, on_foot = true, target_citizenid = 'ABC12345' }))
        assert.is_true(p.on_foot)
        assert.are.equal('ABC12345', p.target_citizenid)
        assert.is_nil(assert(Payload.drive_to({ citizen_id = CID, task_id = 't', destination = DEST, on_foot = false })).on_foot)
        assert.is_nil(assert(Payload.drive_to({ citizen_id = CID, task_id = 't', destination = DEST })).on_foot)
    end)

    it('recusa on_foot que não é booleano', function()
        local p, err = Payload.drive_to({ citizen_id = CID, task_id = 't', destination = DEST, on_foot = 'sim' })
        assert.is_nil(p)
        assert.are.equal('invalid_payload', err)
    end)
end)

describe('walk: a aproximação a pé', function()
    it('só o ped sem carro anda (com carro, invalid_state)', function()
        assert.is_true((Walk.accepts(false)))
        local ok, why = Walk.accepts(true)
        assert.is_false(ok)
        assert.are.equal('invalid_state', why)
    end)

    it('intenção: op walk até o ponto, com o alvo seguido quando há', function()
        local i = Walk.intent(DEST, 77, 3)
        assert.are.same({ op = 'walk', x = 100, y = 200, z = 30, target = 77, distance = 3, speed = Walk.SPEED }, i)
        assert.is_nil(Walk.intent(DEST, nil, 3).target)
    end)

    it('ao chegar: para e encara o jogador', function()
        assert.are.same({ op = 'walk', stop = true, target = 77, x = 1, y = 2, z = 3 }, Walk.halt(77, { x = 1, y = 2, z = 3 }))
    end)

    it('renova o destino só quando o jogador andou mais de 10 m', function()
        assert.is_false(Walk.moved(DEST, { x = 105, y = 200, z = 30 }))
        assert.is_true(Walk.moved(DEST, { x = 111, y = 200, z = 30 }))
    end)

    it('chega no raio (do jogador vivo ou do ponto)', function()
        assert.is_true(Walk.arrived(2.9, 3))
        assert.is_true(Walk.arrived(3, 3))
        assert.is_false(Walk.arrived(3.1, 3))
    end)
end)

describe('make_handler: roteamento do npc.drive_to (revisão delta do #136, R5)', function()
    local function payload(on_foot)
        return assert(Payload.drive_to({ citizen_id = CID, task_id = 't', destination = DEST, on_foot = on_foot }))
    end

    it('on_foot vai para a caminhada; sem on_foot, para o carro', function()
        assert.are.equal('walk', Walk.runner(payload(true)))
        assert.are.equal('drive', Walk.runner(payload(false)))
        assert.are.equal('drive', Walk.runner(payload(nil)))
    end)

    it('aceitação: a pé só sem carro; dirigindo só com carro', function()
        assert.is_nil(Walk.drive_check(payload(true), false))
        assert.is_nil(Walk.drive_check(payload(true), nil))
        assert.are.equal('invalid_state', Walk.drive_check(payload(true), true))
        assert.is_nil(Walk.drive_check(payload(nil), true))
        assert.are.equal('no_vehicle', Walk.drive_check(payload(nil), false))
    end)

    it('o servidor usa as duas decisões (sem cópia da regra no make_handler nem no run_drive)', function()
        local src = assert(io.open('server/physical/main.lua', 'r')):read('a')
        assert.is_truthy(src:find("Walk.runner(p) == 'walk'", 1, true))
        assert.is_truthy(src:find('Walk.drive_check(p, entry.has_vehicle)', 1, true))
    end)
end)
