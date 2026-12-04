-- Reconhecimento do governador na rua (capacidade recognition): lógica pura, servidor (pergunta ao motor
-- com as coordenadas que ele lê, espera por jogador e para todos, legenda segura) e cliente (pedestre
-- ambiente a até 8 m, aviso a cada 10 s, reação pela API de expressividade e legenda).
local Recognition = require 'modules.talk.recognition'

local function cand(over)
    local c = { alive = true, human = true, mission = false, in_vehicle = false, player = false, busy = false, los = true, dist = 5.0 }
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

describe('reconhecimento: lógica pura', function()
    it('pedestre serve só vivo, humano, ambiente, a pé, livre, à vista e a até 8 m', function()
        assert.is_true(Recognition.eligible(cand()))
        assert.is_true(Recognition.eligible(cand({ dist = 8.0 })))
        for _, over in ipairs({
            { alive = false }, { human = false }, { mission = true }, { in_vehicle = true }, { player = true },
            { busy = true }, { los = false }, { dist = 8.01 }, { dist = 'x' },
        }) do
            assert.is_false(Recognition.eligible(cand(over)))
        end
        assert.is_false(Recognition.eligible(nil))
    end)

    it('pick: o mais perto dos que servem', function()
        local a, b, c = cand({ dist = 6, id = 'a' }), cand({ dist = 3, id = 'b', mission = true }), cand({ dist = 4, id = 'c' })
        assert.are.equal('c', Recognition.pick({ a, b, c }).id)
        assert.is_nil(Recognition.pick({ b }))
        assert.is_nil(Recognition.pick(nil))
    end)

    it('parse_result: só reação com tipo e fala válidos', function()
        assert.are.same({ kind = 'insult', line = 'Cadê a promessa, governador?' },
            Recognition.parse_result({ react = true, kind = 'insult', line = 'Cadê a promessa, governador?', event_id = 'x' }))
        assert.are.equal('not_governor', select(2, Recognition.parse_result({ react = false, reason = 'not_governor' })))
        assert.are.equal('invalid_response', select(2, Recognition.parse_result('x')))
        assert.are.equal('invalid_response', select(2, Recognition.parse_result({ react = false })))
        assert.are.equal('invalid_kind', select(2, Recognition.parse_result({ react = true, kind = 'listen', line = 'oi' })))
        assert.are.equal('invalid_line', select(2, Recognition.parse_result({ react = true, kind = 'greet', line = '' })))
        assert.are.equal('invalid_line', select(2, Recognition.parse_result({ react = true, kind = 'greet', line = ('x'):rep(301) })))
    end)

    it('parse_reaction: o que o cliente aceita do servidor', function()
        assert.are.same({ kind = 'greet', caption = 'Pedestre: Oi' }, Recognition.parse_reaction({ kind = 'greet', caption = 'Pedestre: Oi', x = 1 }))
        assert.is_nil(Recognition.parse_reaction({ kind = 'dance', caption = 'x' }))
        assert.is_nil(Recognition.parse_reaction({ kind = 'greet', caption = '' }))
        assert.is_nil(Recognition.parse_reaction({ kind = 'greet', caption = ('x'):rep(121) }))
        assert.is_nil(Recognition.parse_reaction(nil))
    end)

    it('hold_for: quanto esperar e para quem', function()
        local function h(status, body) return { Recognition.hold_for(status, body) } end
        assert.are.same({ Recognition.HOLD.unsupported, true }, h(404))
        assert.are.same({ Recognition.HOLD.unsupported, true }, h(401))
        assert.are.same({ Recognition.HOLD.error, true }, h(0))
        assert.are.same({ Recognition.HOLD.error, true }, h(503))
        assert.are.same({ Recognition.HOLD.error, false }, h(400, { error = 'invalid_body' }))
        assert.are.same({ 0, false }, h(200, { react = true }))
        assert.are.same({ Recognition.HOLD.not_governor, false }, h(200, { react = false, reason = 'not_governor' }))
        assert.are.same({ Recognition.HOLD.no_poll, false }, h(200, { react = false, reason = 'no_poll' }))
        assert.are.same({ 25000, false }, h(200, { react = false, reason = 'cooldown', retry_after_s = 25 }))
        assert.are.same({ Recognition.HOLD.cooldown_max, false }, h(200, { react = false, reason = 'cooldown', retry_after_s = 1e9 }))
        assert.are.same({ 0, false }, h(200, { react = false, reason = 'cooldown', retry_after_s = 'x' }))
        assert.are.same({ 0, false }, h(200, { react = false, reason = 'not_recognized' }))
    end)
end)

