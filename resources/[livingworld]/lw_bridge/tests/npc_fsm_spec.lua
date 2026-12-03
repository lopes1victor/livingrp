local Fsm = require 'modules.physical.fsm'
local S = Fsm.S

describe('fsm física: comandos', function()
    it('materialize: aceito em IDLE e SPAWNING; em estado vivo -> rejected invalid_state', function()
        assert.are.equal(S.SPAWNING, Fsm.on_command(S.IDLE, 'npc.materialize').next_state)
        local again = Fsm.on_command(S.SPAWNING, 'npc.materialize')
        assert.is_true(again.accept)
        assert.is_true(again.supersede)
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.DESPAWNING, S.FAILED }) do
            local d = Fsm.on_command(st, 'npc.materialize')
            assert.is_false(d.accept)
            assert.are.equal('rejected', d.status)
            assert.are.equal('invalid_state', d.detail)
        end
    end)

    it('drive_to em IDLE (ex.: após bridge_restart) -> rejected not_materialized', function()
        local d = Fsm.on_command(S.IDLE, 'npc.drive_to')
        assert.are.same({ false, 'rejected', 'not_materialized' }, { d.accept, d.status, d.detail })
    end)

    it('drive_to durante DRIVING substitui (superseded) e segue dirigindo', function()
        local d = Fsm.on_command(S.DRIVING, 'npc.drive_to')
        assert.is_true(d.accept)
        assert.is_true(d.supersede)
        assert.are.equal(S.DRIVING, d.next_state)
    end)

    it('FAILED só aceita dematerialize (drive_to -> invalid_state)', function()
        assert.are.equal('invalid_state', Fsm.on_command(S.FAILED, 'npc.drive_to').detail)
        assert.are.equal(S.DESPAWNING, Fsm.on_command(S.FAILED, 'npc.dematerialize').next_state)
    end)

    it('dematerialize sem entidade -> ok already_gone (inclusive encerrando um SPAWNING)', function()
        for _, st in ipairs({ S.IDLE, S.SPAWNING }) do
            local d = Fsm.on_command(st, 'npc.dematerialize')
            assert.is_true(d.accept)
            assert.are.equal('already_gone', d.immediate_ok)
            assert.are.equal(S.IDLE, d.next_state)
        end
    end)

    it('dematerialize vale em qualquer estado com entidade', function()
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.DESPAWNING, S.FAILED }) do
            assert.are.equal(S.DESPAWNING, Fsm.on_command(st, 'npc.dematerialize').next_state)
        end
    end)

    it('tipo físico desconhecido nunca fica sem resultado', function()
        assert.are.equal('rejected', Fsm.on_command(S.IDLE, 'npc.wait_for_player').status)
        assert.are.equal('invalid_state', Fsm.on_command(S.STOPPED, 'npc.qualquer').detail)
    end)
end)

