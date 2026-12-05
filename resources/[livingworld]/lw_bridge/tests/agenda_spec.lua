-- Agenda do governador no gabinete (capacidade gov_agenda; ADR 0018 §2.4): leitura da resposta do motor,
-- ritmo das perguntas, regra de aparecer/sumir do ped, conferência do ped informado pelo cliente,
-- comparecimento e textos (módulo puro). Mais o ponto do visitante em cada gabinete e a aba Agenda.
local Visitor = require 'modules.agenda.visitor'
local Config = require 'modules.places.config'
local View = require 'modules.gov.view'

local MEETING = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
local NPC = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

local function body(over)
    local v = {
        meeting_id = MEETING,
        citizen_id = NPC,
        name = 'Paula Gomes',
        title = 'secretária estadual de Infraestrutura',
        ped_model = 'a_f_y_business_01',
        status = 'waiting',
    }
    for k, val in pairs(over or {}) do v[k] = val end
    return { governor = true, now_virtual = '2027-01-13T16:00:00.000Z', meetings = {}, visitor = v }
end

describe('agenda: resposta do motor', function()
    it('governador com visitante: limpa e devolve só o que a ponte usa', function()
        local s = assert(Visitor.parse_state(body()))
        assert.are.same({
            governor = true,
            visitor = {
                meeting_id = MEETING,
                citizen_id = NPC,
                name = 'Paula Gomes',
                title = 'secretária estadual de Infraestrutura',
                ped_model = 'a_f_y_business_01',
                status = 'waiting',
            },
        }, s)
    end)

    it('quem não é o governador, ou sem visitante', function()
        assert.are.same({ governor = false }, Visitor.parse_state({ governor = false, meetings = {}, visitor = nil }))
        assert.are.same({ governor = true }, Visitor.parse_state({ governor = true, meetings = {} }))
    end)

    it('recusa o que não confere (ids, status, modelo, nome) e resposta que não é objeto', function()
        assert.are.same({ nil, 'invalid_response' }, { Visitor.parse_state('x') })
        assert.are.same({ nil, 'invalid_visitor' }, { Visitor.parse_state(body({ meeting_id = 'abc' })) })
        assert.are.same({ nil, 'invalid_visitor' }, { Visitor.parse_state(body({ citizen_id = 12 })) })
        assert.are.same({ nil, 'invalid_status' }, { Visitor.parse_state(body({ status = 'scheduled' })) })
        assert.are.same({ nil, 'invalid_model' }, { Visitor.parse_state(body({ ped_model = 'a_f; rm' })) })
        assert.are.same({ nil, 'invalid_model' }, { Visitor.parse_state(body({ ped_model = string.rep('a', 41) })) })
        assert.are.same({ nil, 'invalid_name' }, { Visitor.parse_state(body({ name = '~r~ ' })) })
    end)

    it('nome sem códigos do GTA nem tags, título opcional, texto curto sem partir UTF-8', function()
        local s = assert(Visitor.parse_state(body({ name = '~r~Paula <b>Gomes</b>', title = ' ' })))
        assert.are.equal('Paula b Gomes /b', s.visitor.name)
        assert.is_nil(s.visitor.title)
        local long = Visitor.clean(string.rep('é', 40), 9)
        assert.are.equal(string.rep('é', 4), long)
        assert.are.equal(MEETING, Visitor.parse_state(body({ meeting_id = MEETING:upper() })).visitor.meeting_id)
    end)
end)

describe('agenda: ritmo das perguntas ao motor', function()
    it('com visitante pergunta mais; sem ele, menos; quem não é governador, quase nunca; motor sem a capacidade, espera', function()
        assert.are.equal(Visitor.POLL_MS, Visitor.next_poll_ms(200, { governor = true, visitor = {} }))
        assert.are.equal(Visitor.IDLE_POLL_MS, Visitor.next_poll_ms(200, { governor = true }))
        assert.are.equal(Visitor.NOT_GOVERNOR_MS, Visitor.next_poll_ms(200, { governor = false }))
        assert.are.equal(Visitor.HOLD_MS, Visitor.next_poll_ms(404, nil))
        assert.are.equal(Visitor.HOLD_MS, Visitor.next_poll_ms(401, nil))
        assert.are.equal(Visitor.ERROR_MS, Visitor.next_poll_ms(0, nil))
        assert.are.equal(Visitor.ERROR_MS, Visitor.next_poll_ms(200, nil))
    end)

    it('o cliente só recebe de novo quando o visitante muda', function()
        local a = Visitor.parse_state(body()).visitor
        local b = Visitor.parse_state(body()).visitor
        assert.is_false(Visitor.changed(a, b))
        assert.is_false(Visitor.changed(nil, nil))
        assert.is_true(Visitor.changed(nil, a))
        assert.is_true(Visitor.changed(a, nil))
        assert.is_true(Visitor.changed(a, Visitor.parse_state(body({ status = 'held' })).visitor))
    end)
end)

