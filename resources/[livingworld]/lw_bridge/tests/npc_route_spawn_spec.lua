-- Teste ao vivo de 04/12: a busca do Carlos (PICKUP_PLAYER) que nunca chega e a materialização da
-- patrulha que falhava com bridge_internal_error.
local RoadNode = require 'modules.physical.roadnode'
local SpawnPick = require 'modules.physical.spawnpick'
local Drift = require 'modules.physical.drift'
local Style = require 'modules.physical.style'
local ErrText = require 'modules.errtext'
local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'

---------------------------------------------------------------------------
-- Bug A: nó de rodovia / outro nível / rota longa
---------------------------------------------------------------------------
describe('roadnode: flags de GET_VEHICLE_NODE_PROPERTIES', function()
    it('HIGHWAY = 64 (66 = via expressa comum, 82 = túnel de via expressa)', function()
        assert.is_true(RoadNode.is_highway(66))
        assert.is_true(RoadNode.is_highway(82))
        assert.is_true(RoadNode.is_highway(64.0))
        assert.is_false(RoadNode.is_highway(2))   -- rua da cidade
        assert.is_false(RoadNode.is_highway(130)) -- cruzamento
        assert.is_false(RoadNode.is_highway(nil))
        assert.is_false(RoadNode.is_highway(0 / 0))
    end)

    it('destino: pula a via expressa que passa por cima e o nó de outro nível', function()
        local dest = { x = -262.0, y = -883.0, z = 30.9 }
        local n = RoadNode.pick_dest({
            { x = -262.0, y = -880.0, z = 36.9, flags = 66 }, -- via elevada logo acima
            { x = -270.0, y = -880.0, z = 45.0, flags = 2 },  -- outro nível (viaduto sem flag)
            { x = -265.0, y = -890.0, z = 31.0, flags = 2 },  -- a rua do jogador
        }, dest)
        assert.are.equal(-890.0, n.y)
    end)

    it('destino: sem opção melhor, fica o mais próximo que não é rodovia; senão o primeiro', function()
        local dest = { x = 0.0, y = 0.0, z = 0.0 }
        assert.are.equal(2, RoadNode.pick_dest({
            { x = 1, y = 0, z = 0, flags = 64 }, { x = 2, y = 0, z = 30, flags = 2 },
        }, dest).x)
        assert.are.equal(1, RoadNode.pick_dest({ { x = 1, y = 0, z = 0, flags = 64 } }, dest).x)
        assert.is_nil(RoadNode.pick_dest({}, dest))
    end)
end)

