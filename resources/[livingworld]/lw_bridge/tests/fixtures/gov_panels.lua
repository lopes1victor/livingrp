-- Amostras de `gov.panel` no formato que o motor monta (engine/src/domain/government/panel.ts e
-- billsView.ts; CONTRACT.md v0.5). Usadas pelos testes do modelo da NUI e pela prévia em
-- docs/preview/painel-governo.html (tests/gen_preview.lua). Dados fictícios.
local M = {}

local CID = 'ABC123'
local function nav(except, public_only)
    local all = {
        { 'summary', 'Resumo' }, { 'fiscal', 'Fiscal' }, { 'bills', 'Projetos' }, { 'people', 'Pessoas' }, { 'poll', 'Pesquisa' },
    }
    local out = {}
    for _, v in ipairs(all) do
        local public = v[1] == 'bills' or v[1] == 'people'
        if v[1] ~= except and (public or not public_only) then
            out[#out + 1] = { label = 'Ver: ' .. v[2], action = 'panel.view', params = { view = v[1] } }
        end
    end
    return out
end

local function concat(a, b)
    local out = {}
    for _, x in ipairs(a) do out[#out + 1] = x end
    for _, x in ipairs(b) do out[#out + 1] = x end
    return out
end

M.summary = {
    citizenid = CID,
    reply_to = '55555555-5555-4555-8555-555555555555',
    title = 'Governo de San Andreas: Resumo',
    sections = {
        { title = 'Aprovação do governo (pesquisa, 2026-W48)', rows = {
            { label = 'Geral', value = '+12' },
            { label = 'Los Santos', value = '+18' },
            { label = 'Sandy Shores', value = '-4' },
            { label = 'Paleto Bay', value = '+3' },
        } },
        { title = 'Tesouro do estado', rows = {
            { label = 'Saldo', value = '$ 4.825.310' },
            { label = 'Receita da semana 2026-W48', value = '$ 612.400' },
            { label = 'Despesa da semana 2026-W48', value = '$ 580.000' },
        } },
        { title = 'Mandato', rows = {
            { label = 'Próxima eleição', value = '01/03/2027' },
            { label = 'Hoje', value = '04/12/2026' },
        } },
    },
    options = nav('summary'),
    notice = { code = 'ok', text = 'Decreto assinado: o novo gasto por área vale a partir de 2026-W50.' },
}

M.fiscal = {
    citizenid = CID,
    title = 'Governo de San Andreas: Fiscal',
    sections = {
        { title = 'Alíquotas', rows = {
            { label = 'Imposto de renda', value = '12,50%' },
            { label = 'Imposto de consumo', value = '8,00%' },
        } },
        { title = 'Gasto semanal', rows = {
            { label = 'Total', value = '$ 580.000' },
            { label = 'Segurança', value = '32,00% ($ 185.600)' },
            { label = 'Saúde', value = '28,00% ($ 162.400)' },
            { label = 'Educação', value = '22,00% ($ 127.600)' },
            { label = 'Infraestrutura', value = '18,00% ($ 104.400)' },
        } },
        { title = 'Últimas semanas (receita / despesa / saldo)', rows = {
            { label = '2026-W48', value = '$ 612.400 / $ 580.000 / $ 32.400' },
            { label = '2026-W47', value = '$ 598.100 / $ 580.000 / $ 18.100' },
            { label = '2026-W46', value = '$ 571.900 / $ 590.000 / -$ 18.100' },
            { label = '2026-W45', value = '$ 560.300 / $ 590.000 / -$ 29.700' },
            { label = '2026-W44', value = '$ 549.800 / $ 560.000 / -$ 10.200' },
            { label = '2026-W43', value = '$ 553.200 / $ 560.000 / -$ 6.800' },
        } },
    },
    options = concat({
        {
            label = 'Decreto: remanejar o gasto (até 5,00% por área)',
            action = 'budget.decree',
            params = {},
            inputs = {
                { name = 'security', label = 'Segurança (centésimos de %; vale de 2026-W50)', type = 'number', min = 0, max = 10000, default = 3200 },
                { name = 'health', label = 'Saúde (centésimos de %; vale de 2026-W50)', type = 'number', min = 0, max = 10000, default = 2800 },
                { name = 'education', label = 'Educação (centésimos de %; vale de 2026-W50)', type = 'number', min = 0, max = 10000, default = 2200 },
                { name = 'infrastructure', label = 'Infraestrutura (centésimos de %; vale de 2026-W50)', type = 'number', min = 0, max = 10000, default = 1800 },
            },
        },
    }, nav('fiscal')),
}

local function tax(t, label)
    return {
        label = 'Propor: ' .. label,
        action = 'bill.propose',
        params = { kind = 'set_tax_rate', tax = t },
        inputs = {
            { name = 'title', label = 'Título do projeto', type = 'text', default = label },
            { name = 'rate_bps', label = 'Nova alíquota (centésimos de %)', type = 'number', min = 0, max = 10000 },
        },
    }
end

local votes = { { label = 'Placar', value = '9 sim, 5 não, 1 abstenções' } }
do
    local names = {
        { 'Helena Prado', 'Renova San Andreas', 'Sim' }, { 'Marcos Tavares', 'Renova San Andreas', 'Sim' },
        { 'Rita Moreno', 'Partido Popular', 'Sim' }, { 'Caio Duarte', 'Partido Popular', 'Não' },
        { 'Lúcia Ferraz', 'Mercado Livre', 'Não' }, { 'Otávio Reis', 'Mercado Livre', 'Abstenção' },
    }
    for _, n in ipairs(names) do votes[#votes + 1] = { label = ('%s (%s)'):format(n[1], n[2]), value = n[3] } end
end

M.bills = {
    citizenid = CID,
    title = 'Governo de San Andreas: Projetos',
    sections = {
        { title = 'Projeto 7: Reduz o imposto de consumo (em votação)', rows = {
            { label = 'Autor', value = 'Governo' },
            { label = 'Efeito', value = 'Imposto de consumo para 7,00%' },
            { label = 'Votação até', value = '06/12/2026' },
            { label = 'Posição do governo', value = 'a favor' },
            { label = 'Bancada Renova San Andreas (6)', value = 'a favor' },
            { label = 'Bancada Partido Popular (5)', value = 'neutra' },
            { label = 'Bancada Mercado Livre (4)', value = 'contra' },
        } },
        { title = 'Projeto 6: Mais verba para a saúde (aprovado, aguarda sanção)', rows = {
            { label = 'Autor', value = 'Partido Popular' },
            { label = 'Efeito', value = 'Fatias: Segurança 28,00%, Saúde 32,00%, Educação 22,00%, Infraestrutura 18,00%' },
            { label = 'Placar', value = '9 sim, 5 não, 1 abstenções' },
            { label = 'Prazo de sanção', value = '08/12/2026' },
        } },
        { title = 'Voto nominal: projeto 6 (aprovado, aguarda sanção)', rows = votes },
    },
    options = concat({
        {
            label = 'Posição do governo no projeto 7',
            action = 'bill.position',
            params = { bill = 7 },
            inputs = { { name = 'position', label = 'Posição (-1 contra, 0 neutro, 1 a favor)', type = 'number', min = -1, max = 1, default = 1 } },
        },
        { label = 'Sancionar o projeto 6', action = 'bill.sanction', params = { bill = 6 } },
        { label = 'Vetar o projeto 6', action = 'bill.veto', params = { bill = 6 } },
        tax('income', 'imposto de renda'),
        tax('consumption', 'imposto de consumo'),
        {
            label = 'Propor: gasto semanal total',
            action = 'bill.propose',
            params = { kind = 'set_spending_total' },
            inputs = {
                { name = 'title', label = 'Título do projeto', type = 'text', default = 'Gasto semanal' },
                { name = 'weekly_cents', label = 'Gasto semanal (centavos, múltiplo de 100)', type = 'number', min = 0 },
            },
        },
        {
            label = 'Propor: fatias do orçamento',
            action = 'bill.propose',
            params = { kind = 'set_budget_shares' },
            inputs = {
                { name = 'title', label = 'Título do projeto', type = 'text', default = 'Novo orçamento' },
                { name = 'security', label = 'Segurança (centésimos de %)', type = 'number', min = 0, max = 10000 },
                { name = 'health', label = 'Saúde (centésimos de %)', type = 'number', min = 0, max = 10000 },
                { name = 'education', label = 'Educação (centésimos de %)', type = 'number', min = 0, max = 10000 },
                { name = 'infrastructure', label = 'Infraestrutura (centésimos de %)', type = 'number', min = 0, max = 10000 },
            },
        },
    }, nav('bills')),
}

local deputies = {}
do
    local list = {
        { 'Helena Prado', 'Renova San Andreas', 'Los Santos', '5550104411' },
        { 'Marcos Tavares', 'Renova San Andreas', 'Los Santos', '5550104412' },
        { 'Rita Moreno', 'Partido Popular', 'Los Santos', '5550104413' },
        { 'Caio Duarte', 'Partido Popular', 'Sandy Shores', '5550104414' },
        { 'Lúcia Ferraz', 'Mercado Livre', 'Paleto Bay', '5550104415' },
        { 'Otávio Reis', 'Mercado Livre', 'Sandy Shores', 'sem número' },
    }
    for _, d in ipairs(list) do deputies[#deputies + 1] = { label = ('%s (%s, %s)'):format(d[1], d[2], d[3]), value = d[4] } end
end

M.people = {
    citizenid = CID,
    title = 'Governo de San Andreas: Pessoas',
    sections = {
        { title = 'Assembleia (15 deputados)', rows = {
            { label = 'Renova San Andreas', value = '6 cadeiras' },
            { label = 'Partido Popular', value = '5 cadeiras' },
            { label = 'Mercado Livre', value = '4 cadeiras' },
            { label = 'Presidente da assembleia', value = 'Rita Moreno (Partido Popular)' },
        } },
        { title = 'Executivo e municípios', rows = {
            { label = 'Vice-governador', value = 'Antônio Leme (Renova San Andreas)' },
            { label = 'Secretaria: Segurança', value = 'Joana Barros' },
            { label = 'Secretaria: Saúde', value = 'Paulo Sena' },
            { label = 'Secretaria: Educação', value = 'vago' },
            { label = 'Prefeito de Los Santos', value = 'Renata Lima (Partido Popular)' },
            { label = 'Prefeito de Sandy Shores', value = 'Jorge Couto (Mercado Livre)' },
            { label = 'Câmara de Los Santos', value = 'Renova San Andreas 4 · Partido Popular 3 · Mercado Livre 2' },
        } },
        { title = 'Deputados (contato)', rows = deputies },
    },
    options = nav('people'),
}

M.poll = {
    citizenid = CID,
    title = 'Governo de San Andreas: Pesquisa',
    sections = {
        { title = 'Los Santos (pesquisa do governo, 2026-W48)', rows = {
            { label = 'Renda baixa', value = '+22' }, { label = 'Renda média', value = '+15' }, { label = 'Renda alta', value = '+9' },
        } },
        { title = 'Sandy Shores (pesquisa do governo, 2026-W48)', rows = {
            { label = 'Renda baixa', value = '-8' }, { label = 'Renda média', value = '0' }, { label = 'Renda alta', value = '-2' },
        } },
        { title = 'Paleto Bay (pesquisa do governo, 2026-W48)', rows = {
            { label = 'Renda baixa', value = '+5' }, { label = 'Renda média', value = '+2' }, { label = 'Renda alta', value = '-1' },
        } },
    },
    options = nav('poll'),
}

-- Quem não é governador: só as visões públicas, título "(leitura)" e aviso not_governor.
M.bills_readonly = {
    citizenid = 'XYZ789',
    title = 'Governo de San Andreas: Projetos (leitura)',
    sections = { { title = 'Projetos em votação', rows = { { label = 'Em votação', value = 'nenhum projeto em votação' } } } },
    options = nav('bills', true),
    notice = { code = 'not_governor', text = 'Você não é o governador em exercício: o painel fica só de leitura.' },
}

M.ORDER = { 'summary', 'fiscal', 'bills', 'people', 'poll', 'bills_readonly' }

return M
