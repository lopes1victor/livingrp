-- Comboio do governador, fase C: parada em fila no meio-fio, ritual do embarque e do desembarque.
--  * Rider (modules/physical/rider.lua): o segurança do banco do passageiro do carro oficial;
--  * Door modo 'alight': a porta aberta para o governador DESCER no destino;
--  * Guard: o cerco do governador (um lugar por segurança) e a volta dos ocupantes ao carro;
--  * Formation: o lugar de cada carro na fila parada e a intenção (encostar ou fila dupla);
--  * payload: position 'aboard' no npc.escort_follow;
--  * Park.abandoned_target: a SUV deixada na faixa pelo segurança que saiu andando (R4).
local Rider = require 'modules.physical.rider'
local Door = require 'modules.physical.door'
local Guard = require 'modules.physical.guard'
local Formation = require 'modules.physical.formation'
local Payload = require 'modules.physical.payload'
local Park = require 'modules.physical.park'
local RoadNode = require 'modules.physical.roadnode'

local function kinds(actions)
    local out = {}
    for _, a in ipairs(actions) do out[#out + 1] = a[1] end
    return out
end

-- mundo do segurança do banco do passageiro (padrão: sentado, carro parado, governador a pé perto)
local function world(over)
    local s = { host_ok = true, host_speed = 0.0, rider_seated = true, rider_on_foot = false, rider_in_other_vehicle = false,
        gov_present = true, gov_on_foot = true, gov_in_host = false, gov_dist_host = 6.0 }
    for k, v in pairs(over or {}) do if v == 'NONE' then s[k] = nil else s[k] = v end end
    return s
end

local function step(r, now, over)
    local s = world(over)
    s.now = now
    return kinds(r:step(s))
end

describe('Rider: segurança do banco do passageiro do carro oficial', function()
    it('embarque: desce com o carro parado e o governador a pé perto, fica ao lado dele e volta ao banco', function()
        local r = Rider.new(0, true)
        assert.is_false(r:busy())
        assert.are.same({}, step(r, 0))
        assert.are.same({}, step(r, 1000)) -- ainda não: governador a pé há pouco
        assert.are.same({ 'exit' }, step(r, 2500))
        assert.is_true(r:busy())
        assert.are.same({ 'bodyguard' }, step(r, 3500, { rider_seated = false, rider_on_foot = true }))
        assert.are.equal(Rider.S.ON_FOOT, r.state)
        -- o governador sentou no carro oficial: volta ao banco do passageiro
        assert.are.same({}, step(r, 10000, { rider_seated = false, rider_on_foot = true, gov_on_foot = false, gov_in_host = true }))
        assert.are.same({ 'enter' }, step(r, 11500, { rider_seated = false, rider_on_foot = true, gov_on_foot = false, gov_in_host = true }))
        assert.are.same({ 'hold' }, step(r, 14000, { gov_on_foot = false, gov_in_host = true }))
        assert.is_false(r:busy())
    end)

    it('nunca desce com o carro oficial andando, nem com o governador longe', function()
        local r = Rider.new(0, true)
        for t = 0, 10000, 1000 do assert.are.same({}, step(r, t, { host_speed = 8.0 })) end
        local r2 = Rider.new(0, true)
        for t = 0, 10000, 1000 do assert.are.same({}, step(r2, t, { gov_dist_host = 60.0 })) end
    end)

    it('desembarque: chegou ao destino com ele a bordo, parado: desce e abre a porta; ele saiu: fica ao lado', function()
        local r = Rider.new(0, true)
        local inside = { gov_on_foot = false, gov_in_host = true, gov_dist_host = 1.0, curb_id = 7 }
        assert.are.same({}, step(r, 0, inside))
        assert.are.same({ 'alight' }, step(r, 2000, inside))
        assert.are.equal(Rider.S.ALIGHTING, r.state)
        assert.are.same({}, step(r, 4000, { gov_on_foot = false, gov_in_host = true, curb_id = 7, rider_seated = false, rider_on_foot = true }))
        assert.are.same({ 'bodyguard' }, step(r, 7000, { curb_id = 7, rider_seated = false, rider_on_foot = true }))
        assert.are.equal(Rider.S.ON_FOOT, r.state)
    end)

    it('uma cerimônia por chegada: de volta ao banco na mesma chegada, não desce de novo', function()
        local r = Rider.new(0, true)
        local inside = { gov_on_foot = false, gov_in_host = true, curb_id = 7 }
        step(r, 0, inside)
        assert.are.same({ 'alight' }, step(r, 2000, inside))
        -- ele ficou no carro: depois do prazo o segurança volta a sentar
        assert.are.same({ 'enter' }, step(r, 2000 + Rider.ALIGHT_TIMEOUT_MS, { gov_on_foot = false, gov_in_host = true, curb_id = 7, rider_seated = false, rider_on_foot = true }))
        assert.are.same({ 'hold' }, step(r, 20000, inside))
        assert.are.same({}, step(r, 25000, inside))
        -- nova chegada (outro destino), com o carro já parado: de novo
        assert.are.same({ 'alight' }, step(r, 30000, { gov_on_foot = false, gov_in_host = true, curb_id = 8 }))
    end)

    it('sem chegada com passageiro (busca): o governador sentado no carro parado não faz descer', function()
        local r = Rider.new(0, true)
        for t = 0, 10000, 1000 do assert.are.same({}, step(r, t, { gov_on_foot = false, gov_in_host = true })) end
    end)

    it('escolta renovada com ele a pé: republica o lado do governador; tirado do banco: volta a sentar', function()
        local r = Rider.new(0, false)
        assert.are.same({ 'bodyguard' }, step(r, 0, { rider_seated = false, rider_on_foot = true }))
        local r2 = Rider.new(0, true)
        assert.are.same({ 'enter' }, step(r2, 0, { rider_seated = false, rider_on_foot = true, gov_on_foot = false }))
    end)

    it('sem sentar: manda entrar de novo, nunca teleporta; sentado em outro carro: desce dele antes', function()
        local r = Rider.new(0, false)
        r.resume = nil
        assert.are.same({ 'enter' }, step(r, 0, { rider_seated = false, rider_on_foot = true, gov_present = false }))
        assert.are.same({}, step(r, 5000, { rider_seated = false, rider_on_foot = true, gov_present = false }))
        assert.are.same({ 'enter' }, step(r, Rider.ENTER_RETRY_MS + 1, { rider_seated = false, rider_on_foot = true, gov_present = false }))
        local r2 = Rider.new(0, false)
        r2.resume = nil
        assert.are.same({ 'exit' }, step(r2, 0, { rider_seated = false, rider_on_foot = false, rider_in_other_vehicle = true, gov_present = false }))
        assert.are.same({ 'enter' }, step(r2, 3000, { rider_seated = false, rider_on_foot = true, gov_present = false }))
    end)
end)

describe('Door modo alight: a porta aberta para o governador descer', function()
    local function s(now, over)
        local x = { now = now, gov_present = true, veh_ok = true, guard_alive = true, gov_in_veh = true, gov_dist_veh = 0.5, guard_dist_stand = 3.0 }
        for k, v in pairs(over or {}) do x[k] = v end
        return x
    end

    it('vai até a porta, abre, espera ele sair e fecha', function()
        local d = Door.new(0, true, 3.0, 'alight')
        assert.are.same({ 'go' }, kinds(d:step(s(0))))
        assert.are.same({ 'face' }, kinds(d:step(s(1000, { guard_dist_stand = 0.5 }))))
        assert.are.same({ 'open' }, kinds(d:step(s(1000 + Door.OPEN_MS))))
        assert.are.same({}, kinds(d:step(s(3000))))
        -- saiu: fecha depois de ALIGHT_CLOSE_MS (não fecha a porta nele)
        assert.are.same({}, kinds(d:step(s(4000, { gov_in_veh = false, gov_dist_veh = 2.0 }))))
        assert.are.same({}, kinds(d:step(s(4000 + Door.CLOSE_MS, { gov_in_veh = false }))))
        assert.are.same({ 'close', 'release' }, kinds(d:step(s(4000 + Door.ALIGHT_CLOSE_MS, { gov_in_veh = false }))))
        assert.are.equal('ok', d.reason)
        assert.is_false(d:needs_close())
    end)

    it('ele ficou no carro: fecha e desiste no prazo; desceu sozinho antes: não atrapalha', function()
        local d = Door.new(0, true, 3.0, 'alight')
        d:step(s(0))
        d:step(s(500, { guard_dist_stand = 0.5 }))
        d:step(s(500 + Door.OPEN_MS))
        assert.are.same({ 'close', 'release' }, kinds(d:step(s(500 + Door.OPEN_MS + Door.WAIT_TIMEOUT_MS))))
        assert.are.equal('timeout', d.reason)
        local d2 = Door.new(0, true, 3.0, 'alight')
        assert.are.same({ 'release' }, kinds(d2:step(s(0, { gov_in_veh = false }))))
        assert.are.equal('ok', d2.reason)
    end)

    it('o modo padrão continua o do embarque (espera sentar)', function()
        local d = Door.new(0, true, 3.0)
        assert.are.equal('board', d.mode)
        assert.are.same({ 'release' }, kinds(d:step(s(0, { gov_in_veh = true }))))
    end)
end)

describe('Guard: cerco do governador e volta dos ocupantes', function()
    it('um lugar por segurança: motoristas nos lados de antes, ocupantes à frente e atrás', function()
        assert.are.equal(1, Guard.ring_of(1))
        assert.are.equal(2, Guard.ring_of(2))
        assert.are.equal(3, Guard.ring_of(1, 1))
        assert.are.equal(4, Guard.ring_of(1, 2))
        assert.are.equal(5, Guard.ring_of(2, 1))
        assert.are.equal(6, Guard.ring_of(2, 2))
        local seen = {}
        for i, r in ipairs(Guard.RING) do
            local key = r.x .. ':' .. r.y
            assert.is_nil(seen[key], 'lugar repetido no cerco: ' .. i)
            seen[key] = true
        end
        local p = Guard.follow_plan(false, 1, false, Guard.RIDER_RING)
        assert.are.same({ 'offset', Guard.RING[7].x, Guard.RING[7].y }, { p.mode, p.x, p.y })
        -- sem ring: os lados de antes
        local q = Guard.follow_plan(false, 2, false)
        assert.are.same({ -Guard.FOLLOW_OFFSET.x, Guard.FOLLOW_OFFSET.y }, { q.x, q.y })
    end)

    it('voltando ao carro: espera os ocupantes sentarem, no máximo CREW_WAIT_MS', function()
        local g = Guard.new(0, true)
        local function st(now, over)
            local x = { now = now, gov_present = true, gov_on_foot = false, guard_in_car = false, guard_on_foot = true, gov_dist_guard = 3.0 }
            for k, v in pairs(over or {}) do x[k] = v end
            return x
        end
        assert.are.same({ 'bodyguard' }, kinds(g:step(st(0)))) -- escolta renovada a pé
        assert.are.same({ 'enter' }, kinds(g:step(st(1000)))) -- o governador ficou num veículo
        assert.are.equal(Guard.S.ENTERING, g.state)
        assert.are.same({}, kinds(g:step(st(3000, { guard_in_car = true, guard_on_foot = false, crew_seated = false }))))
        assert.are.equal(Guard.S.ENTERING, g.state)
        assert.are.same({ 'escort' }, kinds(g:step(st(4000, { guard_in_car = true, guard_on_foot = false, crew_seated = true }))))
        -- ocupante que não senta: o carro segue depois do prazo
        local g2 = Guard.new(0, true)
        g2:step(st(0)); g2:step(st(1000))
        assert.are.same({}, kinds(g2:step(st(3000, { guard_in_car = true, guard_on_foot = false, crew_seated = false }))))
        local out = g2:step(st(3000 + Guard.CREW_WAIT_MS, { guard_in_car = true, guard_on_foot = false, crew_seated = false }))
        assert.are.same({ 'escort' }, kinds(out))
        -- e quem não sentou fica para trás (revisão do #129, R2: sai andando, não segura a próxima partida)
        assert.is_true(out[1].left_crew)
        -- todos sentados: ninguém fica para trás
        local g3 = Guard.new(0, true)
        g3:step(st(0)); g3:step(st(1000))
        assert.is_nil(g3:step(st(2000, { guard_in_car = true, guard_on_foot = false, crew_seated = true }))[1].left_crew)
    end)

    it('embarque: o cerco sai da frente do governador (revisão do #129, R1)', function()
        -- com o carro oficial esperando ou com ele perto: ninguém à frente (y <= 0), fora o da porta
        for ring = 1, 6 do
            local p = Guard.follow_plan(false, 1, false, ring, true)
            assert.is_true(p.y <= 0, 'lugar ' .. ring)
        end
        local front = Guard.follow_plan(false, 1, false, 4, false)
        assert.is_true(front.y > 0) -- fora do embarque, o cerco de sempre
        -- histerese: entra a 6 m (ou com a espera), sai só a mais de 9 m e sem a espera
        assert.is_true(Guard.boarding(false, true, 50.0))
        assert.is_true(Guard.boarding(false, false, 5.0))
        assert.is_false(Guard.boarding(false, false, 8.0))
        assert.is_true(Guard.boarding(true, false, 8.0))
        assert.is_false(Guard.boarding(true, false, 9.5))
        assert.is_false(Guard.boarding(true, false, nil))
    end)
end)

describe('Formation: parada em fila no meio-fio', function()
    local L = { x = 0.0, y = 0.0, z = 30.0 }

    it('lugar na fila ao longo da direção do carro oficial', function()
        assert.are.same({ 0.0, 24.0 }, { Formation.curb_slot('ahead', L, 0.0, 24.0).x, Formation.curb_slot('ahead', L, 0.0, 24.0).y })
        local behind = Formation.curb_slot('behind', L, 0.0, 12.0)
        assert.are.same({ 0.0, -12.0 }, { behind.x, behind.y })
    end)

    it('o lugar nunca fica atrás do carro (revisão do #129, B2): quem passou para onde está', function()
        -- o da frente parou 40 m à frente do oficial (lugar: 24 m): o lugar é onde ele está
        local beyond = Formation.curb_slot('ahead', L, 0.0, 24.0, { x = 0.5, y = 40.0 })
        assert.are.same({ 0.0, 40.0 }, { beyond.x, beyond.y })
        -- ainda antes do lugar: vai até o lugar
        local short = Formation.curb_slot('ahead', L, 0.0, 24.0, { x = 0.0, y = 10.0 })
        assert.are.equal(24.0, short.y)
        -- a SUV de trás parou a 7 m do oficial (lugar: 12 m atrás): fica onde está, sem dar ré
        local close = Formation.curb_slot('behind', L, 0.0, 12.0, { x = 0.0, y = -7.0 })
        assert.are.equal(-7.0, close.y)
        -- ao lado ou à frente do oficial (along > 0, rodada 2, R3): o lugar fica atrás dele, sem sobrepor
        local beside = Formation.curb_slot('behind', L, 0.0, 12.0, { x = 2.5, y = 3.0 })
        assert.are.equal(-Formation.CURB_BEHIND_MIN_M, beside.y)
        local touching = Formation.curb_slot('behind', L, 0.0, 12.0, { x = 0.0, y = -2.0 })
        assert.are.equal(-Formation.CURB_BEHIND_MIN_M, touching.y)
        -- ainda longe, atrás: vai até o lugar
        local far = Formation.curb_slot('behind', L, 0.0, 12.0, { x = 0.0, y = -30.0 })
        assert.are.equal(-12.0, far.y)
        -- oficial virado para leste (heading 270): "à frente" é +x
        local east = Formation.curb_slot('ahead', L, 270.0, 24.0, { x = 35.0, y = 0.0 })
        assert.is_true(math.abs(east.x - 35.0) < 0.01)
    end)

    it('mão dupla (revisão do #129, B1): o nó da mão contrária é girado; o encosto fica do lado do oficial', function()
        -- oficial para o norte (heading 0); o nó mais próximo é o da mão contrária (heading 180)
        local node = { x = -1.5, y = 24.0, z = 30.0, heading = 180.0 }
        local wrong = Park.curb_point(node) -- sem alinhar: 3 m à direita de quem vai para o sul = oeste
        assert.is_true(wrong.x < -4.0)
        local right = Park.curb_point(Park.aligned(node, 0.0))
        assert.is_true(math.abs(right.x - 1.5) < 0.01) -- à direita de quem vai para o norte (leste)
        assert.are.equal(0.0, right.heading)
        -- nó no mesmo sentido não muda; 89° ainda é o mesmo sentido
        assert.are.equal(10.0, Park.aligned({ x = 0, y = 0, z = 0, heading = 10.0 }, 0.0).heading)
        assert.are.equal(89.0, Park.aligned({ x = 0, y = 0, z = 0, heading = 89.0 }, 0.0).heading)
        assert.are.equal(1.0, Park.aligned({ x = 0, y = 0, z = 0, heading = 181.0 }, 0.0).heading)
        assert.are.equal(180.0, Park.heading_diff(350.0, 170.0))
        assert.is_true(Park.lateral(L, 0.0, { x = 3.0, y = 5.0 }) > 0)
        -- curb_plan recusa um ponto do outro lado da reta do oficial: fila dupla curta onde está
        local slot = { x = 0.0, y = 24.0, z = 30.0 }
        local other_side = { x = -4.5, y = 24.0, z = 30.0, heading = 0.0 }
        assert.are.same({ op = 'stop', hazard = true },
            Formation.curb_plan({ parked = true, slot = slot, curb = other_side, leader = L, heading = 0.0 }))
        local same_side = { x = 1.5, y = 24.0, z = 30.0, heading = 0.0 }
        assert.are.equal('park', Formation.curb_plan({ parked = true, slot = slot, curb = same_side, leader = L, heading = 0.0 }).op)
    end)

    it('o ponto final do encosto fica no lugar, não no nó (rodada 2, B1): nó 9 m antes não leva o carro para trás', function()
        -- oficial em (0,0) para o norte; SUV da frente parada em y = 20 (vão 12: o lugar é onde ela está)
        local me = { x = 0.0, y = 20.0, z = 30.0 }
        local slot = Formation.curb_slot('ahead', L, 0.0, 12.0, me)
        assert.are.equal(20.0, slot.y)
        -- o nó mais próximo está 9 m antes, no eixo da faixa, com o heading certo
        local node = { x = 0.0, y = 11.0, z = 30.0, heading = 0.0 }
        local curb = Park.curb_point(Park.aligned(node, 0.0))
        local plan = Formation.curb_plan({ parked = true, slot = slot, curb = curb, leader = L, heading = 0.0 })
        assert.are.equal('park', plan.op)
        assert.is_true(math.abs(plan.y - 20.0) < 0.01) -- nunca y = 11 (9 m atrás do carro)
        assert.is_true(math.abs(plan.x - 3.0) < 0.01)  -- e encostado: 3 m à direita
        -- o mesmo com a SUV de trás: parada em y = -20, nó 9 m depois (mais perto do oficial)
        local rme = { x = 0.0, y = -20.0, z = 30.0 }
        local rslot = Formation.curb_slot('behind', L, 0.0, 12.0, rme)
        assert.are.equal(-12.0, rslot.y) -- ainda atrás do lugar: vai até ele (para a frente)
        local rcurb = Park.curb_point(Park.aligned({ x = 0.0, y = -21.0, z = 30.0, heading = 180.0 }, 0.0))
        local rplan = Formation.curb_plan({ parked = true, slot = rslot, curb = rcurb, leader = L, heading = 0.0 })
        assert.is_true(math.abs(rplan.y + 12.0) < 0.01)
        assert.is_true(math.abs(rplan.x - 3.0) < 0.01)
        -- oficial para o leste (heading 270): o encosto é ao sul (direita de quem vai para +x)
        local eslot = Formation.curb_slot('ahead', L, 270.0, 12.0, { x = 20.0, y = 0.0 })
        local ecurb = Park.curb_point(Park.aligned({ x = 13.0, y = 0.0, z = 30.0, heading = 270.0 }, 270.0))
        local eplan = Formation.curb_plan({ parked = true, slot = eslot, curb = ecurb, leader = L, heading = 270.0 })
        assert.is_true(math.abs(eplan.x - 20.0) < 0.01)
        assert.is_true(math.abs(eplan.y + 3.0) < 0.01)
    end)

    it('fila dupla fora do cruzamento (revisão do #129, R6)', function()
        local J, P = RoadNode.FLAG_JUNCTION, 0
        local function n(y, flags) return { x = 0.0, y = y, z = 30.0, heading = 0.0, flags = flags } end
        -- no cruzamento: avança até o primeiro trecho sem a flag JUNCTION
        local clear = RoadNode.first_clear({ { along = 0, node = n(0, J) }, { along = 10, node = n(10, J | 2) }, { along = 20, node = n(20, P) } })
        assert.are.same({ 20, 20.0 }, { clear.along, clear.y })
        local plan = Formation.double_park_plan(clear, 0.0)
        assert.are.same({ 'park', 20.0, true }, { plan.op, plan.y, plan.hazard })
        -- fora do eixo da via (rodada 2, R1): 2 m à direita da direção do oficial
        assert.is_true(math.abs(plan.x - Formation.DOUBLE_PARK_RIGHT_M) < 0.01)
        -- nó da mão contrária: alinhado ao oficial, continua à direita dele
        local opp = Formation.double_park_plan({ x = 0.0, y = 20.0, z = 30.0, heading = 180.0, along = 20 }, 0.0)
        assert.is_true(math.abs(opp.x - Formation.DOUBLE_PARK_RIGHT_M) < 0.01)
        assert.are.equal(0.0, opp.heading)
        -- já num trecho reto: para onde está
        local here = RoadNode.first_clear({ { along = 0, node = n(0, P) }, { along = 10, node = n(10, P) } })
        assert.are.same({ op = 'stop', hazard = true }, Formation.double_park_plan(here))
        -- tudo cruzamento ou nó não carregado: para onde está
        assert.is_nil(RoadNode.first_clear({ { along = 0, node = n(0, J) }, { along = 10 } }))
        assert.are.same({ op = 'stop', hazard = true }, Formation.double_park_plan(nil))
    end)

    it('oficial encostado e nó de acostamento perto do lugar: encosta lá; senão fila dupla com pisca-alerta', function()
        local slot = { x = 0.0, y = 24.0, z = 30.0 }
        local park = Formation.curb_plan({ parked = true, slot = slot, curb = { x = 3.0, y = 25.0, z = 30.0, heading = 0.0 } })
        assert.are.same({ 'park', 3.0, 25.0 }, { park.op, park.x, park.y })
        assert.are.equal(Formation.CURB_SPEED, park.speed)
        assert.are.same({ op = 'stop', hazard = true }, Formation.curb_plan({ parked = true, slot = slot, curb = { x = 40.0, y = 24.0, z = 30.0 } }))
        assert.are.same({ op = 'stop', hazard = true }, Formation.curb_plan({ parked = true, slot = slot }))
        -- o oficial em fila dupla: os outros também, onde estão
        assert.are.same({ op = 'stop', hazard = true }, Formation.curb_plan({ parked = false, slot = slot, curb = { x = 1.0, y = 24.0, z = 30.0 } }))
    end)

    it('o segurança do carro oficial entra na formação: no lugar = sentado; não atrasa o ritmo', function()
        assert.is_true(Formation.in_place({ position = 'aboard', seated = true }))
        assert.is_false(Formation.in_place({ position = 'aboard', seated = false }))
        assert.are.equal('wait', Formation.depart({ { position = 'aboard', seated = false } }, 1000))
        assert.are.equal('go', Formation.depart({ { position = 'aboard', seated = true } }, 1000))
        assert.are.equal(0.0, Formation.lag({ position = 'aboard', seated = true }))
        assert.are.equal(20.0, Formation.leader_speed(20.0, { { position = 'aboard', seated = true } }))
    end)
end)

describe('payload: position aboard', function()
    local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000013'
    local LEADER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
    local OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000011'
    local function follow(over)
        local p = { citizen_id = CID, task_id = 't-1', leader_citizen_id = LEADER, follow_citizen_id = LEADER }
        for k, v in pairs(over or {}) do p[k] = v end
        return p
    end

    it('aceita aboard preso ao líder; recusa preso a outro carro', function()
        local p = assert(Payload.escort_follow(follow({ position = 'aboard', protect_citizenid = 'ABC12345' })))
        assert.are.equal('aboard', p.position)
        assert.are.equal('invalid_position', select(2, Payload.escort_follow(follow({ position = 'aboard', follow_citizen_id = OTHER }))))
    end)
end)

describe('Park.abandoned_target (R4: SUV deixada na faixa)', function()
    -- nó com heading 0 (sentido +y): o encosto fica 3 m à direita (+x)
    local curb = Park.curb_point({ x = 0.0, y = 0.0, z = 30.0, heading = 0.0 })

    it('na faixa e com o ponto livre: vai para o acostamento', function()
        local t = Park.abandoned_target({ x = 0.0, y = 1.0, z = 30.0 }, curb, { { x = 0.0, y = 40.0, z = 30.0 } })
        assert.is_table(t)
        assert.is_true(math.abs(t.x - 3.0) < 0.01)
        assert.are.equal(0.0, t.heading)
    end)

    it('já encostada: fica', function()
        local t, why = Park.abandoned_target({ x = 3.5, y = 0.5, z = 30.0 }, curb, {})
        assert.is_nil(t)
        assert.are.equal('at_curb', why)
    end)

    it('longe da via (pátio, calçada larga): não mexe', function()
        local t, why = Park.abandoned_target({ x = 20.0, y = 0.0, z = 30.0 }, curb, {})
        assert.is_nil(t)
        assert.are.equal('off_road', why)
    end)

    it('jogador colado no ponto: espera', function()
        local t, why = Park.abandoned_target({ x = 0.0, y = 0.0, z = 30.0 }, curb, { { x = 4.0, y = 1.0, z = 30.0 } })
        assert.is_nil(t)
        assert.are.equal('occupied', why)
    end)

    it('sem nó do cliente: tenta de novo depois', function()
        local t, why = Park.abandoned_target({ x = 0.0, y = 0.0, z = 30.0 }, nil, {})
        assert.is_nil(t)
        assert.are.equal('no_curb', why)
    end)
end)