-- ---------------------------------------------------------------------------
-- Servidor (server/recognition.lua)
-- ---------------------------------------------------------------------------
local function install_server(w)
    w = w or {}
    local saved, net, events, log, clock = {}, {}, {}, {}, 0
    local http = {
        request = function(_, method, path, body, opts)
            log[#log + 1] = { 'http', method, path, body, opts }
            local r = w.reply or { 200, { react = false, reason = 'not_recognized' } }
            return r[1], r[2]
        end,
    }
    local natives = {
        GetConvarInt = function(name, d) if name == 'lw_recognition_enabled' then return w.disabled and 0 or 1 end return d end,
        GetGameTimer = function() return clock end,
        RegisterNetEvent = function(name, fn) net[name] = fn end,
        AddEventHandler = function(name, fn) events[name] = fn end,
        CreateThread = function(fn) fn() end,
        GetPlayerPed = function(src) return src == 99 and 0 or 1000 + src end,
        DoesEntityExist = function() return true end,
        GetEntityCoords = function(ped) return { x = ped + 0.5, y = -20.25, z = 30.0 } end,
        TriggerClientEvent = function(name, src, data) log[#log + 1] = { name, src, data } end,
        source = 5,
    }
    for k, v in pairs(natives) do
        saved[k] = rawget(_G, k)
        _G[k] = v
    end
    local M = dofile('server/recognition.lua')
    local logs = {}
    M.start({ http = http, log = function(level, msg) logs[#logs + 1] = { level, msg } end,
        get_citizenid = function(src) return src ~= 7 and ('CID' .. src) or nil end })
    local env = { M = M, log = log, logs = logs }
    function env.restore() for k in pairs(natives) do _G[k] = saved[k] end end
    function env.ask(src, after_ms)
        clock = clock + (after_ms or 0)
        _G.source = src or 5
        net['lw_bridge:recognition:ask']()
    end
    function env.reply(status, body) w.reply = { status, body } end
    function env.of(name)
        local out = {}
        for _, c in ipairs(log) do if c[1] == name then out[#out + 1] = c end end
        return out
    end
    function env.drop(src) _G.source = src; events.playerDropped() end
    return env
end

describe('reconhecimento: servidor', function()
    local env
    after_each(function() if env then env.restore() end end)

    it('pergunta ao motor com as coordenadas do ped do jogador e devolve tipo e legenda', function()
        env = install_server({ reply = { 200, { react = true, kind = 'insult', line = 'Cadê a promessa, governador?' } } })
        env.ask(5)
        local req = env.of('http')[1]
        assert.are.equal('POST', req[2])
        assert.are.equal('/v1/bridge/recognition', req[3])
        assert.are.same({ citizenid = 'CID5', coords = { x = 1005.5, y = -20.25, z = 30.0 } }, req[4])
        assert.are.equal(Recognition.HTTP_TIMEOUT_MS, req[5].timeout_ms)
        local ev = env.of('lw_bridge:recognition:react')[1]
        assert.are.equal(5, ev[2])
        assert.are.same({ kind = 'insult', caption = 'Pedestre: Cadê a promessa, governador?' }, ev[3])
    end)

    it('legenda segura: tira códigos do GTA e corta sem partir caractere', function()
        env = install_server()
        assert.are.equal('Pedestre: Oi governador!', env.M.caption('~r~Oi <governador!>~s~'))
        local long = env.M.caption(('ção '):rep(80))
        assert.is_truthy(#long <= Recognition.CAPTION_MAX_BYTES)
        assert.is_truthy(utf8.len(long) ~= nil)
        assert.is_truthy(long:match('^Pedestre: ção'))
    end)

    it('sem reação, resposta ruim ou erro: o cliente não recebe nada', function()
        env = install_server()
        env.ask(5)
        env.reply(200, { react = true, kind = 'dance', line = 'x' })
        env.ask(5, 9000)
        env.reply(400, { error = 'invalid_body' })
        env.ask(5, 9000)
        assert.are.equal(3, #env.of('http'))
        assert.are.equal(0, #env.of('lw_bridge:recognition:react'))
    end)

    it('uma pergunta por jogador a cada 8 s; quem não é governador espera 2 min', function()
        env = install_server({ reply = { 200, { react = false, reason = 'not_governor' } } })
        env.ask(5)
        env.ask(5, 7999)
        env.ask(6) -- outro jogador não é afetado
        assert.are.equal(2, #env.of('http'))
        env.ask(5, 1)
        assert.are.equal(2, #env.of('http')) -- 8 s passaram, mas o not_governor segura 2 min
        env.ask(5, Recognition.HOLD.not_governor)
        assert.are.equal(3, #env.of('http'))
    end)

    it('limite do motor: espera o retry_after_s antes de perguntar de novo por este jogador', function()
        env = install_server({ reply = { 200, { react = false, reason = 'cooldown', retry_after_s = 30 } } })
        env.ask(5)
        env.ask(5, 29000)
        assert.are.equal(1, #env.of('http'))
        env.ask(5, 1000)
        assert.are.equal(2, #env.of('http'))
    end)

    it('motor sem a capacidade (404): todos esperam 5 min, com um aviso só', function()
        env = install_server({ reply = { 404, { error = 'not_found' } } })
        env.ask(5)
        env.ask(6, 9000)
        env.ask(5, 9000)
        assert.are.equal(1, #env.of('http'))
        env.ask(6, Recognition.HOLD.unsupported)
        assert.are.equal(2, #env.of('http'))
        local warns = 0
        for _, l in ipairs(env.logs) do if l[1] == 'warn' then warns = warns + 1 end end
        assert.are.equal(1, warns)
    end)

    it('desligado, jogador sem personagem ou sem ped: nem pergunta; sair do servidor limpa a espera', function()
        env = install_server({ disabled = true })
        env.ask(5)
        assert.are.equal(0, #env.of('http'))
        env.restore()
        env = install_server({ reply = { 200, { react = false, reason = 'not_governor' } } })
        env.ask(7)
        env.ask(99)
        assert.are.equal(0, #env.of('http'))
        env.ask(5)
        env.drop(5)
        env.ask(5, 1)
        assert.are.equal(2, #env.of('http'))
    end)
end)

-- ---------------------------------------------------------------------------
-- Cliente (client/recognition.lua)
-- ---------------------------------------------------------------------------
local function vec(x, y, z)
    return setmetatable({ x = x, y = y, z = z }, {
        __sub = function(a, b) return vec(a.x - b.x, a.y - b.y, a.z - b.z) end,
        __len = function(a) return math.sqrt(a.x ^ 2 + a.y ^ 2 + a.z ^ 2) end,
    })
end

local ME = 1

local function install_client(w)
    local saved, net, log, clock, threads = {}, {}, {}, 0, {}
    local function ped(id) for _, p in ipairs(w.peds or {}) do if p.id == id then return p end end end
    local natives = {
        GetConvarInt = function(name, d) if name == 'lw_recognition_enabled' then return w.disabled and 0 or 1 end return d end,
        GetGameTimer = function() return clock end,
        Wait = function(ms) coroutine.yield(ms) end,
        CreateThread = function(fn) threads[#threads + 1] = coroutine.create(fn) end,
        RegisterNetEvent = function(name, fn) net[name] = fn end,
        TriggerServerEvent = function(name) log[#log + 1] = { 'server', name } end,
        PlayerPedId = function() return ME end,
        GetGamePool = function() local out = {} for _, p in ipairs(w.peds or {}) do out[#out + 1] = p.id end; out[#out + 1] = ME; return out end,
        GetEntityCoords = function(e) if e == ME then return vec(0, 0, 0) end local p = ped(e); return vec(p.d, 0, 0) end,
        DoesEntityExist = function(e) return e == ME or (ped(e) ~= nil and not ped(e).gone) end,
        IsPedDeadOrDying = function(e) if e == ME then return w.me_dead == true end return ped(e).dead == true end,
        IsPedHuman = function(e) return not ped(e).animal end,
        IsEntityAMissionEntity = function(e) return ped(e).mission == true end,
        IsPedInAnyVehicle = function(e) if e == ME then return w.me_car == true end return ped(e).car == true end,
        IsPedAPlayer = function(e) return e == ME or ped(e).player == true end,
        IsPedUsingAnyScenario = function(e) return ped(e).scenario == true end,
        IsPedInCombat = function() return false end,
        IsPedFleeing = function() return false end,
        HasEntityClearLosToEntity = function(e) log[#log + 1] = { 'los', e }; return not ped(e).wall end,
        GetCurrentResourceName = function() return 'lw_bridge' end,
        exports = setmetatable({}, { __index = function(_, res)
            return { react = function(_, p, kind, target) log[#log + 1] = { 'react', res, p, kind, target }; return w.react_ok ~= false end }
        end }),
        BeginTextCommandPrint = function() end,
        AddTextComponentSubstringPlayerName = function(t) log[#log + 1] = { 'caption', t } end,
        EndTextCommandPrint = function(ms) log[#log + 1] = { 'caption_ms', ms } end,
    }
    for k, v in pairs(natives) do
        saved[k] = rawget(_G, k)
        _G[k] = v
    end
    dofile('client/recognition.lua')
    local env = { log = log }
    function env.restore() for k in pairs(natives) do _G[k] = saved[k] end end
    ---Uma volta do laço (2,5 s de jogo).
    function env.tick()
        clock = clock + Recognition.CHECK_MS
        for _, co in ipairs(threads) do assert(coroutine.resume(co)) end
    end
    function env.wait(ms) clock = clock + ms end
    function env.react(data) net['lw_bridge:recognition:react'](data) end
    function env.of(name)
        local out = {}
        for _, c in ipairs(log) do if c[1] == name then out[#out + 1] = c end end
        return out
    end
    for _, co in ipairs(threads) do assert(coroutine.resume(co)) end -- até o primeiro Wait
    return env
end

describe('reconhecimento: cliente', function()
    local env
    after_each(function() if env then env.restore() end end)

    local crowd = {
        { id = 10, d = 2 }, -- serve, mas está mais longe que o 15
        { id = 11, d = 1, mission = true },
        { id = 12, d = 1, car = true },
        { id = 13, d = 1, dead = true },
        { id = 14, d = 1, animal = true },
        { id = 15, d = 1.5 },
        { id = 16, d = 1, scenario = true },
        { id = 17, d = 1.2, wall = true },
        { id = 18, d = 9 },
        { id = 19, d = 1, player = true },
    }

    it('acha o pedestre ambiente mais perto que serve e avisa o servidor; a próxima só depois de 10 s', function()
        env = install_client({ peds = crowd })
        env.tick()
        assert.are.equal(1, #env.of('server'))
        assert.are.equal('lw_bridge:recognition:ask', env.of('server')[1][2])
        -- linha de visão só nos que passaram no resto (10, 15 e 17)
        local los = {}
        for _, c in ipairs(env.of('los')) do los[#los + 1] = c[2] end
        table.sort(los)
        assert.are.same({ 10, 15, 17 }, los)
        env.tick(); env.tick(); env.tick() -- 7,5 s
        assert.are.equal(1, #env.of('server'))
        env.tick() -- 10 s
        assert.are.equal(2, #env.of('server'))
    end)

    it('resposta: o pedestre reage pela API e a legenda aparece', function()
        env = install_client({ peds = crowd })
        env.tick()
        env.react({ kind = 'insult', caption = 'Pedestre: Cadê a promessa, governador?' })
        assert.are.same({ 'react', 'lw_bridge', 15, 'insult', ME }, env.of('react')[1])
        assert.are.same({ 'caption', 'Pedestre: Cadê a promessa, governador?' }, env.of('caption')[1])
        assert.are.equal(Recognition.CAPTION_MS, env.of('caption_ms')[1][2])
        -- uma resposta por pergunta
        env.react({ kind = 'insult', caption = 'Pedestre: de novo' })
        assert.are.equal(1, #env.of('caption'))
    end)

    it('reação recusada (ped em cooldown): a fala aparece mesmo assim', function()
        env = install_client({ peds = crowd, react_ok = false })
        env.tick()
        env.react({ kind = 'greet', caption = 'Pedestre: Bom dia, governador!' })
        assert.are.equal(1, #env.of('react'))
        assert.are.equal(1, #env.of('caption'))
    end)

    it('ignora resposta velha, inválida, sem pergunta, ou com o pedestre longe/sumido', function()
        env = install_client({ peds = crowd })
        env.react({ kind = 'greet', caption = 'Pedestre: Oi' }) -- sem pergunta
        env.tick()
        env.wait(Recognition.PENDING_TTL_MS + 1)
        env.react({ kind = 'greet', caption = 'Pedestre: Oi' }) -- velha
        env.wait(10000)
        env.tick()
        env.react({ kind = 'dance', caption = 'Pedestre: Oi' }) -- inválida
        assert.are.equal(0, #env.of('caption'))
        env.restore()
        local far = { { id = 15, d = 1.5 } }
        env = install_client({ peds = far })
        env.tick()
        far[1].d = 30
        env.react({ kind = 'greet', caption = 'Pedestre: Oi' })
        far[1].d = 1.5
        env.wait(10000)
        env.tick()
        far[1].gone = true
        env.react({ kind = 'greet', caption = 'Pedestre: Oi' })
        assert.are.equal(0, #env.of('caption'))
        assert.are.equal(0, #env.of('react'))
    end)

    it('não pergunta desligado, no carro, morto ou sem pedestre que sirva', function()
        for _, w in ipairs({
            { peds = crowd, disabled = true }, { peds = crowd, me_car = true }, { peds = crowd, me_dead = true },
            { peds = { { id = 11, d = 1, mission = true }, { id = 18, d = 9 } } },
        }) do
            env = install_client(w)
            env.tick()
            assert.are.equal(0, #env.of('server'))
            env.restore()
            env = nil
        end
    end)
end)
