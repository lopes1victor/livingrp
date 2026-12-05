-- Máquina de estados física por citizen_id (ADR 0002 §3.7, versão do main).
-- Lógica pura: o orquestrador (server/physical) consulta a FSM e executa os efeitos.
--
-- Invariantes:
--  * TODO comando recebe exatamente um resultado. Comando que não faz sentido no estado atual
--    vira rejected (`not_materialized` em IDLE, `invalid_state` nos demais); nunca é ignorado.
--  * No máximo um comando físico ativo por cidadão: comando ACEITO encerra o anterior com
--    failed "superseded" (o orquestrador faz isso quando `supersede = true`).
--  * npc.dematerialize vale em qualquer estado (inclusive FAILED, para não sobrar zumbi);
--    sem entidade responde ok {detail:"already_gone"} na hora.
--  * FAILED (ped morto, carro destruído/inutilizado, stuck definitivo, rota bloqueada) só aceita
--    npc.dematerialize: depois de disconnect/prazo continua FAILED (nunca volta a dirigir sem
--    rematerializar).
--  * GONE ≡ IDLE: depois de apagar, aceita npc.materialize de novo.
--  * SPAWNING e DESPAWNING também reagem a destruição/morte/prazo.
local M = {}

local S = {
    IDLE = 'idle',             -- nada no GTA
    SPAWNING = 'spawning',     -- procurando ponto escondido / criando entidades
    STOPPED = 'stopped',       -- entidade viva, parada
    DRIVING = 'driving',       -- dirigindo (sem passageiro do Living World)
    PARKING = 'parking',       -- chegou perto do destino e está encostando (park = true)
    WAITING = 'waiting',       -- parado, destrancado, esperando o jogador entrar
    CARRYING = 'carrying',     -- dirigindo com passenger_citizenid a bordo
    ESCORTING = 'escorting',   -- seguindo outro carro em comboio (npc.escort_follow, extensão escort)
    PATROLLING = 'patrolling', -- viatura rodando a rota da patrulha (npc.patrol, extensão patrol)
    STOPPING = 'stopping',     -- abordagem: indo até o alvo, descendo, a pé (npc.stop_target, extensão patrol)
    CONFRONTING = 'confronting', -- briga no mundo, a pé (npc.confront, capacidade confront; ADR 0013 §7)
    DESPAWNING = 'despawning', -- esperando ficar escondida para apagar
    FAILED = 'failed',         -- entidade viva mas inutilizada: só dematerialize
}
M.S = S

local HAS_ENTITY = {
    stopped = true, driving = true, parking = true, waiting = true, carrying = true, escorting = true,
    patrolling = true, stopping = true, confronting = true,
    despawning = true, failed = true,
}
-- Estados em que a entidade está viva e utilizável (aceita novos comandos de direção/espera).
-- A briga (confronting) é a pé: utilizável, mas sem tarefa de direção (fora de MOVING).
local USABLE = {
    stopped = true, driving = true, parking = true, waiting = true, carrying = true, escorting = true,
    patrolling = true, stopping = true, confronting = true,
}
-- Estados com tarefa de direção ativa (escolta, patrulha e abordagem também: param na morte e no prazo).
local MOVING = {
    driving = true, parking = true, carrying = true, escorting = true, patrolling = true, stopping = true,
}

---O estado tem entidade (possivelmente) no mundo?
function M.has_entity(state)
    return HAS_ENTITY[state] == true
end

---O estado tem tarefa de direção ativa?
function M.is_moving(state)
    return MOVING[state] == true
end

local function reject(detail) return { accept = false, status = 'rejected', detail = detail } end
local function accept(next_state, extra)
    local d = { accept = true, next_state = next_state, supersede = true }
    for k, v in pairs(extra or {}) do d[k] = v end
    return d
end

local function not_usable(state)
    if state == S.IDLE then return reject('not_materialized') end
    return reject('invalid_state')
end

