-- F2-09: direção, estacionar, espera, CARRYING, escada de stuck, rota bloqueada, carro inutilizado.
local Fsm = require 'modules.physical.fsm'
local Park = require 'modules.physical.park'
local Recovery = require 'modules.physical.recovery'
local Health = require 'modules.physical.health'
local Payload = require 'modules.physical.payload'
local Registry = require 'modules.physical.registry'
local S = Fsm.S

local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

describe('fsm: estacionar, esperar e levar', function()
    it('drive_to com passenger_citizenid -> CARRYING; sem -> DRIVING', function()
        assert.are.equal(S.CARRYING, Fsm.on_command(S.STOPPED, 'npc.drive_to', { passenger = true }).next_state)
        assert.are.equal(S.DRIVING, Fsm.on_command(S.STOPPED, 'npc.drive_to').next_state)
        -- depois de entrar na espera, o motor manda levar
        assert.are.equal(S.CARRYING, Fsm.on_command(S.WAITING, 'npc.drive_to', { passenger = true }).next_state)
    end)

    it('park: perto do destino -> PARKING -> arrived (STOPPED, pisca-alerta)', function()
        local p = Fsm.on_event(S.DRIVING, 'near_destination')
        assert.are.equal(S.PARKING, p.next)
        assert.are.equal(S.PARKING, Fsm.on_event(S.CARRYING, 'near_destination').next)
        local a = Fsm.on_event(S.PARKING, 'arrived', 'double_parked')
        assert.are.same({ S.STOPPED, 'arrived', 'double_parked', true }, { a.next, a.emit, a.detail, a.stop })
    end)

    it('wait_for_player: aceito em estados utilizáveis; entrar/timeout -> STOPPED', function()
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.PARKING, S.CARRYING, S.WAITING }) do
            local d = Fsm.on_command(st, 'npc.wait_for_player')
            assert.is_true(d.accept, st)
            assert.are.equal(S.WAITING, d.next_state)
        end
        assert.are.equal('not_materialized', Fsm.on_command(S.IDLE, 'npc.wait_for_player').detail)
        assert.are.equal('invalid_state', Fsm.on_command(S.FAILED, 'npc.wait_for_player').detail)
        assert.are.equal(S.STOPPED, Fsm.on_event(S.WAITING, 'player_entered').next)
        assert.are.equal(S.STOPPED, Fsm.on_event(S.WAITING, 'wait_timeout').next)
        -- eventos de espera fora de WAITING não mudam nada
        assert.are.equal(S.DRIVING, Fsm.on_event(S.DRIVING, 'player_entered').next)
    end)

    it('jogador cai em WAITING/CARRYING -> STOPPED + player_unreachable + failed player_dropped', function()
        for _, st in ipairs({ S.WAITING, S.CARRYING, S.PARKING }) do
            local r = Fsm.on_event(st, 'player_dropped')
            assert.are.same({ S.STOPPED, 'player_unreachable', 'dropped', 'player_dropped' },
                { r.next, r.emit, r.detail, r.fail }, st)
        end
    end)

    it('route_blocked e vehicle_disabled são terminais e reportados como stuck', function()
        for _, ev in ipairs({ 'route_blocked', 'vehicle_disabled' }) do
            for _, st in ipairs({ S.DRIVING, S.CARRYING, S.PARKING }) do
                local r = Fsm.on_event(st, ev)
                assert.are.same({ S.FAILED, 'stuck', ev, ev, true, true },
                    { r.next, r.emit, r.detail, r.fail, r.terminal, r.stop }, ev .. '/' .. st)
            end
            assert.are.equal(S.STOPPED, Fsm.on_event(S.STOPPED, ev).next) -- parado: não se aplica
        end
        assert.are.equal('invalid_state', Fsm.on_command(S.FAILED, 'npc.drive_to').detail)
    end)

    it('prazo em PARKING/CARRYING/WAITING -> STOPPED + failed deadline', function()
        for _, st in ipairs({ S.PARKING, S.CARRYING, S.WAITING }) do
            local r = Fsm.on_event(st, 'deadline')
            assert.are.same({ S.STOPPED, 'deadline' }, { r.next, r.fail }, st)
        end
    end)

    it('morte/destruição em qualquer estado utilizável -> FAILED terminal', function()
        for _, st in ipairs({ S.PARKING, S.WAITING, S.CARRYING }) do
            local r = Fsm.on_event(st, 'ped_dead')
            assert.are.equal(S.FAILED, r.next)
            assert.is_true(r.terminal)
        end
    end)
