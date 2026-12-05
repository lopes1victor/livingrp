-- Notícias (capacidade press_feed; ADR 0016 §2.6): lógica pura do feed. A rota com a página e o
-- cursor, o saneamento do texto (sem controle nem códigos do GTA, UTF-8 válido, limites), a matéria que
-- chega incompleta fica de fora, o tom desconhecido vira neutro, a hora virtual formatada e a espera
-- quando o motor não tem a rota.
local Feed = require 'modules.news.feed'

local ID1 = '0b7d6a9e-1c2f-4e3a-9b8c-7d6e5f4a3b21'
local ID2 = 'a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d'

local function article(over)
    local a = {
        id = ID1,
        outlet = 'diario',
        outlet_name = 'Diário de San Andreas',
        line = 'neutral',
        tone = 'neutral',
        headline = 'Assembleia aprova o PL 4',
        body = 'O PL 4, "Taxa da orla", foi aprovado pela Assembleia e segue para sanção ou veto do governo.',
        kind = 'bill',
        region = nil,
        region_name = nil,
        published_virtual = '2027-01-12T10:05:00.000Z',
        source = { kind = 'bill', ref = 'x:passed' },
    }
    for k, v in pairs(over or {}) do a[k] = v end
    return a
end

describe('notícias: rota do feed', function()
    it('primeira página sem cursor; página seguinte só com id válido', function()
        assert.are.equal('/v1/bridge/news?limit=12', Feed.path(nil))
        assert.are.equal('/v1/bridge/news?limit=12&before=' .. ID2, Feed.path(ID2))
        assert.are.equal('/v1/bridge/news?limit=12', Feed.path('../../admin'))
        assert.are.equal('/v1/bridge/news?limit=12', Feed.path(42))
    end)
end)

describe('notícias: saneamento', function()
    it('tira controle e códigos do GTA, normaliza espaços', function()
        assert.are.equal('Polícia investiga roubo', Feed.clean('  Polícia\n investiga ~r~roubo~s~ ', 140))
        assert.is_nil(Feed.clean('   ', 140))
        assert.is_nil(Feed.clean(12, 140))
        assert.is_nil(Feed.clean('\255\254', 140)) -- UTF-8 inválido
    end)

    it('corta em caracteres UTF-8, nunca no meio de um', function()
        local s = Feed.clean(string.rep('ç', 10), 5)
        assert.are.equal(string.rep('ç', 4) .. '…', s)
        assert.are.equal(5, utf8.len(s))
    end)

    it('hora virtual em dd/mm hh:mm', function()
        assert.are.equal('12/01 10:05', Feed.when('2027-01-12T10:05:00.000Z'))
        assert.is_nil(Feed.when('ontem'))
    end)
end)

describe('notícias: resposta do motor', function()
    it('monta os itens da tela, com a seção pelo tipo e o próximo cursor', function()
        local f = Feed.parse({
            articles = {
                article(),
                article({ id = ID2, tone = 'critical', kind = 'arrest', outlet_name = 'Voz de Blaine', region_name = 'Sandy Shores' }),
            },
            next = ID2,
        })
        assert.are.equal(2, #f.items)
        assert.are.same({
            id = ID1,
            outlet = 'Diário de San Andreas',
            tone = 'neutral',
            headline = 'Assembleia aprova o PL 4',
            body = 'O PL 4, "Taxa da orla", foi aprovado pela Assembleia e segue para sanção ou veto do governo.',
            when = '12/01 10:05',
            section = 'Assembleia',
        }, f.items[1])
        assert.are.equal('Polícia', f.items[2].section)
        assert.are.equal('Sandy Shores', f.items[2].region)
        assert.are.equal('critical', f.items[2].tone)
        assert.are.equal(ID2, f.next)
    end)

    it('matéria incompleta fica de fora; tom desconhecido vira neutro; sem próximo', function()
        local f = Feed.parse({
            articles = {
                article({ id = 'nao-e-uuid' }),
                article({ headline = '' }),
                article({ kind = 'boato' }),
                article({ published_virtual = 'ontem' }),
                article({ tone = 'furioso' }),
                'lixo',
            },
            next = 'x',
        })
        assert.are.equal(1, #f.items)
        assert.are.equal('neutral', f.items[1].tone)
        assert.is_nil(f.next)
    end)

    it('no máximo 30 itens; resposta que não é feed: nil', function()
        local many = {}
        for i = 1, 40 do many[i] = article() end
        assert.are.equal(30, #Feed.parse({ articles = many }).items)
        assert.is_nil(Feed.parse(nil))
        assert.is_nil(Feed.parse({ error = 'invalid_query' }))
    end)
end)

describe('notícias: motor sem a rota', function()
    it('404 ou 401 suspende para todos por 5 min; o resto não suspende', function()
        local ms, all = Feed.hold_for(404)
        assert.are.equal(5 * 60 * 1000, ms)
        assert.is_true(all)
        assert.is_true(select(2, Feed.hold_for(401)))
        assert.is_false(select(2, Feed.hold_for(500)))
        assert.is_false(select(2, Feed.hold_for(200)))
        assert.are.equal('As notícias não estão disponíveis neste servidor.', Feed.error_text(404))
        assert.are.equal('Sem resposta da redação. Tente de novo.', Feed.error_text(0))
    end)
end)

describe('notícias: vazamento do diretor', function()
    it('o tipo leak entra na seção Política', function()
        local item = Feed.item(article({ kind = 'leak', source = { kind = 'leak', ref = ID2 } }))
        assert.are.equal('Política', item.section)
    end)
end)

describe('notícias: pedido do cliente com número', function()
    it('um pedido por vez; o prazo de um pedido antigo não destrava o novo', function()
        local p = Feed.pending()
        local first = Feed.pending_start(p)
        assert.are.equal(1, first)
        assert.is_nil(Feed.pending_start(p))
        Feed.pending_done(p)
        local second = Feed.pending_start(p)
        assert.are.equal(2, second)
        -- o prazo do primeiro vence com o segundo esperando: nada muda
        assert.is_false(Feed.pending_expired(p, first))
        assert.is_true(p.waiting)
        -- o prazo do segundo destrava
        assert.is_true(Feed.pending_expired(p, second))
        assert.is_false(p.waiting)
        assert.is_false(Feed.pending_expired(p, second))
    end)

    it('pedido barrado pelo limite tem resposta', function()
        assert.are.equal('Aguarde um instante e tente de novo.', Feed.THROTTLED_TEXT)
    end)
end)

describe('telas da NUI: uma por vez', function()
    local Screens = require 'modules.screens'

    it('abrir uma fecha a outra; fechar não mexe em quem já está fechada', function()
        local s = Screens.new()
        local state = { gov = false, news = false }
        local closes = { gov = 0, news = 0 }
        for _, name in ipairs({ 'gov', 'news' }) do
            s:register(name, function() return state[name] end, function()
                state[name] = false
                closes[name] = closes[name] + 1
            end)
        end
        assert.are.same({}, s:opening('gov'))
        state.gov = true
        assert.are.same({ 'gov' }, s:opening('news'))
        state.news = true
        assert.is_false(state.gov)
        assert.are.same({ 'news' }, s:opening('gov'))
        assert.are.same({ gov = 1, news = 1 }, closes)
        -- reabrir a mesma tela não fecha nada
        state.gov = true
        assert.are.same({}, s:opening('gov'))
    end)
end)
