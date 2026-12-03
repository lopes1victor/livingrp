-- Guarda de segurança: a ponte nunca executa código vindo do motor.
-- Varre o código do recurso (exceto tests/) atrás de primitivas de execução dinâmica.
local FORBIDDEN = {
    -- chamadas globais (não pega métodos como Config.load / obj:load)
    '[^%w_%.:]load%s*%(',
    '[^%w_%.:]loadstring%s*%(',
    '[^%w_%.:]dofile%s*%(',
    '[^%w_%.:]loadfile%s*%(',
    '_G%s*%[',
    'ExecuteCommand',
    'os%.execute',
    'io%.popen',
}

local function lua_files()
    local p = io.popen("find . -name '*.lua' -not -path './tests/*'")
    local files = {}
    for line in p:lines() do files[#files + 1] = line end
    p:close()
    return files
end

describe('segurança do código da ponte', function()
    it('encontra os arquivos do recurso', function()
        assert.is_true(#lua_files() >= 10)
    end)

    it('a guarda detecta os padrões (teste do próprio teste)', function()
        local bad = { 'local f = load(body)', 'x=loadstring(s)', 'ExecuteCommand(cmd.payload.text)', '_G[name]()' }
        for _, line in ipairs(bad) do
            local hit = false
            for _, pat in ipairs(FORBIDDEN) do
                if ('\n' .. line):find(pat) then hit = true end
            end
            assert.is_true(hit, line)
        end
        assert.is_nil(('\nConfig.load(x)'):find(FORBIDDEN[1]))
    end)

    for _, f in ipairs(lua_files()) do
        it('sem execução dinâmica de código em ' .. f, function()
            local fh = assert(io.open(f, 'r'))
            local src = '\n' .. fh:read('a')
            fh:close()
            for _, pat in ipairs(FORBIDDEN) do
                assert.is_nil(src:find(pat), ('%s contém padrão proibido %s'):format(f, pat))
            end
        end)
    end

    it('token não aparece em logs: nenhum print/log concatena cfg.token', function()
        for _, f in ipairs(lua_files()) do
            local fh = assert(io.open(f, 'r'))
            local src = fh:read('a')
            fh:close()
            for line in src:gmatch('[^\n]+') do
                if line:find('print%(') or line:find('log%(') then
                    assert.is_nil(line:find('token', 1, true) and line:find('cfg%.token'), f .. ': ' .. line)
                end
            end
        end
    end)
end)