end)

describe('park (ponto de encosto e acompanhamento)', function()
    it('desloca 3 m para a direita do sentido do nó', function()
        local c = Park.curb_point({ x = 100, y = 100, z = 30, heading = 0 }) -- norte: direita = leste (+x)
        assert.is_true(math.abs(c.x - 103) < 1e-9 and math.abs(c.y - 100) < 1e-9)
        local w = Park.curb_point({ x = 100, y = 100, z = 30, heading = 90 }) -- oeste: direita = norte (+y)
        assert.is_true(math.abs(w.x - 100) < 1e-9 and math.abs(w.y - 103) < 1e-9)
        assert.is_nil(Park.curb_point({ x = 1e9, y = 0, z = 0 }))
        assert.is_nil(Park.curb_point('lixo'))
    end)

    it('estacionou: parado (< 0,5 m/s) por 2 s perto do ponto', function()
        local t = Park.new(0)
        assert.is_nil(t:observe(0, 0.1, 2))
        assert.is_nil(t:observe(1500, 0.1, 2))
        assert.is_nil(t:observe(1800, 3.0, 2))  -- andou: reinicia
        assert.is_nil(t:observe(2000, 0.1, 2))
        assert.are.equal('parked', t:observe(4000, 0.1, 2))
        assert.is_nil(t:observe(5000, 0.1, 2)) -- uma vez só
    end)

    it('parado longe do ponto não conta; 30 s -> timeout (double_parked)', function()
        local t = Park.new(0)
        assert.is_nil(t:observe(10000, 0.0, 20))
        assert.are.equal('timeout', t:observe(30000, 0.0, 20))
    end)
end)