local COMMANDS = {
    ['npc.materialize'] = function(state)
        -- em SPAWNING, o novo materialize substitui a busca em curso
        if state == S.IDLE or state == S.SPAWNING then return accept(S.SPAWNING) end
        return reject('invalid_state')
    end,
    ['npc.drive_to'] = function(state, opts)
        if not USABLE[state] then return not_usable(state) end
        return accept((opts and opts.passenger) and S.CARRYING or S.DRIVING)
    end,
    ['npc.wait_for_player'] = function(state)
        if not USABLE[state] then return not_usable(state) end
        return accept(S.WAITING)
    end,
    -- extensão escort: seguir outro carro em comboio (o orquestrador confere líder e veículo próprio)
    ['npc.escort_follow'] = function(state)
        if not USABLE[state] then return not_usable(state) end
        return accept(S.ESCORTING)
    end,
    -- extensão patrol (polícia física): o orquestrador confere veículo próprio e, na abordagem, o alvo
    ['npc.patrol'] = function(state)
        if not USABLE[state] then return not_usable(state) end
        return accept(S.PATROLLING)
    end,
    ['npc.stop_target'] = function(state)
        if not USABLE[state] then return not_usable(state) end
        return accept(S.STOPPING)
    end,
    -- capacidade confront: o orquestrador confere NPC a pé, alvo online e distância (in_vehicle,
    -- target_not_found, too_far) antes de aceitar
    ['npc.confront'] = function(state)
        if not USABLE[state] then return not_usable(state) end
        return accept(S.CONFRONTING)
    end,
    ['npc.dematerialize'] = function(state)
        if state == S.IDLE or state == S.SPAWNING then
            -- nada no mundo (a materialização em curso, se houver, é encerrada e limpa o que criou)
            return accept(S.IDLE, { immediate_ok = 'already_gone' })
        end
        return accept(S.DESPAWNING)
    end,
}

---Decide o que fazer com um comando físico no estado atual.
---@param state string
---@param cmd_type string
---@param opts? { passenger?: boolean } npc.drive_to com passenger_citizenid -> CARRYING
---@return { accept: boolean, next_state?: string, supersede?: boolean, immediate_ok?: string, status?: string, detail?: string }
function M.on_command(state, cmd_type, opts)
    state = state or S.IDLE
    local f = COMMANDS[cmd_type]
    if not f then return reject(state == S.IDLE and 'not_materialized' or 'invalid_state') end
    return f(state, opts)
end

-- Morte do ped / destruição do carro.
local function fatal(emit_state, fail_detail)
    return function(state, detail)
        if state == S.DESPAWNING then
            -- já está saindo: informa; a desmaterialização segue (esperando ficar escondido)
            return { next = S.DESPAWNING, emit = emit_state, detail = detail, broken = true, terminal = true }
        end
        if state == S.SPAWNING then
            return { next = S.IDLE, fail = 'spawn_error' } -- a criação (cancelada) apaga o que fez
        end
        if not HAS_ENTITY[state] then return { next = state } end
        return { next = S.FAILED, emit = emit_state, detail = detail, fail = fail_detail, broken = true, terminal = true,
            stop = MOVING[state] }
    end
end

-- Falha definitiva de direção (fim da escada de stuck, rota bloqueada, carro inutilizado):
-- reportada como `stuck` com detail; o carro fica parado e terminal.
local function drive_failure(fail_detail, emit_detail)
    return function(state)
        if not MOVING[state] then return { next = state } end
        return { next = S.FAILED, emit = 'stuck', detail = emit_detail, fail = fail_detail, stop = true, terminal = true }
    end
end

