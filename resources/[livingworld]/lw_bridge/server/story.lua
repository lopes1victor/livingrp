-- Cenas da história (capacidade story; prólogo "A Posse", roteiro v1 §4): comando story.scene e evento
-- story.signal. A lógica fica em modules/story/scene.lua; aqui só natives, net events e o comando do admin.
--  * story.scene: valida, prepara (falas em partes de legenda, roupa em componentes), manda ao cliente e
--    responde quando o cliente aceita a cena (sem ack em lw_story_client_timeout_ms -> failed client_timeout).
--  * Escolha num prompt da cena -> story.signal choice (só uma opção que a cena ofereceu, uma vez).
--  * /lw_prologo pular|encerrar|reiniciar [id do jogador] (ace command.lw_prologo): story.signal do admin.
-- Convars: lw_story_skip_prologue (0: com 1, a cena do prólogo não roda e a ponte manda story.signal
-- skip_all), lw_story_client_timeout_ms (10000), lw_story_outfit_<preset>_<m|f> (JSON, troca a roupa).
local Scene = require 'modules.story.scene'
local Speech = require 'modules.talk.speech'
local Acks = require 'modules.phone.acks'
local uuid = require 'modules.uuid'

local M = {}

---@param deps { emit: fun(type: string, payload: table), dispatcher: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string?, get_source: fun(citizenid: string): integer?, voice?: { enabled: boolean, deliver: fun(src: integer, data: table, speaker: table, text: string) } }
function M.start(deps)
    local skip_prologue = GetConvarInt('lw_story_skip_prologue', 0) == 1
    local timeout_ms = math.max(1000, GetConvarInt('lw_story_client_timeout_ms', 10000))
    local acks = Acks.new(uuid.v4)
    local prompts = Scene.Prompts.new()
    local done = Scene.Done.new()
    local lines = Scene.Lines.new()

    local function outfit_of(preset)
        local override = {}
        for _, sex in ipairs({ 'm', 'f' }) do
            local raw = GetConvar(('lw_story_outfit_%s_%s'):format(preset, sex), '')
            if raw ~= '' then
                local ok, v = pcall(json.decode, raw)
                if ok then override[sex] = v else deps.log('warn', ('lw_story_outfit_%s_%s: JSON inválido, usando o padrão'):format(preset, sex)) end
            end
        end
        return Scene.outfit(preset, override)
    end

    local function plan_line(text, tone, name)
        return Speech.plan({ text = Speech.sanitize(text), tone = tone }, name)
    end

    deps.dispatcher:register_async(Scene.TYPE, function(cmd, complete)
        local scene, why = Scene.parse(cmd.payload)
        if not scene then
            deps.log('warn', ('story.scene recusado: %s'):format(tostring(why)))
            return 'rejected', 'invalid_payload'
        end
        local src = deps.get_source(scene.to_citizenid)
        if not src then return 'ok', 'player_offline', { shown = false } end
        if Scene.skipped_by_convar(scene, skip_prologue) then
            -- Admin desligou o prólogo nesta ponte: nada roda no cliente e o motor encerra a história.
            local p = Scene.signal(scene.to_citizenid, scene.story, 'skip_all', { run_id = scene.run_id })
            if p then deps.emit('story.signal', p) end
            return 'ok', nil, { shown = false, skipped = true }
        end
        local ready = Scene.prepare(scene, plan_line, outfit_of)
        prompts:offer(src, ready)
        done:sent(src, ready)
        lines:offer(src, ready)
        local token = acks:open(src, function(shown) complete('ok', nil, { shown = shown == true }) end)
        SetTimeout(timeout_ms, function()
            if acks:cancel(token) then complete('failed', 'client_timeout') end
        end)
        TriggerClientEvent('lw_bridge:story:scene', src, token, ready)
        return nil
    end)

    RegisterNetEvent('lw_bridge:story:ack', function(token, shown)
        acks:resolve(token, source, shown == true)
    end)

    -- Escolha do jogador num prompt. O cliente manda só os ids; quem escolhe vem do source.
    RegisterNetEvent('lw_bridge:story:choice', function(run_id, prompt_id, option)
        local src = source
        local citizenid = deps.get_citizenid(src)
        if not citizenid then return end
        local story = prompts:take(src, run_id, prompt_id, option)
        if not story then return end
        local p = Scene.signal(citizenid, story, 'choice', { run_id = run_id, prompt_id = prompt_id, option = option })
        if p then deps.emit('story.signal', p) end
    end)

    -- Fala de cena com voz (revisão do PR 118, R1): o cliente pede pelo índice da operação; o texto e o nome
    -- vêm da cena guardada aqui. Vai pelo caminho da conversa presencial (áudio, ordem e fila do jogador).
    -- ped_local é o ped da cena NESTE cliente (não é de rede): só volta para ele.
    RegisterNetEvent('lw_bridge:story:line', function(run_id, seq, index, ped_local)
        local src = source
        local data, speaker, text = lines:take(src, run_id, seq, index)
        if not data then return end
        data.ped_local = math.tointeger(ped_local)
        if deps.voice and deps.voice.enabled then
            deps.voice.deliver(src, data, speaker, text)
        else
            TriggerClientEvent('lw_bridge:talk:say', src, data)
        end
    end)

    -- Fim de uma cena no cliente (rodou até o fim, sem ser cortada): story.signal scene_done. Só de uma
    -- cena que este jogador recebeu, uma vez; o motor espera por ele para avançar o passo pela posição.
    RegisterNetEvent('lw_bridge:story:done', function(run_id, seq)
        local src = source
        local citizenid = deps.get_citizenid(src)
        if not citizenid then return end
        local story = done:take(src, run_id, seq)
        if not story then return end
        local p = Scene.signal(citizenid, story, 'scene_done', { run_id = run_id, seq = seq })
        if p then deps.emit('story.signal', p) end
    end)

    -- Admin: /lw_prologo pular|encerrar|reiniciar [id do jogador]. Restrito (ace command.lw_prologo).
    RegisterCommand('lw_prologo', function(src, args)
        local kind = Scene.ADMIN[args[1] or '']
        local target = tonumber(args[2]) or src
        local function reply(msg)
            if src == 0 then print('[lw_bridge] ' .. msg) else lib.notify(src, { title = 'Prólogo', description = msg, type = 'inform' }) end
        end
        if not kind then
            reply('uso: /lw_prologo pular|encerrar|reiniciar [id do jogador]')
            return
        end
        local citizenid = target and target > 0 and deps.get_citizenid(target) or nil
        if not citizenid then
            reply('jogador não encontrado (informe o id de quem está online)')
            return
        end
        local p = Scene.signal(citizenid, Scene.PROLOGUE, kind)
        if not p then return end
        deps.emit('story.signal', p)
        deps.log('info', ('prólogo: admin %s mandou %s para %s'):format(tostring(src), kind, citizenid))
        reply(('pedido enviado: %s'):format(args[1]))
    end, true)

    -- Criação do personagem (illenium-appearance): o cliente só começa a cena depois dela. Os dois eventos
    -- são do próprio illenium (só a criação do primeiro personagem troca o routing bucket); aqui só escuta.
    RegisterNetEvent('illenium-appearance:server:ChangeRoutingBucket', function()
        TriggerClientEvent('lw_bridge:story:creating', source, true)
    end)
    RegisterNetEvent('illenium-appearance:server:ResetRoutingBucket', function()
        TriggerClientEvent('lw_bridge:story:creating', source, false)
    end)

    AddEventHandler('playerDropped', function()
        prompts:forget(source)
        done:forget(source)
        lines:forget(source)
    end)

    deps.log('info', ('cenas da história: ligadas (pular prólogo: %s)'):format(skip_prologue and 'sim' or 'não'))
end

return M