describe('fsm física: eventos', function()
    it('spawn ok -> STOPPED + materialized; falha -> IDLE; depois de apagar volta a IDLE', function()
        local r = Fsm.on_event(S.SPAWNING, 'spawned')
        assert.are.same({ S.STOPPED, 'materialized' }, { r.next, r.emit })
        assert.are.equal(S.IDLE, Fsm.on_event(S.SPAWNING, 'spawn_failed').next)
        local g = Fsm.on_event(S.DESPAWNING, 'deleted', 'forced')
        assert.are.same({ S.IDLE, 'dematerialized', 'forced' }, { g.next, g.emit, g.detail })
        assert.are.equal(S.SPAWNING, Fsm.on_command(g.next, 'npc.materialize').next_state)
    end)

    it('ped morto / carro destruído -> FAILED e falha o comando ativo', function()
        local r = Fsm.on_event(S.DRIVING, 'vehicle_destroyed', 'entity_lost')
        assert.are.same({ S.FAILED, 'vehicle_destroyed', 'entity_lost', 'vehicle_destroyed' },
            { r.next, r.emit, r.detail, r.fail })
        assert.are.equal(S.FAILED, Fsm.on_event(S.STOPPED, 'ped_dead').next)
    end)

    it('FAILED continua FAILED depois de disconnect ou prazo (nunca volta a dirigir)', function()
        local r = Fsm.on_event(S.FAILED, 'player_dropped')
        assert.are.equal(S.FAILED, r.next)
        assert.are.equal('player_dropped', r.fail)
        assert.are.equal(S.FAILED, Fsm.on_event(S.FAILED, 'deadline').next)
        assert.are.equal('invalid_state', Fsm.on_command(S.FAILED, 'npc.drive_to').detail)
    end)

    it('SPAWNING reage a morte/destruição e prazo (falha o materialize)', function()
        local r = Fsm.on_event(S.SPAWNING, 'ped_dead')
        assert.are.equal('spawn_error', r.fail)
        assert.are.equal('deadline', Fsm.on_event(S.SPAWNING, 'deadline').fail)
        assert.are.equal('player_unreachable', Fsm.on_event(S.SPAWNING, 'player_dropped').fail)
    end)

    it('DESPAWNING reage a destruição (marca quebrado; continua esperando ficar escondido) e a prazo', function()
        local r = Fsm.on_event(S.DESPAWNING, 'vehicle_destroyed')
        assert.are.equal(S.DESPAWNING, r.next)
        assert.is_true(r.broken)
        assert.is_true(r.terminal)
        assert.is_nil(r.delete_now) -- F2-09: carro quebrado não some à vista
        assert.is_nil(r.fail)
        assert.are.equal('vehicle_destroyed', r.emit)
        local d = Fsm.on_event(S.DESPAWNING, 'deadline')
        assert.are.same({ S.STOPPED, 'deadline' }, { d.next, d.fail })
        assert.are.equal(S.FAILED, Fsm.on_event(S.DESPAWNING, 'deadline', nil, { broken = true }).next)
    end)

    it('stuck (sem escada nesta versão) -> FAILED + stop; jogador caiu -> STOPPED + player_unreachable', function()
        local r = Fsm.on_event(S.DRIVING, 'stuck')
        assert.are.same({ S.FAILED, 'stuck', 'stuck', true }, { r.next, r.emit, r.fail, r.stop })
        local p = Fsm.on_event(S.DRIVING, 'player_dropped')
        assert.are.same({ S.STOPPED, 'player_unreachable', 'dropped', 'player_dropped' }, { p.next, p.emit, p.detail, p.fail })
    end)

    it('left_relevance só informa; safety_ttl inicia despawn interno', function()
        local r = Fsm.on_event(S.STOPPED, 'left_relevance')
        assert.are.same({ S.STOPPED, 'left_relevance' }, { r.next, r.emit })
        assert.is_true(Fsm.on_event(S.FAILED, 'safety_ttl').internal_despawn)
        assert.is_nil(Fsm.on_event(S.DRIVING, 'safety_ttl').internal_despawn)
    end)

    it('evento desconhecido não muda nada', function()
        assert.are.equal(S.DRIVING, Fsm.on_event(S.DRIVING, 'chuva').next)
    end)
end)

