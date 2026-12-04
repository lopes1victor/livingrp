-- Gera o JSON dos modelos de tela das amostras (tests/fixtures/gov_panels_v2.lua, e um painel do motor antigo) pelo MESMO
-- modules/gov/view.lua do jogo, para a prévia docs/preview/painel-governo.html. Uso (na raiz do
-- recurso, com a imagem de testes):
--   docker run --rm -v "<recurso>:/work:ro" lw-bridge-tests:lua5.4 lua tests/gen_preview.lua
-- e cole a saída no bloco <script id="lw-gov-sample"> da prévia.
package.path = './?.lua;' .. package.path
local View = require 'modules.gov.view'
local P = require 'tests.fixtures.gov_panels_v2'
local Legacy = require 'tests.fixtures.gov_panels'

local function is_array(t)
    local n = 0
    for _ in pairs(t) do n = n + 1 end
    for i = 1, n do if t[i] == nil then return false end end
    return true
end

local function enc(v)
    local t = type(v)
    if t == 'nil' then return 'null' end
    if t == 'boolean' then return tostring(v) end
    if t == 'number' then return math.type(v) == 'integer' and tostring(v) or ('%.14g'):format(v) end
    if t == 'string' then
        return '"' .. v:gsub('[%c"\\]', function(c)
            local map = { ['"'] = '\\"', ['\\'] = '\\\\', ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' }
            return map[c] or ('\\u%04x'):format(c:byte())
        end) .. '"'
    end
    if is_array(v) then
        local out = {}
        for _, x in ipairs(v) do out[#out + 1] = enc(x) end
        return '[' .. table.concat(out, ',') .. ']'
    end
    local keys = {}
    for k in pairs(v) do keys[#keys + 1] = tostring(k) end
    table.sort(keys)
    local out = {}
    for _, k in ipairs(keys) do out[#out + 1] = enc(k) .. ':' .. enc(v[k]) end
    return '{' .. table.concat(out, ',') .. '}'
end

local out = {}
for _, k in ipairs(P.ORDER) do out[#out + 1] = enc(k) .. ':' .. enc(View.build(P[k])) end
-- Motor antigo (sem o campo data): a NUI cai nos blocos de texto.
out[#out + 1] = enc('legacy_summary') .. ':' .. enc(View.build(Legacy.summary))
io.write('{', table.concat(out, ',\n'), '}\n')