describe('spawnpick: busca do Carlos (bug A)', function()
    -- jogador parado na rua (teste ao vivo) e âncora a sudeste
    local player = { x = -262.0, y = -883.0, z = 30.9 }
    local function cand(over)
        local c = { x = -396.25, y = -901.52, z = 31.0, heading = 270.0, cam_angle_deg = 150.0, fov_deg = 50.0,
            los_blocked = true, sphere_visible = false, occupied = false }
        for k, v in pairs(over or {}) do c[k] = v end
        return c
    end
    local ctx = { player = player, anchor = { x = -396.0, y = -901.0, z = 31.0 } }

    it('recusa o nó da via expressa (tentativas 2 e 3: z 36,9 a 135 m)', function()
        local picks, why = SpawnPick.pick({ cand({ z = 36.88, highway = true }) }, ctx)
        assert.are.equal(0, #picks)
        assert.are.equal(1, why.rodovia)
    end)

    it('entre a via expressa e a rua, escolhe a rua', function()
        local picks = SpawnPick.pick({
            cand({ z = 36.88, highway = true }),
            cand({ x = -390.0, y = -930.0, z = 31.2 }),
        }, ctx)
        assert.are.equal(1, #picks)
        assert.are.equal(-930.0, picks[1].coords.y)
    end)

    it('recusa nó em outro nível e pesa o desnível na nota', function()
        local _, why = SpawnPick.pick({ cand({ z = 60.0 }) }, ctx)
        assert.are.equal(1, why.desnivel)
        local picks = SpawnPick.pick({
            cand({ x = -396.0, y = -901.0, z = 40.0 }), -- 9 m acima, colado na âncora
            cand({ x = -396.0, y = -921.0, z = 31.0 }), -- 20 m da âncora, mesmo nível
        }, ctx)
        assert.are.equal(31.0, picks[1].coords.z)
    end)

    it('recusa rota longa demais pela malha e prefere a de menor volta', function()
        local _, why = SpawnPick.pick({ cand({ route_m = 900.0 }) }, ctx) -- ~135 m em linha reta
        assert.are.equal(1, why.rota_longa)
        local picks = SpawnPick.pick({
            cand({ x = -396.0, y = -901.0, route_m = 600.0 }),
            cand({ x = -396.0, y = -911.0, route_m = 160.0 }),
        }, ctx)
        assert.are.equal(-911.0, picks[1].coords.y)
    end)

    it('rota desconhecida (nós não carregados) não recusa', function()
        local picks = SpawnPick.pick({ cand({ route_m = nil }) }, ctx)
        assert.are.equal(1, #picks)
    end)

    it('a invisibilidade continua obrigatória', function()
        local picks, why = SpawnPick.pick({ cand({ cam_angle_deg = 5.0, los_blocked = false, sphere_visible = true }) }, ctx)
        assert.are.equal(0, #picks)
        assert.are.equal(1, why.visivel)
    end)
end)

describe('drift: carro que se afasta do jogador na busca', function()
    it('reproduz a tentativa 2 (131 -> 406 m a 17 m/s) e avisa antes do escopo (424 m)', function()
        local d = Drift.new()
        local fired_at
        for t = 0, 20 do
            local dist = 131.0 + 17.0 * t -- s
            if d:observe(t * 1000, dist) == 'drifting' then fired_at = dist break end
        end
        assert.is_not_nil(fired_at)
        assert.is_true(fired_at < 424.0)
    end)

    it('aproximando (ou parado no semáforo) não dispara', function()
        local d = Drift.new()
        for t = 0, 60 do assert.is_nil(d:observe(t * 1000, math.max(20.0, 300.0 - 5.0 * t))) end
        local d2 = Drift.new()
        for t = 0, 60 do assert.is_nil(d2:observe(t * 1000, 200.0)) end
    end)

    it('volta pequena (contorno de quarteirão) não dispara', function()
        local d = Drift.new()
        local seq = { 250, 240, 230, 260, 290, 300, 280, 250, 220, 200 }
        for i, v in ipairs(seq) do assert.is_nil(d:observe(i * 1000, v)) end
    end)

    it('no máximo 2 reposicionamentos por comando', function()
        local d = Drift.new({ window_ms = 0 })
        local n = 0
        for round = 1, 4 do
            if d:observe(round * 100000, 100.0) == nil and d:observe(round * 100000 + 1, 300.0) == 'drifting' then
                n = n + 1
                d:repositioned(100.0)
            end
        end
        assert.are.equal(2, n)
    end)
end)

describe('style: evitar rodovias na busca', function()
    it('TryToAvoidHighways = 536870912, somado ao preset sem perder os outros bits', function()
        local f = Style.avoid_highways(Style.PRESET)
        assert.are.equal(Style.PRESET | 536870912, f)
        assert.are.equal(f, Style.avoid_highways(f))
        assert.are.equal(Style.PRESET, f & ~536870912)
    end)
end)

---------------------------------------------------------------------------
-- Bug B: materialização da patrulha (ped apagado pelo qbx_entitiesblacklist)
---------------------------------------------------------------------------
describe('spawn: ped apagado por outro recurso no meio da criação', function()
    local Spawn = require 'server.physical.spawn'
    local saved, clock, alive, seat_of, deleted, set_into
    local NAMES = {
        'GetGameTimer', 'Wait', 'joaat', 'CreateVehicleServerSetter', 'CreatePed', 'DoesEntityExist', 'DeleteEntity',
        'GetEntityRoutingBucket', 'SetEntityRoutingBucket', 'NetworkGetEntityOwner', 'SetEntityOrphanMode',
        'SetVehicleNumberPlateText', 'GetVehicleNumberPlateText', 'SetPedIntoVehicle', 'GetPedInVehicleSeat',
        'NetworkGetNetworkIdFromEntity', 'Entity', 'GetResourceState', 'exports',
    }
    local VEH, PED = 11, 22

    -- Como as natives de servidor do FiveM: entidade inválida -> erro Lua.
    local function check(e)
        if not alive[e] then error(('Tried to access invalid entity: %s'):format(tostring(e)), 0) end
    end

    before_each(function()
        saved = {}
        for _, n in ipairs(NAMES) do saved[n] = _G[n] end
        clock, alive, seat_of, deleted, set_into = 0, {}, {}, {}, 0
        _G.GetGameTimer = function() return clock end
        _G.Wait = function(ms) clock = clock + ms end
        _G.joaat = function(s) return #s end
        _G.CreateVehicleServerSetter = function() alive[VEH] = true; return VEH end
        _G.CreatePed = function() alive[PED] = true; return PED end
        _G.DoesEntityExist = function(e) return alive[e] == true end
        _G.DeleteEntity = function(e) check(e); alive[e] = nil; deleted[#deleted + 1] = e end
        _G.GetEntityRoutingBucket = function(e) check(e); return 0 end
        _G.SetEntityRoutingBucket = function(e) check(e) end
        _G.NetworkGetEntityOwner = function(e) check(e); return 1 end
        _G.SetEntityOrphanMode = function(e) check(e) end
        _G.SetVehicleNumberPlateText = function(e) check(e) end
        _G.GetVehicleNumberPlateText = function(e) check(e); return 'LSPD 001' end
        -- o qbx_entitiesblacklist apaga o s_m_y_cop_01 logo depois de criado (serverEntityCreated)
        _G.SetPedIntoVehicle = function(p) set_into = set_into + 1; alive[p] = nil end
        _G.GetPedInVehicleSeat = function(v, s) check(v); return seat_of[s] or 0 end
        _G.NetworkGetNetworkIdFromEntity = function(e) check(e); return e + 100 end
        _G.Entity = function(e)
            return { state = { set = function() check(e) end } } -- state bag de entidade = net id
        end
        _G.GetResourceState = function() return 'missing' end
        _G.exports = {}
    end)

    after_each(function()
        for _, n in ipairs(NAMES) do _G[n] = saved[n] end
    end)

    local function opts()
        return {
            citizen_id = '10000000-0000-4000-8000-000000000101', task_id = 't', command_id = 'c',
            ped_model = 's_m_y_cop_01', vehicle = { model = 'police', plate = 'LSPD 001' }, vehicle_type = 'automobile',
            coords = { x = 0.0, y = 0.0, z = 30.0 }, heading = 0.0, bucket = 0, alive = function() return true end,
        }
    end

    it('responde spawn_error:ped (antes: erro Lua -> bridge_internal_error) e apaga o carro', function()
        local ents, err = Spawn.create(opts())
        assert.is_nil(ents)
        assert.are.equal('spawn_error:ped', err)
        assert.is_nil(alive[VEH]) -- a viatura não fica largada no mundo
        assert.are.equal(1, set_into)
    end)

    it('erro inesperado numa etapa: apaga o que criou e repassa o erro', function()
        _G.SetPedIntoVehicle = function() error('falha qualquer', 0) end
        local ok, e = pcall(Spawn.create, opts())
        assert.is_false(ok)
        assert.are.equal('falha qualquer', e)
        assert.is_nil(alive[VEH])
        assert.is_nil(alive[PED])
    end)

    it('caminho feliz continua igual', function()
        _G.SetPedIntoVehicle = function(p) seat_of[-1] = p end
        local ents, err = Spawn.create(opts())
        assert.is_nil(err)
        assert.are.equal(PED, ents.ped)
        assert.are.equal(VEH, ents.veh)
    end)
end)

describe('errtext + dispatcher: o texto do erro Lua chega ao motor em data.error', function()
    it('saneia: só ASCII imprimível, uma linha, até 160 caracteres', function()
        assert.are.equal('a b c', ErrText.sanitize('a\nb\t\tc'))
        assert.are.equal(160, #ErrText.sanitize(string.rep('x', 500)))
        assert.are.equal('x y', ErrText.sanitize('x\195\167y')) -- UTF-8 vira espaço (um só)
        assert.are.equal('erro sem mensagem', ErrText.sanitize(''))
        assert.are.equal('nil', ErrText.sanitize(nil))
    end)

    it('handler assíncrono que lança erro: failed bridge_internal_error com data.error', function()
        local ledger = Ledger.new({ rand = function(_, b) return b end })
        local d = Dispatcher.new({ ledger = ledger, now = function() return 1796271600 end })
        d:register_async('npc.materialize', function() error('@lw_bridge/server/physical/spawn.lua:159: Tried to access invalid entity: 22', 0) end, {})
        local _, r = d:process({ seq = 1, id = '33333333-3333-4333-8333-333333333333', type = 'npc.materialize',
            issued_at = '2026-12-03T04:19:00Z', payload = {} })
        assert.are.equal('failed', r.status)
        assert.are.equal('bridge_internal_error', r.detail)
        assert.are.equal('@lw_bridge/server/physical/spawn.lua:159: Tried to access invalid entity: 22', r.data.error)
    end)
end)