describe('recovery (escada de stuck e rota bloqueada)', function()
    local A = { x = 0, y = 0, z = 0 }

    it('degraus: reapply, reverse, jump, give_up na mesma área', function()
        local r = Recovery.new()
        assert.are.same({ 'reapply', 1 }, { r:on_stuck(0, A) })
        assert.are.same({ 'reverse', 2 }, { r:on_stuck(20000, { x = 3, y = 0, z = 0 }) })
        assert.are.same({ 'jump', 3 }, { r:on_stuck(40000, A) })
        assert.are.same({ 'give_up', 4 }, { r:on_stuck(60000, A) })
    end)

    it('stuck longe da escada atual começa escada nova; reset_ladder também', function()
        local r = Recovery.new()
        r:on_stuck(0, A)
        assert.are.same({ 'reapply', 1 }, { r:on_stuck(10000, { x = 500, y = 0, z = 0 }) })
        r:reset_ladder()
        assert.are.same({ 'reapply', 1 }, { r:on_stuck(20000, { x = 500, y = 0, z = 0 }) })
    end)

    it('3 escadas na mesma área em 3 min -> route_blocked', function()
        local r = Recovery.new()
        r:on_stuck(0, A); r:reset_ladder()
        r:on_stuck(60000, { x = 10, y = 0, z = 0 }); r:reset_ladder()
        assert.are.equal('route_blocked', (r:on_stuck(120000, { x = 20, y = 0, z = 0 })))
        -- fora da janela não conta
        local r2 = Recovery.new()
        r2:on_stuck(0, A); r2:reset_ladder()
        r2:on_stuck(60000, A); r2:reset_ladder()
        assert.are.equal('reapply', (r2:on_stuck(300000, A)))
    end)

    it('sonda perto do destino: 3 falhas seguidas -> route_blocked; sucesso zera', function()
        local r = Recovery.new()
        assert.is_nil(r:on_route_probe(false, 0, 200))
        assert.is_nil(r:on_route_probe(true, 0, 200))
        assert.is_nil(r:on_route_probe(false, 0, 200))
        assert.is_nil(r:on_route_probe(false, 0, 200))
        assert.are.equal('route_blocked', r:on_route_probe(false, 0, 200))
    end)

    it('viagem longa: sonda respondendo 100000 (sem rota) com progresso NUNCA vira route_blocked', function()
        -- travessia da cidade: destino a 3 km, sonda a cada 10 s falhando por nós não carregados
        local r = Recovery.new()
        for i = 1, 60 do
            assert.is_nil(r:on_route_probe(false, i * 10000, 3000 - i * 40), 'sonda ' .. i)
        end
    end)

    it('sonda falhando durante uma escada de stuck recente conta (sem progresso)', function()
        local r = Recovery.new()
        r:on_stuck(0, A) -- recover:1, longe do destino
        assert.is_nil(r:on_route_probe(false, 10000, 3000))
        assert.is_nil(r:on_route_probe(false, 20000, 3000))
        assert.are.equal('route_blocked', r:on_route_probe(false, 30000, 3000))
        -- escada antiga (> 60 s sem novo stuck) não conta mais
        local r2 = Recovery.new()
        r2:on_stuck(0, A)
        for i = 1, 5 do assert.is_nil(r2:on_route_probe(false, 61000 + i * 10000, 3000)) end
    end)

    it('teto de saltos por comando: depois de 3, o degrau 3 vira give_up; novo comando zera', function()
        local r = Recovery.new()
        for _ = 1, 3 do
            r:on_stuck(0, A); r:on_stuck(0, A)
            assert.are.equal('jump', (r:on_stuck(0, A)))
            r:jumped(); r:reset_ladder()
        end
        r:on_stuck(0, A); r:on_stuck(0, A)
        assert.are.equal('give_up', (r:on_stuck(0, A)))
        r:reset_drive()
        r:on_stuck(0, A); r:on_stuck(0, A)
        assert.are.equal('jump', (r:on_stuck(0, A)))
    end)

    it('salto: só 40–80 m, dentro do mapa e em direção ao destino', function()
        local r = Recovery.new()
        local dest = { x = 0, y = 1000, z = 0 }
        local ok = r:validate_jump(A, { x = 0, y = 60, z = 0, heading = 370 }, dest)
        assert.are.same({ x = 0.0, y = 60.0, z = 0.0, heading = 10.0 }, ok)
        assert.are.same({ nil, 'distancia' }, { r:validate_jump(A, { x = 0, y = 10, z = 0 }, dest) })
        assert.are.same({ nil, 'distancia' }, { r:validate_jump(A, { x = 0, y = 500, z = 0 }, dest) })
        assert.are.same({ nil, 'para_tras' }, { r:validate_jump(A, { x = 0, y = -60, z = 0 }, dest) })
        assert.are.same({ nil, 'coords' }, { r:validate_jump(A, { x = 1e9, y = 0, z = 0 }, dest) })
        assert.are.same({ nil, 'coords' }, { r:validate_jump(A, nil, dest) })
    end)
end)

describe('health: carro inutilizado e sonda do dono', function()
    local function sample(over)
        local s = { now_ms = 0, ped_exists = true, has_vehicle = true, veh_exists = true, ped_health = 200,
            engine_health = 1000, ped_in_driver = true, owner = 1, active = true }
        for k, v in pairs(over or {}) do s[k] = v end
        return s
    end

    it('motor < 100 sem progresso por 30 s -> vehicle_disabled (e não stuck aos 20 s)', function()
        local h = Health.new(nil, 0)
        h:start_drive(0)
        h:observe(sample({ now_ms = 0, dist_to_dest = 300, speed = 0, engine_health = 50 }))
        assert.are.same({}, h:observe(sample({ now_ms = 25000, dist_to_dest = 299, speed = 0, engine_health = 50 })))
        assert.are.same({ { state = 'vehicle_disabled' } },
            h:observe(sample({ now_ms = 30000, dist_to_dest = 299, speed = 0, engine_health = 50 })))
    end)

    it('2 pneus estourados também contam como inutilizado', function()
        local h = Health.new(nil, 0)
        h:start_drive(0)
        h:observe(sample({ now_ms = 0, dist_to_dest = 300, speed = 0, tyres_burst = 2 }))
        assert.are.same({ { state = 'vehicle_disabled' } },
            h:observe(sample({ now_ms = 30000, dist_to_dest = 300, speed = 0, tyres_burst = 2 })))
    end)

    it('sonda IsPedDeadOrDying do dono -> ped_dead', function()
        assert.are.same({ { state = 'ped_dead' } }, Health.new(nil, 0):observe(sample({ owner_reports_dead = true })))
    end)

    it('start_drive rearma o stuck depois de um degrau da escada', function()
        local h = Health.new(nil, 0)
        h:start_drive(0)
        h:observe(sample({ now_ms = 0, dist_to_dest = 100, speed = 0 }))
        assert.are.same({ { state = 'stuck' } }, h:observe(sample({ now_ms = 20000, dist_to_dest = 100, speed = 0 })))
        h:start_drive(21000)
        h:observe(sample({ now_ms = 21000, dist_to_dest = 100, speed = 0 }))
        assert.are.same({ { state = 'stuck' } }, h:observe(sample({ now_ms = 41000, dist_to_dest = 100, speed = 0 })))
    end)
end)

