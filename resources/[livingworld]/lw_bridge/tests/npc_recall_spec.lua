-- Segurança a pé quando a ponte vai tirá-lo do mundo (dissolução ou reagrupamento): volta ao carro,
-- senta fora da vista ou sai andando; nunca fica parado à vista à espera do 'forced' (revisão da fase A).
local Recall = require 'modules.physical.recall'

local function run(r, t, s)
    local actions, outcome = r:step(t, s)
    return actions, outcome
end

describe('Recall: volta ao volante de quem está a pé', function()
    it('pede enter na hora e de novo a cada ENTER_EVERY_MS, até sentar', function()
        local r = Recall.new(0)
        assert.are.same({ 'enter' }, (run(r, 0, { seated = false })))
        assert.are.same({}, (run(r, 500, { seated = false })))
        assert.are.same({}, (run(r, Recall.ENTER_EVERY_MS - 1, { seated = false })))
        assert.are.same({ 'enter' }, (run(r, Recall.ENTER_EVERY_MS, { seated = false })))
        local a, out = run(r, Recall.ENTER_EVERY_MS + 500, { seated = true })
        assert.are.same({}, a)
        assert.are.equal('seated', out)
        -- terminado: não pede mais nada
        a, out = run(r, Recall.GIVE_UP_MS * 2, { seated = false })
        assert.are.same({}, a)
        assert.are.equal('seated', out)
    end)

    it('ped e carro fora da vista: senta pelo plano B (lw:seat), com nova tentativa espaçada', function()
        local r = Recall.new(0)
        run(r, 0, { seated = false, unseen = false })
        assert.are.same({ 'seat' }, (run(r, 2000, { seated = false, unseen = true })))
        assert.are.same({}, (run(r, 2500, { seated = false, unseen = true })))
        assert.are.same({ 'seat' }, (run(r, 2000 + Recall.SEAT_RETRY_MS, { seated = false, unseen = true })))
        local _, out = run(r, 6000, { seated = true })
        assert.are.equal('seated', out)
    end)

    it('à vista e sem sentar: passados GIVE_UP_MS sai andando (wander_foot), uma vez', function()
        local r = Recall.new(1000)
        local t = 1000
        local enters = 0
        while t < 1000 + Recall.GIVE_UP_MS do
            local a, out = run(r, t, { seated = false, unseen = false })
            assert.is_nil(out)
            for _, x in ipairs(a) do
                assert.are.equal('enter', x)
                enters = enters + 1
            end
            t = t + 500
        end
        -- nunca fica parado: um 'enter' a cada 10 s no primeiro minuto
        assert.are.equal(Recall.GIVE_UP_MS / Recall.ENTER_EVERY_MS, enters)
        local a, out = run(r, 1000 + Recall.GIVE_UP_MS, { seated = false, unseen = false })
        assert.are.same({ 'wander_foot' }, a)
        assert.are.equal('gave_up', out)
        a, out = run(r, 1000 + Recall.GIVE_UP_MS + 500, { seated = false })
        assert.are.same({}, a)
        assert.are.equal('gave_up', out)
    end)

    it('o tempo até desistir é bem menor que o forced da ponte (2x o prazo de 300 s)', function()
        assert.is_true(Recall.GIVE_UP_MS <= 60000)
        assert.is_true(Recall.ENTER_EVERY_MS < Recall.GIVE_UP_MS)
    end)

    it('checagem de vista espaçada (custa uma chamada por cliente perto)', function()
        local r = Recall.new(0)
        assert.is_true(r:wants_view(0))
        assert.is_false(r:wants_view(Recall.VIEW_EVERY_MS - 1))
        assert.is_true(r:wants_view(Recall.VIEW_EVERY_MS))
        run(r, Recall.VIEW_EVERY_MS + 1, { seated = true })
        assert.is_false(r:wants_view(Recall.VIEW_EVERY_MS * 10))
    end)
end)