local EVENTS = {
    spawned = function(state)
        if state ~= S.SPAWNING then return { next = state } end
        return { next = S.STOPPED, emit = 'materialized' }
    end,
    spawn_failed = function(state)
        if state ~= S.SPAWNING then return { next = state } end
        return { next = S.IDLE }
    end,
    -- perto do destino com park = true: começa a encostar (o resultado só sai ao estacionar)
    near_destination = function(state)
        if state ~= S.DRIVING and state ~= S.CARRYING then return { next = state } end
        return { next = S.PARKING }
    end,
    -- chegou (sem estacionar) / estacionou / desistiu de estacionar (double_parked)
    arrived = function(state, detail)
        if not MOVING[state] then return { next = state } end
        return { next = S.STOPPED, emit = 'arrived', detail = detail, stop = true }
    end,
    -- fim do comboio (líder sumiu, perdido, prazo da escolta): para onde está, sem emitir nada
    escort_ended = function(state)
        if state ~= S.ESCORTING then return { next = state } end
        return { next = S.STOPPED, stop = true }
    end,
    -- fim da patrulha (prazo da volta) ou da abordagem (desfecho): parado, sem emitir. Com o
    -- policial a pé (detail 'on_foot') não há carro para frear.
    police_done = function(state, detail)
        if state ~= S.PATROLLING and state ~= S.STOPPING then return { next = state } end
        return { next = S.STOPPED, stop = detail ~= 'on_foot' }
    end,
    -- fim de um degrau da briga (qualquer desfecho): parado, a pé, sem emitir (o resultado leva o desfecho)
    confront_done = function(state)
        if state ~= S.CONFRONTING then return { next = state } end
        return { next = S.STOPPED }
    end,
    deleted = function(_, detail)
        return { next = S.IDLE, emit = 'dematerialized', detail = detail }
    end,
    -- espera: o evento player_entered_vehicle sai do monitor de ocupantes (não duplicar aqui)
    player_entered = function(state)
        if state ~= S.WAITING then return { next = state } end
        return { next = S.STOPPED }
    end,
    wait_timeout = function(state)
        if state ~= S.WAITING then return { next = state } end
        return { next = S.STOPPED }
    end,
    ped_dead = fatal('ped_dead', 'ped_dead'),
    vehicle_destroyed = fatal('vehicle_destroyed', 'vehicle_destroyed'),
    stuck = drive_failure('stuck', nil),
    route_blocked = drive_failure('route_blocked', 'route_blocked'),
    vehicle_disabled = drive_failure('vehicle_disabled', 'vehicle_disabled'),
    player_dropped = function(state)
        if USABLE[state] then
            return { next = S.STOPPED, emit = 'player_unreachable', detail = 'dropped', fail = 'player_dropped',
                stop = MOVING[state] }
        end
        -- sem zumbi: volta a IDLE (o orquestrador libera a entrada e a capacidade)
        if state == S.SPAWNING then return { next = S.IDLE, fail = 'player_unreachable' } end
        if state == S.FAILED then
            return { next = S.FAILED, emit = 'player_unreachable', detail = 'dropped', fail = 'player_dropped' }
        end
        return { next = state }
    end,
    left_relevance = function(state)
        if not HAS_ENTITY[state] then return { next = state } end
        return { next = state, emit = 'left_relevance' }
    end,
    safety_ttl = function(state)
        if state == S.STOPPED or state == S.FAILED then return { next = S.DESPAWNING, internal_despawn = true } end
        return { next = state }
    end,
    ---@param ctx { broken?: boolean, terminal?: boolean }
    deadline = function(state, _, ctx)
        if USABLE[state] then return { next = S.STOPPED, fail = 'deadline', stop = MOVING[state] } end
        if state == S.DESPAWNING then
            -- desistiu de esperar ficar escondido: entidade continua (motor pode mandar de novo;
            -- o safety TTL limpa se esquecerem). Terminal continua FAILED.
            return { next = M.after_despawn_abort(ctx), fail = 'deadline' }
        end
        if state == S.SPAWNING then return { next = S.IDLE, fail = 'deadline' } end
        return { next = state, fail = 'deadline' }
    end,
}

---Estado depois de uma desmaterialização que NÃO apagou (prazo, passenger_aboard).
---Entidade terminal ou quebrada continua FAILED: só um dematerialize bem-sucedido seguido de
---novo materialize a faz dirigir de novo.
---@param ctx? { broken?: boolean, terminal?: boolean }
---@return string
function M.after_despawn_abort(ctx)
    if ctx and (ctx.terminal or ctx.broken) then return S.FAILED end
    return S.STOPPED
end

---Aplica um evento interno.
---@param state string
---@param event string
---@param detail? string
---@param ctx? { broken?: boolean, terminal?: boolean }
---@return { next: string, emit?: string, detail?: string, fail?: string, broken?: boolean, terminal?: boolean, stop?: boolean, internal_despawn?: boolean }
function M.on_event(state, event, detail, ctx)
    local f = EVENTS[event]
    if not f then return { next = state } end
    return f(state or S.IDLE, detail, ctx)
end

return M