describe('payload npc.wait_for_player', function()
    local function p(over)
        local t = { citizen_id = CID, task_id = 't', citizenid = 'ABC123', timeout_s = 60 }
        for k, v in pairs(over or {}) do t[k] = v end
        return t
    end

    it('válido, com seats padrão [1,2,0]', function()
        local w = assert(Payload.wait_for_player(p()))
        assert.are.same({ 1, 2, 0 }, w.seats)
        assert.are.equal(60.0, w.timeout_s)
    end)

    it('recusa banco do motorista, seats inválidos, timeout e citizenid inválidos', function()
        assert.is_nil((Payload.wait_for_player(p({ seats = { -1 } }))))
        assert.is_nil((Payload.wait_for_player(p({ seats = { 1.5 } }))))
        assert.is_nil((Payload.wait_for_player(p({ seats = {} }))))
        assert.is_nil((Payload.wait_for_player(p({ timeout_s = 0 }))))
        assert.is_nil((Payload.wait_for_player(p({ timeout_s = 9999 }))))
        assert.is_nil((Payload.wait_for_player(p({ citizenid = 'a b' }))))
        assert.are.same({ 0 }, assert(Payload.wait_for_player(p({ seats = { 0 } }))).seats)
    end)
end)

describe('reinício: limpeza só do que está no registro do servidor', function()
    local items = {
        [CID] = { task_id = 't', ped_net = 101, veh_net = 102 },
    }

    it('apaga só entidades cuja marca E net id estão no registro', function()
        local del, ignored = Registry.cleanup_plan({
            { ent = 1, cid = CID, net = 101 }, -- nosso ped
            { ent = 2, cid = CID, net = 102 }, -- nosso carro
        }, items)
        assert.are.same({ 1, 2 }, del)
        assert.are.equal(0, ignored)
    end)

    it('marca maliciosa (carro de outro jogador marcado por um cliente) é ignorada, não apagada', function()
        local del, ignored = Registry.cleanup_plan({
            { ent = 7, cid = CID, net = 555 },                                    -- cid conhecido, net id não bate
            { ent = 8, cid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', net = 101 }, -- cid fora do registro
            { ent = 9, cid = 12345, net = 101 },                                  -- marca lixo
            { ent = 10, cid = CID, net = nil },
        }, items)
        assert.are.same({}, del)
        assert.are.equal(4, ignored)
    end)

    it('registro vazio: nada é apagado', function()
        local del, ignored = Registry.cleanup_plan({ { ent = 1, cid = CID, net = 101 } }, {})
        assert.are.same({}, del)
        assert.are.equal(1, ignored)
    end)
end)

describe('registro: entity_lost esquece o net id', function()
    it('clear_net remove só o campo pedido e persiste', function()
        local data = {}
        local store = { get = function(k) return data[k] end, set = function(k, v) data[k] = v end }
        local reg = Registry.new({ store = store })
        reg:put(CID, { task_id = 't', ped_net = 101, veh_net = 102 })
        reg:clear_net(CID, 'veh_net')
        local again = Registry.new({ store = store })
        assert.is_nil(again:get(CID).veh_net)
        assert.are.equal(101, again:get(CID).ped_net)
        -- a entidade que reaproveitar o net id 102 não é apagada no start
        local del, ignored = Registry.cleanup_plan({ { ent = 5, cid = CID, net = 102 } }, again:drain())
        assert.are.same({}, del)
        assert.are.equal(1, ignored)
    end)
end)