describe('agenda: o ped no gabinete', function()
    local point = { x = 0.0, y = 0.0, z = 100.0 }

    it('aparece perto e some longe, com folga entre os dois', function()
        local v = { status = 'waiting' }
        assert.is_true(Visitor.want_ped(v, { x = 50, y = 0, z = 100 }, point, false))
        assert.is_false(Visitor.want_ped(v, { x = 70, y = 0, z = 100 }, point, false))
        assert.is_true(Visitor.want_ped(v, { x = 70, y = 0, z = 100 }, point, true))
        assert.is_false(Visitor.want_ped(v, { x = 95, y = 0, z = 100 }, point, true))
        assert.is_false(Visitor.want_ped(nil, { x = 1, y = 0, z = 100 }, point, true))
    end)

    it('o servidor confere o ped informado: reunião, net id, dono, modelo e ponto', function()
        local v = Visitor.parse_state(body()).visitor
        local seen = { exists = true, owned = true, model = 1234, coords = { x = 1.0, y = 1.0, z = 100.0 } }
        assert.are.same({ true }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 77 }, seen, point, 1234) })
        assert.are.same({ false, 'no_visitor' }, { Visitor.check_report(nil, { meeting_id = MEETING, net_id = 77 }, seen, point, 1234) })
        assert.are.same({ false, 'wrong_meeting' }, { Visitor.check_report(v, { meeting_id = NPC, net_id = 77 }, seen, point, 1234) })
        assert.are.same({ false, 'invalid_net_id' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 1.5 }, seen, point, 1234) })
        assert.are.same({ false, 'invalid_net_id' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 0 }, seen, point, 1234) })
        assert.are.same({ false, 'no_entity' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 77 }, nil, point, 1234) })
        local other = { exists = true, owned = false, model = 1234, coords = seen.coords }
        assert.are.same({ false, 'not_owner' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 77 }, other, point, 1234) })
        assert.are.same({ false, 'wrong_model' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 77 }, seen, point, 99) })
        local far = { exists = true, owned = true, model = 1234, coords = { x = 10.0, y = 0.0, z = 100.0 } }
        assert.are.same({ false, 'too_far' }, { Visitor.check_report(v, { meeting_id = MEETING, net_id = 77 }, far, point, 1234) })
    end)

    it('comparecimento: só esperando e a até 3 m (coordenadas do servidor)', function()
        local waiting = { status = 'waiting' }
        local ped = { x = 0.0, y = 0.0, z = 100.0 }
        assert.is_true(Visitor.attending(waiting, { x = 2.9, y = 0.0, z = 100.0 }, ped))
        assert.is_false(Visitor.attending(waiting, { x = 3.1, y = 0.0, z = 100.0 }, ped))
        assert.is_false(Visitor.attending({ status = 'held' }, { x = 1.0, y = 0.0, z = 100.0 }, ped))
        assert.is_false(Visitor.attending(nil, { x = 1.0, y = 0.0, z = 100.0 }, ped))
        assert.is_false(Visitor.attending(waiting, nil, ped))
    end)

    it('aviso e cena', function()
        local v = Visitor.parse_state(body()).visitor
        assert.are.equal('Paula Gomes, secretária estadual de Infraestrutura, está esperando no gabinete.', Visitor.notice(v))
        v.title = nil
        assert.are.equal('Paula Gomes, está esperando no gabinete.', Visitor.notice(v))
        assert.are.equal('WORLD_HUMAN_STAND_IMPATIENT', Visitor.scenario('waiting'))
        assert.are.equal('WORLD_HUMAN_STAND_IMPATIENT_UPRIGHT', Visitor.scenario('held'))
    end)
end)

describe('agenda: gabinete e painel', function()
    it('cada gabinete tem o ponto do visitante perto da mesa', function()
        for key, office in pairs(Config.OFFICES) do
            assert.is_table(office.visitor, key)
            local d = Visitor.dist(office.visitor, office.desk)
            assert.is_true(d > 1.0 and d < 4.0, ('%s: %.2f m da mesa'):format(key, d))
            assert.is_true(math.abs(office.visitor.z - office.desk.z) < 0.5, key)
        end
    end)

    it('a visão Agenda do motor vira a aba Agenda do /governo', function()
        local panel = {
            title = 'Governo de San Andreas: Agenda',
            data = { view = 'agenda' },
            sections = { { title = 'Próximas reuniões', rows = { { label = 'qua 13/01 16:00 · marcada', value = 'Paula Gomes, secretária estadual de Infraestrutura' } } } },
            options = { { label = 'Ver: Resumo', action = 'panel.view', params = { view = 'summary' } } },
        }
        local vm = View.build(panel, 1)
        assert.are.equal('agenda', vm.view)
        local tabs = {}
        for _, t in ipairs(vm.tabs) do tabs[#tabs + 1] = t.key .. (t.active and '*' or '') end
        assert.are.same({ 'summary', 'agenda*' }, tabs)
    end)
end)
