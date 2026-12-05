-- npc.dematerialize when_hidden: o carro E o ped precisam estar fora da vista (modules/physical/vanish.lua).
-- Sintoma: o segurança entrou no carro oficial e foi apagado à vista do governador, porque a ponte
-- olhava só o próprio carro dele (longe e escondido).
local Vanish = require 'modules.physical.vanish'

local CAR = { x = 0.0, y = 0.0, z = 30.0 }
local GOV = { x = 500.0, y = 0.0, z = 30.0 } -- o governador e o carro oficial, longe do carro do segurança

local function near_gov(p) return math.abs(p.x - GOV.x) < 120 and math.abs(p.y - GOV.y) < 120 end

describe('Vanish: pontos a vigiar antes de apagar', function()
    it('ped sentado no próprio carro (ou ao lado dele): um ponto só', function()
        assert.are.same({ CAR }, Vanish.points(CAR, { x = 0.5, y = 0.0, z = 30.0 }, true))
        assert.are.same({ CAR }, Vanish.points(CAR, { x = 2.0, y = 0.0, z = 30.0 }, false))
    end)

    it('ped longe do carro (a pé ou no carro oficial): carro e ped', function()
        local ped = { x = 501.0, y = 0.0, z = 30.0 }
        assert.are.same({ CAR, ped }, Vanish.points(CAR, ped, false))
    end)

    it('sem carro: só o ped; nada existe: vazio', function()
        local ped = { x = 1.0, y = 1.0, z = 1.0 }
        assert.are.same({ ped }, Vanish.points(nil, ped, false))
        assert.are.same({}, Vanish.points(nil, nil, false))
    end)

    it('segurança no carro oficial ao lado do governador: o carro dele longe e escondido não basta', function()
        local points = Vanish.points(CAR, { x = 501.0, y = 0.0, z = 30.0 }, false)
        assert.is_false(Vanish.all_far(points, near_gov))
        assert.is_true(Vanish.any_seen(points, near_gov))
        -- antes da correção só o carro contava: longe e fora da vista = apagava
        assert.is_true(Vanish.all_far({ CAR }, near_gov))
        assert.is_false(Vanish.any_seen({ CAR }, near_gov))
    end)

    it('fora do escopo de todos só quando nenhuma das entidades tem dono', function()
        assert.is_true(Vanish.unowned({ -1, -1 }))
        assert.is_false(Vanish.unowned({ -1, 3 }))
        assert.is_true(Vanish.unowned({}))
    end)
end)