describe('fsm física: invariante "exatamente um resultado por comando"', function()
    -- Simula o orquestrador: comandos aleatórios + eventos aleatórios; conta resultados por id.
    local CMDS = { 'npc.materialize', 'npc.drive_to', 'npc.dematerialize', 'npc.wait_for_player' }
    local EVENTS = { 'spawned', 'spawn_failed', 'arrived', 'deleted', 'ped_dead', 'vehicle_destroyed',
        'stuck', 'player_dropped', 'left_relevance', 'safety_ttl', 'deadline',
        'near_destination', 'player_entered', 'wait_timeout', 'route_blocked', 'vehicle_disabled' }
    -- evento que conclui com ok o comando ativo de cada tipo
    local OK_ON = { spawned = 'npc.materialize', arrived = 'npc.drive_to', deleted = 'npc.dematerialize',
        player_entered = 'npc.wait_for_player', wait_timeout = 'npc.wait_for_player' }

    it('vale para 300 sequências aleatórias', function()
        math.randomseed(42)
        for _ = 1, 300 do
            local state, active, results, n = S.IDLE, nil, {}, 0
            local function report(id) results[id] = (results[id] or 0) + 1 end
            for _ = 1, 40 do
                if math.random() < 0.5 then
                    n = n + 1
                    local id, t = n, CMDS[math.random(#CMDS)]
                    local d = Fsm.on_command(state, t)
                    if not d.accept then
                        report(id)
                    else
                        if active then report(active.id); active = nil end -- superseded
                        state = d.next_state
                        if d.immediate_ok then report(id) else active = { id = id, type = t } end
                    end
                else
                    local ev = EVENTS[math.random(#EVENTS)]
                    local r = Fsm.on_event(state, ev)
                    state = r.next
                    if r.fail and active then report(active.id); active = nil end
                    if active and OK_ON[ev] == active.type and not r.fail then
                        report(active.id); active = nil
                    end
                end
            end
            if active then report(active.id) end
            for id = 1, n do
                assert.are.equal(1, results[id], 'comando ' .. id .. ' sem exatamente um resultado')
            end
        end
    end)
end)

describe('fsm física: correções da revisão do PR #11', function()
    it('B3: falha em SPAWNING (jogador caiu, prazo, morte) volta a IDLE — sem entrada zumbi', function()
        for _, ev in ipairs({ 'player_dropped', 'deadline', 'ped_dead', 'vehicle_destroyed' }) do
            local r = Fsm.on_event(S.SPAWNING, ev)
            assert.are.equal(S.IDLE, r.next, ev)
            assert.is_not_nil(r.fail, ev) -- o materialize em curso recebe resultado
        end
        assert.are.equal('player_unreachable', Fsm.on_event(S.SPAWNING, 'player_dropped').fail)
    end)

    it('B4: stuck é terminal — stuck → dematerialize → prazo → drive_to = rejected invalid_state', function()
        local r = Fsm.on_event(S.DRIVING, 'stuck')
        assert.is_true(r.terminal)
        local ctx = { terminal = true, broken = r.broken }
        local d = Fsm.on_command(r.next, 'npc.dematerialize')
        assert.are.equal(S.DESPAWNING, d.next_state)
        local dl = Fsm.on_event(S.DESPAWNING, 'deadline', nil, ctx)
        assert.are.equal(S.FAILED, dl.next)
        assert.are.equal('deadline', dl.fail)
        local again = Fsm.on_command(dl.next, 'npc.drive_to')
        assert.are.same({ false, 'invalid_state' }, { again.accept, again.detail })
    end)

    it('B4: passenger_aboard (desistência sem apagar) mantém terminal em FAILED', function()
        assert.are.equal(S.FAILED, Fsm.after_despawn_abort({ terminal = true }))
        assert.are.equal(S.FAILED, Fsm.after_despawn_abort({ broken = true }))
        assert.are.equal(S.STOPPED, Fsm.after_despawn_abort({}))
        assert.are.equal(S.STOPPED, Fsm.after_despawn_abort(nil))
    end)

    it('ped morto/carro destruído também são terminais; só rematerializar volta a dirigir', function()
        assert.is_true(Fsm.on_event(S.STOPPED, 'ped_dead').terminal)
        assert.is_true(Fsm.on_event(S.DESPAWNING, 'vehicle_destroyed').terminal)
        -- dematerialize bem-sucedido (deleted) -> IDLE -> materialize aceito de novo
        local g = Fsm.on_event(S.DESPAWNING, 'deleted')
        assert.are.equal(S.SPAWNING, Fsm.on_command(g.next, 'npc.materialize').next_state)
    end)
end)
