# ADR 0005 — Voz com o NPC (ligação e conversa falada)

- Status: **proposto** (spike para F2-07; item D5 do `docs/BACKLOG.md`, opcional no MVP)
- Data: 2026-12-03 (revisão 2, após a revisão independente do PR #12)
- Contexto no plano: PLAN.md §1 passo 3 ("voz fica para depois"), §3 (IA propõe, regras validam; custo de IA limitado), §5; documento §8 ("voz natural é desejável; texto pode servir de fallback"; "transcrição, IA, voz sintetizada e controle do FiveM devem ser componentes separados"), §15 (orçamento mensal de IA), §18 (custo de voz e latência), §20 (política de privacidade de gravações de voz); ADR 0003 (telefonia via npwd, ligação auto-recusada no MVP); ADR 0004 (pipeline de entrada, `Validator`, `ReplyGuard`, orçamento de IA).
- **Emenda 1 (PR #56, decisão do usuário, 03/12/2026):** o padrão passa a ser o **jogador falar** (push-to-talk + STT) e o **NPC responder em texto ou legenda**, no celular e cara a cara. A voz sintetizada (TTS) fica opcional e desligada (`LW_VOICE_TTS_ENABLED=false`). Seções alteradas: §2 (degrau **V2-texto** e §2.0), §2.3 (reserva só de STT), §2.3b (sessão cara a cara, nova), §2.4, §2.5, §2.6 (fallback sem TTS), §4 (configuração), §5 itens 3, 4, 6 e 7, §6 (evento `voice.proximity.request`) e §10 (testes 10, 13 e 14).
- Decisões da guardiã já incorporadas: (1) a tela de ligação é UI própria da `lw_bridge`, sem editar `config.json` nem código do npwd; (2) com voz ligada a ponte usa `phone.call.inbound` com `outcome: "voice_requested"` no lugar do SMS fixo; sem voz, mantém o SMS.

## 1. Contexto

No MVP (ADR 0003, decisão 5) a ligação para um número de NPC cai como "indisponível" e o NPC responde por SMS. O documento quer, depois, conversa por voz: o jogador liga para o Carlos (ou fala com ele quando o NPC está materializado ao lado) e ouve uma resposta falada.

Isso exige quatro peças:

1. **Captar** a fala do jogador e levá-la a um serviço de transcrição (STT).
2. **Decidir** o que o NPC responde — o pipeline do ADR 0004, que recebe texto. A voz só troca a origem do texto.
3. **Sintetizar** a resposta (TTS).
4. **Tocar** o áudio para o jogador, no celular ou perto do ped.

### 1.1 O que o pma-voice instalado permite (confirmado no código)

| Item | Onde | O que mostra |
|---|---|---|
| Versão | `resources/[voice]/pma-voice/fxmanifest.lua` | pma-voice **7.0.1**, "VOIP built using FiveM's built in mumble" |
| Chamada no servidor | `resources/[voice]/pma-voice/server/module/phone.lua` | Um "call channel" é um conjunto de **server IDs de jogadores** (`callData[callChannel][source]`). O único export de servidor é `setPlayerCall` (l. 72); `addPlayerToCall`/`removePlayerFromCall` são funções globais internas. |
| Chamada no cliente | `resources/[voice]/pma-voice/client/module/phone.lua` | Exports `setCallChannel`/`SetCallChannel`, `addPlayerToCall`, `removePlayerFromCall`; liga a voz entre server IDs (`toggleVoice`) e limpa/recria os alvos (`MumbleClearVoiceTargetPlayers`). O npwd usa `exports['pma-voice']:setCallChannel`. |
| Config | `voice.cfg` **na raiz do server-data** (versionado; carregado por `exec voice.cfg` no `server.cfg.example`) | `voice_useNativeAudio true`, `voice_enableCalls 1`, `voice_enableSubmix 1`; `voice_externalAddress`/`voice_externalPort` comentados (Mumble embutido). |

Conclusão: **o pma-voice não tem participante não jogador**. Não há export para injetar áudio numa chamada nem para ouvir a voz de um jogador no servidor. O servidor FiveM não produz nem recebe áudio.

### 1.2 O npwd instalado **já capta microfone** (notas de voz)

| Evidência | Onde |
|---|---|
| A NUI do npwd chama `navigator.mediaDevices.getUserMedia({audio:true})` e grava com `MediaRecorder` | `resources/[npwd]/npwd/dist/html/assets/index-ebf41f23.js` |
| A nota é enviada como mensagem com `embed: JSON.stringify({ type: "audio", ... })` (com a URL do arquivo) | mesmo arquivo (`SEND_MESSAGE`) |
| Upload para **terceiro**: `"voiceMessage": { "enabled": true, "url": "https://api.fivemanage.com/api/audio", "authorizationHeader": "Authorization", "returnedDataIndexes": ["url"] }` | `resources/[npwd]/npwd/config.json`, l. 103–108 |
| Token do upload pela convar `NPWD_AUDIO_TOKEN`, hoje vazia | `server.cfg.example` (`set NPWD_AUDIO_TOKEN ""`) |
| O `onMessage` do npwd entrega `is_embed` e `embed` ao handler da ponte | ADR 0003, tabela de exports |

Consequências:
- `getUserMedia` **funciona** na NUI desta instalação (outro recurso já usa). O risco do caminho A cai; o que continua limitado é a escolha do dispositivo (a NUI usa o microfone padrão do Windows, segundo um dev da Cfx no [fórum](https://forum.cfx.re/t/cant-access-manage-media-devices-via-nui-possibly-intentional/2106275), post de 2021).
- **Fato de privacidade, independente deste ADR:** quando alguém preencher `NPWD_AUDIO_TOKEN`, as notas de voz dos jogadores (entre jogadores, não só com NPC) passam a ir para a fivemanage, com retenção que o servidor não controla. Isso precisa constar na política de privacidade do servidor (documento §20) **antes** de ligar o token, haja ou não voz com NPC. Registrado em §5 e §9.

### 1.3 Caminhos para captar a fala do jogador

| Caminho | Como seria | Avaliação |
|---|---|---|
| **A. NUI própria com `getUserMedia`** | Tela de ligação da `lw_bridge` grava em push-to-talk e envia ao `voice-gateway` por WebSocket | Viável (§1.2). Controle total de retenção (nada guardado). Precisa do spike S1 para foco da NUI com o celular aberto e latência. **Caminho preferido para V2.** |
| **B. Mumble externo + robô** | Trocar o Mumble embutido por um externo (Murmur/[Zumble](https://docs.qbox.re/dashboard/zumble)) e conectar um robô | Mexe na voz de todos os jogadores; o robô não tem server ID e disputaria os voice targets que o pma-voice recria. Só se A falhar, com ADR próprio. |
| **C. Sem captação** | O jogador escreve; o NPC fala | Sem risco técnico nem dado de voz do jogador. É o V1. |
| **D. Nota de voz do npwd** | O jogador grava uma nota no app Mensagens para o número do NPC; o `onMessage` recebe `embed.type = "audio"` com a URL; o motor baixa e transcreve de forma assíncrona; responde por texto (V0) ou por nota/TTS | **Não exige NUI nossa nem edição de terceiros.** Porém: o áudio já está guardado na fivemanage (retenção fora do nosso controle), só funciona com `NPWD_AUDIO_TOKEN` configurado, não é conversa em tempo real, e o motor teria de baixar uma URL de terceiro (lista permitida de host). Útil como **V1.5 opcional**, não como base de V2. |

### 1.4 Caminhos para tocar a fala do NPC

- **Celular:** áudio na NUI da `lw_bridge` (2D, volume da chamada), na tela "Em ligação com Carlos".
- **Presencial (NPC materializado):** o mesmo áudio com volume atenuado pela distância ao ped, calculado no cliente a cada 100 ms. Sem 3D real (submix do pma-voice é só para jogadores).

### 1.5 A tela de ligação

O npwd não deixa um número não jogador "atender" (ADR 0003: `onCall` só tem `reply`/`next`/`exit`/`forward`, e `forward` vai só para número de jogador). **Decisão da guardiã:** tela própria da `lw_bridge`, aberta quando o motor decide atender (o npwd mostra "indisponível" e fecha; a nossa tela abre em seguida). App externo do npwd exigiria editar `config.json` (`"apps": [...]`) e está fora. O spike S1 testa o foco (`SetNuiFocus`) com o celular do npwd aberto.

## 2. Decisão

Voz entra em **degraus**, cada um com portão de custo e de experiência. A voz **não cria um caminho paralelo de decisão**: toda fala vira um evento em `world_events` e passa pelo mesmo pipeline do ADR 0004.

| Degrau | O jogador | O NPC | Captação | Pré-requisito |
|---|---|---|---|---|
| **V0 (MVP, já decidido)** | escreve no npwd | responde por SMS | nenhuma | ADR 0003 |
| **V2-texto (padrão, Emenda 1)** | **fala** em push-to-talk: na tela de ligação (celular) ou cara a cara com o NPC materializado (§2.3b) | responde em **texto/legenda** (sem TTS) | caminho A (NUI da `lw_bridge`, tecla própria) | spike S1; consentimento; maioridade; `voice-gateway` só com STT; orçamento de STT. **Não depende de V1 nem de TTS.** |
| **V1 — NPC fala (opcional)** | escreve na tela de ligação (ou no npwd) | **fala** (TTS) com legenda | nenhuma | `LW_VOICE_TTS_ENABLED=true`; `voice-gateway` com TTS; orçamento de TTS |
| **V1.5 (opcional) — nota de voz** | manda nota de voz no npwd | responde por texto ou nota | **do npwd** (fivemanage) | política de privacidade cobrindo o npwd; `NPWD_AUDIO_TOKEN`; STT |
| **V2 — conversa falada (opcional)** | **fala** em push-to-talk | **fala** (TTS) com legenda | caminho A | V2-texto; `LW_VOICE_TTS_ENABLED=true`; orçamento de TTS |

### 2.0 Padrão: V2-texto (Emenda 1)

- **Celular:** o fluxo do §2.4 com o passo 3 do V2 (PTT → `voice-gateway` → `voice.transcript`) e **sem o passo 5** (TTS). O NPC responde com `voice.play` só com texto (legenda na tela de ligação).
- **Cara a cara:** sessão `mode: "proximity"`, aberta pela regra do §2.3b. A legenda é desenhada pela `lw_bridge` sobre o ped ou na tela.
- **Entrada:** a transcrição entra em `/v1/voice/events` pelo mesmo pipeline do ADR 0004 (§2.2). Nada de caminho paralelo.
- **Percepção (ADR 0004 §1 item 5):** a fala vira memória **só do NPC alvo** da sessão, com `source = 'conversation:<event>'` e o jogador como interlocutor. Outros NPCs materializados por perto **não** "ouvem" por este caminho. Uma regra futura de testemunha pode mudar isso, em ADR próprio.
- **V0 continua:** escrever no npwd e receber SMS segue funcionando como alternativa.
- O `voice-gateway` pode subir só com o `SttProvider`. O orçamento de STT usa os tetos de voz que já existem (`voice:global` e `voice:player`, com falha fechada sem preço; §4, nota da F2-12).

### 2.1 Componentes

```
NUI lw_bridge ──texto (V1) / áudio PTT (V2)──► lw_bridge (servidor) ──evento──► engine /v1/bridge/events
      ▲                         │                                                    │
      │                         └─ V2: áudio vai direto ao voice-gateway (wss) ──► gateway ──transcrição──► engine /v1/voice/events
      │                                                                                                         │
      └──────────── URL de áudio assinada ◄── gateway ◄── texto já aprovado pelo ReplyGuard ◄── pipeline ADR 0004
```

- **`voice-gateway`** (Node/TS, pasta `voice/`, processo próprio): adaptadores `SttProvider`/`TtsProvider`, **modelo e provedor sempre por env** (`LW_VOICE_STT_PROVIDER`, `LW_VOICE_STT_MODEL`, `LW_VOICE_TTS_PROVIDER`, `LW_VOICE_TTS_MODEL`, `LW_VOICE_TTS_VOICE_ID`), nunca fixos no código. Sem regra de negócio. Áudio só em memória.
- **Motor:** dono da sessão, da decisão de atender, do orçamento e do pipeline.
- **Ponte (Lua):** abre/fecha a tela, repassa texto e estado, toca a URL. Não fala com provedores, não recebe chaves.

### 2.2 Entrada de uma fala: sempre pelo pipeline do ADR 0004

Cada fala do jogador (V1 escrita, V1.5 nota, V2 transcrição) vira **primeiro** uma linha em `world_events`, com `id` único, e só então segue:

| Passo do ADR 0004 | Como a voz entra |
|---|---|
| §4.1 passo 1 — grava em `world_events` | V1: evento `voice.utterance` pela ponte (`POST /v1/bridge/events`). V2: evento `voice.transcript` pelo gateway (`POST /v1/voice/events`, mesmo formato e mesma idempotência por `id`). V1.5: o próprio `phone.message.inbound` com `has_embed`; a transcrição gera `voice.transcript` com `caused_by = 'event:<id da mensagem>'`. |
| §4.1 passo 3 — `InboundRouter` | Roteia por **sessão**: `session_id` → `voice_sessions.citizen_id` (NPC) e `voice_sessions.player_citizenid`. Sessão inexistente, fechada, expirada ou de outro jogador ⇒ `agent.inbound_ignored`. Para V1.5, roteia por `to_number` como hoje. |
| §4.1 passo 4 — dedupe | `agent_decisions.inbound_event_id UNIQUE`, igual. |
| §4.1 passo 5 — ordem por NPC | mesmo `pg_advisory_xact_lock`. |
| §4.2 — `ContextAssembler` | `message.text` = texto da fala, **truncado em 500 caracteres** e delimitado como dado não confiável, igual à mensagem do npwd. |
| §4.3–4.5 — parser, `Validator`, `DecisionCommitter` | sem mudança. |
| §6 — `ReplyComposer` + **`ReplyGuard`** | **Obrigatório antes do TTS**: o gateway só recebe texto que já passou pelo `ReplyGuard` e foi gravado. Texto rejeitado vira o template, e é o template que vai ao TTS. |
| §9 — `MemoryWriter` | `source = 'conversation:<event>'` (vocabulário `memories_source_vocab` sem mudança). O **canal** (`sms`, `voice_text`, `voice_note`, `voice_ptt`) vai num campo novo `world_events.payload.channel` e em `agent_decisions.channel`, não em `source`. |

Regras de identidade:
- O `citizenid` do jogador **nunca vem da NUI**. A ponte o deriva do `source` do evento de rede (`exports.qbx_core:GetPlayer(source)`), como faz com `from_number` no ADR 0003.
- O motor confere que `session_id` pertence a esse `citizenid` e que a sessão está `open` e não expirada.
- No V2, o gateway só aceita áudio com o `session_token` (ver §2.5), e manda ao motor o `session_id` e o `utterance_id` do token, não do cliente.

### 2.3 "O NPC atende?" é regra determinística

Quando chega `phone.call.inbound` com `outcome: "voice_requested"`, o motor decide **por regra fixa** (função pura, testada, sem LLM):

```
atende ⇔ LW_VOICE_ENABLED
       ∧ evento recebido em até LW_VOICE_ANSWER_MAX_AGE_S (padrão 8 s) do occurred_at
       ∧ NPC contratável com o número e vivo
       ∧ disponibilidade do NPC (mesmas regras R0x do Validator do ADR 0004: expediente, tarefa de deslocamento ativa, contrato)
       ∧ nenhuma sessão de voz aberta para este jogador nem para este NPC
       ∧ reserva de orçamento de voz para a sessão mínima (§4) bem-sucedida
```

Com `LW_VOICE_TTS_ENABLED=false` (padrão), a sessão mínima reserva **só STT** (§4). Sem consentimento, sem maioridade ou sem microfone, a sessão abre com `capture: "none"` (texto; §2.6) e não reserva STT.

- Atende ⇒ cria `voice_sessions` e emite `voice.session.open`.
- Não atende ⇒ emite `phone.send_message` com o template "não posso atender agora" (o mesmo efeito visível do V0).
- Evento velho (além de `LW_VOICE_ANSWER_MAX_AGE_S`) ⇒ **nunca abre sessão**; responde por `phone.send_message`.

### 2.3b Sessão cara a cara (`mode: "proximity"`)

**O que abre:** o jogador aperta a tecla de PTT da `lw_bridge` (tecla própria, diferente da do pma-voice; §5 item 6) sem sessão aberta. A ponte emite `voice.proximity.request`:
- `citizenid`, a posição e o heading do jogador são derivados **no servidor da ponte** a partir do `source` (`GetPlayerPed(source)`), nunca da NUI;
- `nearby_npcs: [{ citizen_id, coords:{x,y,z}, heading }]`: as entidades do Living World num raio de `2 × LW_VOICE_PROX_RADIUS_M` em volta do jogador, lidas pelo **servidor da ponte** no **registro de entidades** (`handles[citizen_id]`, o mesmo registro do ADR 0002 §3.1) com `GetEntityCoords`/`GetEntityHeading` **no instante do PTT**. Nunca vêm de state bag nem da NUI. É o mesmo nível de confiança de `player_coords`;
- `suggested_citizen_id` é opcional: a ponte pode sugerir o NPC mais próximo, porque isso é consulta física. **A sugestão não decide nada** (ADR 0002: Lua não decide negócio).

**Pedido atrasado:** o motor descarta o pedido recebido mais de `LW_VOICE_PROX_REQUEST_MAX_AGE_S` (padrão 3 s) depois do `occurred_at` (`agent.inbound_ignored`, motivo `stale_request`), como o `LW_VOICE_ANSWER_MAX_AGE_S` do telefone. Assim, um pedido que ficou na fila com o motor lento não abre sessão com o jogador já longe.

**Alvo, por regra determinística no motor** (função pura, testada, sem LLM):

```
candidatos = entradas de nearby_npcs cujo citizen_id, no estado do PRÓPRIO motor,
    é NPC com entidade materializada (último npc.entity.state ∉ {dematerialized, left_relevance, ped_dead})
  ∧ o mesmo citizen_id não aparece duas vezes em nearby_npcs (o motor não guarda handles: a posse
    da entidade é a da ponte, e o motor confia só no próprio estado de materialização)
  ∧ status vivo
  ∧ distância(player_coords, coords da entrada) ≤ LW_VOICE_PROX_RADIUS_M (padrão 4 m)
  ∧ ângulo entre o heading do jogador e a direção ao NPC ≤ LW_VOICE_PROX_CONE_DEG / 2 (cone padrão de 60°)
alvo = o candidato de menor distância (empate: menor citizen_id)
```

- As posições são as do instante do PTT, lidas pelo servidor da ponte. Por isso não há exigência de idade do último `npc.entity.state`: um NPC parado há minutos ao lado do jogador (o `arrived` de quem chegou, quem espera com o carro estacionado, quem está a pé) é candidato. O `npc.entity.state` só diz se a entidade está materializada, não onde ela está agora.
- O critério é **materializado e vivo**, não a camada C do ADR 0007. Com a camada C cheia, um NPC físico ao lado do jogador ainda pode estar em B e continua sendo alvo válido. Abrir a sessão é sinal de conversa (`voice.*`) e o leva para C quando houver vaga.
- Entrada de `nearby_npcs` que o motor não reconhece como materializada, viva e dona da entidade é descartada e conta só em métrica.

- **Nenhum candidato:** a fala é **ignorada** (`agent.inbound_ignored`, motivo `no_proximity_target`). Não abre sessão, não capta áudio, não há resposta.
- **Mais de um candidato:** vale o mais próximo. Se a sugestão da ponte for outro NPC, ela é descartada e o motor registra a divergência só em métrica.

**Abre** ⇔ `LW_VOICE_ENABLED` ∧ alvo definido ∧ nenhuma sessão de voz aberta para este jogador nem para o alvo ∧ disponibilidade do NPC (mesmas regras R0x do §2.3) ∧ reserva da sessão mínima de STT (§4). Para o modo texto (`capture: "none"`), basta a mesma regra sem a reserva de STT.

- Abre ⇒ grava `voice_sessions` (`mode = 'proximity'`, `citizen_id` = alvo) e emite `voice.session.open` com `capture: "ptt"` (ou `"none"`).
- A captação só começa **depois** de `voice.session.open` chegar. O áudio do primeiro aperto anterior a isso não é enviado.
- **Fecha** (`voice.session.close`) quando: a distância entre o jogador e o NPC alvo, **ambos medidos pelo servidor da ponte** (ped do `source` e `handles[citizen_id]`, a cada 1 s), fica **maior que `2 × LW_VOICE_PROX_RADIUS_M`** por mais de `LW_VOICE_PROX_LEAVE_S` (padrão 3 s). Os dois valores vão no `voice.session.open`, e a ponte só mede e avisa com `voice.session.state` `out_of_range`, **uma vez por sessão** (o motor deduplica por `session_id`). Quem fecha é o motor. Também fecha quando chega `npc.entity.state` `dematerialized`, `left_relevance` ou `ped_dead`; passam `LW_VOICE_PROX_IDLE_S` (padrão 30 s) sem fala; ou vale qualquer regra de fim do §2.4 passo 7.
- Cada fala dentro da sessão segue o §2.2 (roteamento por `session_id`). O alvo não é recalculado no meio da sessão.

### 2.4 Fluxo de um turno (V1)

1. Jogador liga para `5550100001`. A ponte não espera o motor durante a chamada (ADR 0003): faz `next()` e emite `phone.call.inbound`.
   - Voz ligada **e** motor saudável (§2.6) ⇒ **sem** `reply`, `outcome: "voice_requested"`.
   - Caso contrário ⇒ `reply` com o SMS fixo e `outcome: "auto_declined"` (V0 exato).
   Este ADR **revoga a premissa do ADR 0003 (decisão 5)** de "nunca ida e volta durante a chamada" **só no modo de voz**; sem voz, a premissa vale.
2. Motor decide (§2.3). Se atende, `voice.session.open`; a ponte abre a tela.
3. Jogador escreve; a ponte emite `voice.utterance { session_id, utterance_id, text }` (com `citizenid` derivado do `source`).
4. Pipeline do ADR 0004 (§2.2) grava a `Decision`; `ReplyComposer` + `ReplyGuard` produzem o texto final.
5. Motor reserva orçamento de TTS (§4), chama `POST /tts { session_id, utterance_id, text }` no gateway e recebe `{ audio_url, duration_ms, chars }`; confirma a reserva com os caracteres reais.
   Com `LW_VOICE_TTS_ENABLED=false` (padrão), **este passo não existe**: não há reserva de TTS nem chamada a `/tts`.
6. Motor emite `voice.play { session_id, utterance_id, text, audio_url }`; a NUI toca e mostra a legenda. Com TTS desligado, `voice.play { session_id, utterance_id, text }` sem `audio_url` (só legenda).
7. Fim (jogador, NPC, `LW_VOICE_MAX_SESSION_S`, orçamento, expiração do token) ⇒ `voice.session.close`.

V2 troca o passo 3: a NUI manda o áudio PTT ao gateway (`wss://.../stt`, com o token); o gateway transcreve e envia `voice.transcript { id, session_id, utterance_id, text, confidence, audio_seconds }` ao motor.

### 2.5 Habilitação, token e logs

- **Uma chave por lado, com nome igual:** motor `LW_VOICE_ENABLED` (env), ponte `lw_voice_enabled` (convar). Tabela de combinações:

| Ponte | Motor | Resultado |
|---|---|---|
| off | qualquer | V0 (SMS fixo, `auto_declined`) |
| on | off | ponte manda `voice_requested`; motor responde com `phone.send_message` (o jogador recebe **um** SMS, do motor) e loga `voice.disabled_in_engine` uma vez por hora |
| on | on | V1/V2 |

- **TTS:** `LW_VOICE_TTS_ENABLED` (env do motor, padrão `false`). Desligado ⇒ o motor nunca chama `/tts`, o `voice.play` sai sem `audio_url` e o `voice-gateway` pode subir sem `TtsProvider`. Ligar o TTS não muda nenhuma outra regra deste ADR.
- **`session_token`:** JWT curto assinado pelo motor (`LW_VOICE_TOKEN_SECRET`, compartilhado só com o gateway), com `session_id`, `citizenid`, `utterance_seq_max`, `exp` = abertura + `LW_VOICE_MAX_SESSION_S` (padrão 180 s). Como `voice.session.open` fica persistido em `bridge_commands.payload`, o token **expira antes de qualquer reentrega útil**: o comando tem `deadline` = abertura + 10 s, e após reinício a ponte recebe `failed deadline` em vez de abrir uma sessão velha. Reabrir exige nova ligação (celular) ou um novo `voice.proximity.request` (cara a cara).
- **Logs:** nem a ponte, nem o motor, nem o gateway logam `session_token`, `audio_url` assinada, texto de fala ou áudio. Logs têm `session_id`, `utterance_id`, durações, caracteres e custo. O payload persistido em `bridge_commands` é a única cópia do token e já expirou quando alguém o lê.

### 2.6 Fallback (sempre por texto)

| Situação | Comportamento |
|---|---|
| Motor fora ou lento, visto pela ponte (último `GET /v1/health` falhou, ou fila de eventos > `lw_voice_max_queue`, padrão 5, ou evento mais velho na fila > 5 s) | Ponte manda o SMS fixo e `auto_declined` (V0), sem `voice_requested` |
| Motor recebe `voice_requested` velho (> `LW_VOICE_ANSWER_MAX_AGE_S`) | `phone.send_message` com o template; nunca abre sessão |
| TTS desligado (`LW_VOICE_TTS_ENABLED=false`, padrão) | comportamento normal, não é falha: `voice.play` só com texto, sem chamar `/tts` |
| TTS ligado, mas falha ou passa de `LW_VOICE_TTS_TIMEOUT_MS` (4000) | `voice.play` sem `audio_url` (só legenda) |
| STT falha, vazia ou `confidence` < `LW_VOICE_STT_MIN_CONFIDENCE` (V2) | "Não entendi, pode repetir ou escrever?" (template) |
| Orçamento de voz esgotado | não abre sessão de captação. No **celular**, as abertas são fechadas no próximo turno com a legenda "a ligação caiu" e o resto segue por SMS. No **cara a cara**, a sessão aberta é fechada no próximo turno e o jogador pode seguir pela caixa de texto da `lw_bridge` (sessão `capture: "none"`, sem custo de STT) |
| Sem consentimento ou sem declaração de maioridade | **texto, sem TTS**: no celular, escrever na tela de ligação e receber legenda (sessão com `capture: "none"`) ou o V0 no npwd; **cara a cara**, uma caixa de texto da `lw_bridge` (`voice.utterance`, `channel: "voice_text"`, alvo pela regra do §2.3b) ou o V0 no npwd |
| Microfone indisponível | o mesmo fallback de texto acima, com aviso uma vez |
| Gateway fora | sessão com captação não abre (a reserva da sessão mínima inclui um `GET /health` do gateway); o fallback de texto acima continua disponível |

A conversa (o texto) é sempre gravada pelo motor como memória do NPC, seja qual for o canal.

## 3. Provedores candidatos

Preços de lista em USD, **conferidos em 2026-12-03** nas páginas oficiais indicadas (a revisão do PR #12 conferiu os mesmos valores). Preços e modelos mudam: ficam em env, e a implementação confere de novo.

### 3.1 STT (V1.5 e V2)

| Provedor / modelo | Preço | Observações |
|---|---|---|
| Deepgram Nova-3, streaming | **US$ 0,0048/min** monolíngue, **US$ 0,0058/min** multilíngue — **preço promocional**; o anterior era US$ 0,0077 e US$ 0,0092 ([pricing](https://deepgram.com/pricing)) | Orçar com o preço cheio. Não retenção: `mip_opt_out=true` ([MIP](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program)). |
| OpenAI `gpt-transcribe` / `gpt-live-transcribe` | ~US$ 0,0045/min / ~US$ 0,017/min ([pricing](https://developers.openai.com/api/docs/pricing)) | `gpt-4o-mini-transcribe` e `gpt-4o-transcribe` desligam em **2027-02-26** ([deprecations](https://developers.openai.com/api/docs/deprecations)); não usar. |
| Azure AI Speech, tempo real | valores pagos não aparecem na página; grátis 5 h/mês ([pricing](https://azure.microsoft.com/pricing/details/speech/)) | Conferir na calculadora. |
| Whisper local (GPU própria) | custo de máquina | Sem transferência internacional (§5). |

### 3.2 TTS (V1 em diante)

| Provedor / modelo | Preço | Observações |
|---|---|---|
| ElevenLabs Flash/Turbo | **US$ 0,04/1k caracteres** ([pricing](https://elevenlabs.io/pricing/api)) | ~75 ms do modelo, sem contar rede. **Zero Retention Mode só para clientes enterprise selecionados** ([doc](https://elevenlabs.io/docs/developers/resources/zero-retention-mode)): no plano comum, o texto enviado pode ser retido. |
| ElevenLabs Multilingual v2 / v3 | **US$ 0,08/1k** | Melhor pt-BR provável; v3 Conversational ~280 ms. O S2 decide se Flash basta, porque o custo dobra. |
| OpenAI `gpt-4o-mini-tts` | US$ 0,60/1M tokens de texto + US$ 12/1M tokens de áudio | **Desliga em 2027-01-06** ([deprecations](https://developers.openai.com/api/docs/deprecations)); o substituto indicado deve ser conferido na página (fontes divergem). Não usar como padrão. |
| Azure Neural TTS | por 1 M de caracteres; grátis 0,5 M/mês | Muitas vozes pt-BR. |
| Piper (local) | custo de máquina | Qualidade inferior; zero custo variável. |

O texto do TTS é a resposta do NPC (gerada pelo motor), não dado do jogador; ainda assim pode citar o apelido do jogador, então a retenção do provedor importa (§5).

### 3.3 Custo por minuto de conversa

Premissas: ~4 turnos por minuto; a resposta do NPC é limitada a 280 caracteres pelo `ReplyComposer` (ADR 0004 §6).

| Cenário | Caracteres de TTS/min | TTS (US$ 0,04/1k) | TTS (US$ 0,08/1k) | STT (V2, 0,5 min de fala, US$ 0,0045–0,0092/min) | Total voz/min |
|---|---:|---:|---:|---:|---:|
| Típico (~110 caracteres por resposta) | ~450 | US$ 0,018 | US$ 0,036 | US$ 0,002–0,005 | **US$ 0,02–0,04** |
| **Pior caso** (280 caracteres × 4 turnos) | 1.120 | US$ 0,045 | US$ 0,090 | US$ 0,002–0,005 | **US$ 0,05–0,10** |
| Sessão recusada ("não posso atender", ~60 caracteres) | — | US$ 0 (vai por SMS, sem TTS) | — | — | **US$ 0** |
| Sessão mínima aberta (saudação ~80 caracteres) | 80 | US$ 0,003 | US$ 0,006 | — | por sessão |

Mais o LLM, se ligado: mesmo custo por turno do ADR 0004 §10, no mesmo orçamento.

Latência alvo de um turno (fim da fala → início do áudio), **a medir no S2**: V1 0,3–2,7 s; V2 0,6–3,5 s. Portão: mediana ≤ 2,5 s, p95 ≤ 4 s.

## 4. Orçamento (dentro do registro do ADR 0004 §10)

A voz **não tem contador paralelo**: usa `ai_usage` e `ai_budget_counters`, com um delta de esquema e unidades convertidas para micro-USD antes da reserva.

Delta proposto (migração `000X_orcamento_voz.sql`, placeholder):

```sql
-- ai_usage: novos purposes e unidade/quantidade além de tokens
ALTER TABLE ai_usage DROP CONSTRAINT ai_usage_purpose_check;
ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_purpose_check
  CHECK (purpose IN ('intent','reply','summary','plan','tts','stt'));
ALTER TABLE ai_usage
  ADD COLUMN unit text NOT NULL DEFAULT 'tokens' CHECK (unit IN ('tokens','chars','audio_ms')),
  ADD COLUMN units_reserved bigint,          -- caracteres ou ms de áudio estimados
  ADD COLUMN units_used bigint,              -- reais, da resposta do provedor
  ADD COLUMN voice_session_id uuid;
-- ai_budget_counters: novos escopos de voz (mesma tabela)
--   'voice:global:<YYYY-MM>'          teto mensal de voz em dinheiro
--   'voice:player:<citizenid>:<YYYY-MM-DD>'  teto diário por jogador em dinheiro
-- e continua valendo 'global:<YYYY-MM>' (teto total de IA, que inclui voz).
```

Conversão (preços por env, sem tabela no código, como no ADR 0004): `LW_TTS_PRICE_PER_KCHAR_USD`, `LW_STT_PRICE_PER_MIN_USD`. `est_micro = ceil(chars × preço/1000 × 1e6)` ou `ceil(audio_ms/60000 × preço × 1e6)`.

Reserva **antes** de cada chamada, na mesma transação e na ordem `global` → `voice:global` → `voice:player` (evita deadlock), com o `UPDATE … WHERE used + est <= cap` do ADR 0004 §10.1. Qualquer escopo sem saldo ⇒ rollback e fallback (§2.6). Estados `reserved` → `committed` (com `units_used` reais) | `released`, iguais ao ADR 0004. Para abrir sessão, reserva-se a **sessão mínima** (saudação + 1 resposta de pior caso = 360 caracteres); cada turno reserva o seu. Com `LW_VOICE_TTS_ENABLED=false` (padrão), a sessão mínima é **só de STT**: 30 s de áudio (duas falas de PTT de até 15 s), e cada fala reserva os seus segundos.

Padrões **conservadores** (o voz cabe dentro do teto de IA existente, não o multiplica):

| Env | Padrão | Efeito |
|---|---|---|
| `LW_VOICE_ENABLED` | `false` | desligado por padrão |
| `LW_VOICE_TTS_ENABLED` | `false` | TTS opcional (Emenda 1); desligado ⇒ reserva só de STT e o turno pula o `/tts` |
| `LW_VOICE_PROX_RADIUS_M` | `4` | raio do alvo cara a cara (§2.3b) |
| `LW_VOICE_PROX_CONE_DEG` | `60` | cone à frente do jogador (§2.3b) |
| `LW_VOICE_PROX_REQUEST_MAX_AGE_S` | `3` | `voice.proximity.request` mais velho que isso é descartado (`stale_request`; §2.3b) |
| `LW_VOICE_PROX_LEAVE_S` | `3` | distância > 2 × raio por mais que isso fecha a sessão cara a cara (§2.3b) |
| `LW_VOICE_PROX_IDLE_S` | `30` | sessão cara a cara fecha sem fala (§2.3b) |
| `LW_VOICE_MONTHLY_BUDGET_USD` | `3` | teto mensal de voz (escopo `voice:global`) |
| `LW_AI_MONTHLY_BUDGET_USD` | `10` (ADR 0004) | teto total; voz consome dele também |
| `LW_VOICE_PLAYER_DAILY_USD` | `0.25` | teto por jogador por dia (~5 min no pior caso com Flash) |
| `LW_VOICE_MAX_SESSION_S` | `180` | |
| `LW_VOICE_SESSIONS_PER_PLAYER_PER_DAY` | `5` | |

Com US$ 3/mês e o pior caso de US$ 0,05/min (Flash), são ~60 min de voz por mês; com Multilingual, ~30 min. Subir o teto é decisão do dono do servidor depois do S2.

**Nota de implementação (F2-12, PR #27):** a voz debita o escopo `global:<YYYY-MM>` só em **dinheiro** (µUSD); ela reserva 0 tokens. Se o teto global do ADR 0004 estiver configurado só em tokens (`LW_AI_MONTHLY_TOKENS > 0` e `LW_AI_MONTHLY_BUDGET_USD = 0`), a voz **não consome** esse total, e o limite da voz fica sendo só o `voice:global` (e o `voice:player`). Para a voz caber dentro do teto total, como descrito acima, configure o teto global em dinheiro (preços de LLM > 0 e `LW_AI_MONTHLY_BUDGET_USD > 0`). A reserva de voz exige sempre preço da unidade > 0 (já convertido em µUSD) e `LW_VOICE_MONTHLY_BUDGET_USD > 0`; sem isso, falha fechada.

Métricas (padrão do ADR 0004 §10.2): `voice_cost_micro_usd_total{purpose}`, `voice_chars_total`, `voice_audio_seconds_total`, `voice_sessions_total{outcome}`, `voice_turn_latency_ms` (histograma), `voice_fallback_total{reason}`, e custo por NPC e por dia virtual (documento §15).

## 5. Privacidade

A voz do jogador é dado pessoal; vira dado sensível (biométrico) se usada para identificar a pessoa ([LGPD](https://www2.camara.leg.br/legin/fed/lei/2018/lei-13709-14-agosto-2018-787077-normaatualizada-pl.html), arts. 5º II e 11). Não faremos identificação por voz, mas tratamos como sensível.

1. **V1 não capta voz do jogador.** Só o texto que ele escreve, como no V0.
2. **Notas de voz do npwd (já existentes):** com `NPWD_AUDIO_TOKEN` preenchido, as notas de **todos** os jogadores vão para a fivemanage. Isso é anterior a este ADR e precisa constar na política de privacidade do servidor antes de ligar o token. O V1.5 só pode ser ativado depois disso.
3. **V2-texto e V2 são opt-in explícito:** aviso destacado na primeira sessão de voz (o que é captado, para qual provedor e país, que **nenhum áudio é gravado**, que a **transcrição é gravada** como memória do NPC alvo, como revogar). Vale para os dois modos, celular e cara a cara. O motor grava `player_voice_consents (citizenid, policy_version, given_at, revoked_at)`. Sem consentimento ⇒ texto (§2.6).
4. **Menores (art. 14):** consentimento de criança exige um dos pais ou responsável, o que o servidor não tem como verificar. Por isso o V2 só é oferecido a quem **declarou ser maior de 18** na regra do servidor/whitelist; sem essa declaração registrada, texto (§2.6). A forma da declaração é decisão do dono do servidor (pendência §9).
5. **Transferência internacional (art. 33):** os provedores candidatos processam nos EUA. A transferência precisa de uma das hipóteses do art. 33 (na prática, cláusulas-padrão contratuais da [Resolução CD/ANPD nº 19/2024](https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados/international-affairs) nos termos do provedor, ou consentimento específico e destacado do art. 33, VIII). O aviso do item 3 cita o país e o provedor. Whisper local elimina a transferência no STT.
6. **Captação só por push-to-talk da NUI da `lw_bridge` (caminho A)**, nos dois modos: na tela de ligação (celular) e na sessão `proximity` (cara a cara, §2.3b). A tecla de PTT é **própria da `lw_bridge` e diferente da do pma-voice**. A captação só acontece com sessão aberta pelo motor e só com consentimento e maioridade registrados (itens 3 e 4). **Nunca** usar a voz de proximidade do pma-voice nem o canal de chamada dele; nunca captar outros jogadores.
7. **Nenhum áudio é gravado**: o gateway mantém o áudio só em memória durante a transcrição. A **transcrição é gravada** como memória do NPC alvo (§2.0), com a mesma retenção das mensagens.
8. **Provedor:** usar as opções de não retenção disponíveis (`mip_opt_out=true` na Deepgram; na ElevenLabs, o Zero Retention Mode **não** está disponível fora do enterprise, então o texto do TTS pode ser retido — aceitável porque é texto do NPC, mas registrado). Registrar no runbook o que foi ativado.
9. **Áudio do NPC (TTS):** URLs assinadas expiram em `LW_VOICE_AUDIO_URL_TTL_S` (padrão 120 s); cache só durante a sessão.
10. **Revogar:** comando no celular/painel; efeito na próxima sessão.
11. **Servidor de um único jogador (#54):** o risco de captar outros jogadores (item 6) quase some, mas **consentimento (item 3), maioridade (item 4) e transferência internacional (item 5) continuam valendo** para o próprio usuário. A Emenda 1 não muda nenhum deles.

## 6. Ajustes propostos ao CONTRACT (não editado aqui)

Versão sugerida: v0.2, quando o V1 for implementado.

**Eventos (ponte → motor)**

- `phone.call.inbound`: novo `outcome: "voice_requested"`, com a regra de §2.4 (só com voz ligada e motor saudável; caso contrário a ponte manda o SMS fixo e `auto_declined`). Validade: o motor só abre sessão até `LW_VOICE_ANSWER_MAX_AGE_S` depois do `occurred_at`; depois disso responde por `phone.send_message`.
- `phone.message.inbound`: `payload.channel = "sms"` (padrão) ou `"voice_note"` quando `has_embed` e `embed.type = "audio"`; a ponte inclui `embed_url` só se o host estiver em `lw_voice_note_hosts` (padrão vazio).

| type | payload |
|---|---|
| `voice.session.state` | `{ session_id, citizenid, state, detail? }` — `state` ∈ `opened`, `closed_by_player`, `ui_error`, `mic_unavailable`, `consent_given`, `consent_denied`, `out_of_range` (cara a cara, §2.3b). `citizenid` derivado pela ponte do `source`. |
| `voice.proximity.request` | `{ citizenid, player_coords:{x,y,z}, player_heading, nearby_npcs:[{ citizen_id, coords:{x,y,z}, heading }], suggested_citizen_id? }` — Emenda 1, §2.3b. `citizenid`, posição e heading derivados pela ponte do `source` no servidor; `nearby_npcs` lido do registro de entidades do servidor da ponte no instante do PTT; `suggested_citizen_id` é só dica. Mais velho que `LW_VOICE_PROX_REQUEST_MAX_AGE_S` ⇒ `stale_request`. O motor decide o alvo e responde com `voice.session.open` (`mode: "proximity"`) ou ignora. |
| `voice.utterance` | `{ session_id, utterance_id, citizenid, text, channel: "voice_text" }` — V1 e caixa de texto do fallback (§2.6), inclusive cara a cara. `citizenid` derivado pela ponte; `utterance_id` = sequência por sessão (1, 2, ...). Texto 1 a 500 caracteres. Idempotente pelo `id` do evento. |

**Comandos (motor → ponte)**

| type | payload | data no resultado |
|---|---|---|
| `voice.session.open` | `{ session_id, citizen_id, citizenid, mode: "phone" \| "proximity", display_name, gateway_url, session_token, expires_at, capture: "none" \| "ptt", leave_radius_m?, leave_after_s? }` (os dois últimos só em `proximity`: `2 × LW_VOICE_PROX_RADIUS_M` e `LW_VOICE_PROX_LEAVE_S`) — `deadline` obrigatório (abertura + 10 s) | `{ opened: bool }`; `rejected` `player_offline`, `invalid_gateway_url`; `failed` `deadline` |
| `voice.play` | `{ session_id, utterance_id, text, audio_url?, duration_ms? }` — sem `audio_url` = só legenda | `{ shown: bool }` |
| `voice.session.close` | `{ session_id, reason }` | `{ closed: bool }` |

Regras novas:
- `gateway_url`/`audio_url` só de hosts em `lw_voice_gateway_allow`; `https://` obrigatório, **exceto** `http://127.0.0.1:*` e `http://localhost:*` quando `lw_voice_dev = true` (dev local).
- Ponte e motor não logam `session_token` nem `audio_url`.
- Uma sessão de voz ativa por jogador.

**Rotas novas do motor (gateway → motor, token `LW_VOICE_GATEWAY_TOKEN`):** `POST /v1/voice/events` com `{ events: [ { id, type: "voice.transcript", occurred_at, payload: { session_id, utterance_id, text, confidence, audio_seconds, channel: "voice_ptt" \| "voice_note" } } ] }` — mesma semântica de `POST /v1/bridge/events` (idempotente por `id`, grava em `world_events`).

## 7. Segurança do `voice-gateway`

O gateway é acessado pela NUI **na máquina do jogador**, então é um endpoint público:

- TLS obrigatório (proxy reverso com certificado); HTTP só em dev local.
- CORS restrito à origem da NUI (`https://cfx-nui-lw_bridge`).
- Toda rota exige `session_token` válido (assinatura, `exp`, `session_id`); URLs de áudio assinadas (HMAC + `exp`), uso único por `utterance_id`.
- Limite de taxa por token e por IP (ex.: 2 req/s, 60 por sessão); áudio PTT com no máximo `LW_VOICE_PTT_MAX_S` (15 s) por fala e tamanho máximo.
- Nenhuma chave de provedor sai do gateway.
- **Alternativa a avaliar no S2:** servir o áudio pelo próprio FXServer (`SetHttpHandler` na `lw_bridge`), sem abrir porta nova; o gateway entregaria o áudio à ponte. Troca a superfície pública por carga no FXServer.

## 8. Spikes antes de implementar

- **S1 (V2, caminho A):** NUI mínima da `lw_bridge` com `getUserMedia` em push-to-talk, 5 s, enviando a um servidor local. Medir: permissão, dispositivo usado, qualidade, foco da NUI com o celular do npwd aberto (`SetNuiFocus`), interferência no pma-voice (o jogador continua falando com outros?). Comparar com a gravação do npwd, que já funciona na mesma instalação.
- **S2 (V1):** TTS dos candidatos com as mesmas 20 respostas típicas do Carlos (incluindo 280 caracteres); medir tempo até o primeiro byte a partir do Brasil, custo real e qualidade pt-BR (Flash × Multilingual). Medir também `SetHttpHandler` × gateway público.
- Amostras de áudio dos spikes ficam fora do repositório (o `.gitignore` está sendo corrigido em PR separado para cobrir `*.wav`, `*.mp3`, `*.ogg`, `*.webm`).

## 9. Riscos e pendências

| Risco | Impacto | Mitigação |
|---|---|---|
| Notas de voz do npwd já enviam áudio a terceiro quando o token for configurado | Privacidade de todos os jogadores | Política de privacidade antes de preencher `NPWD_AUDIO_TOKEN` (pendência do dono do servidor) |
| Foco da NUI com o celular aberto | Tela de ligação sem teclado/PTT | S1; teste manual 3 |
| Motor lento ⇒ jogador sem resposta | Ligação "muda" | Ponte usa SMS fixo se o motor não está saudável; motor não abre sessão para evento velho |
| Pior caso de TTS (1.120 caracteres/min) | Orçamento | Reserva antes da chamada; teto mensal de voz de US$ 3 e por jogador |
| Modelos desligados (OpenAI 2027-01-06 / 2027-02-26) | Quebra | Modelo por env; candidatos padrão fora da lista de deprecação |
| Preço promocional da Deepgram acaba | Custo sobe ~60% | Orçar com preço cheio |
| Retenção do texto no TTS (ElevenLabs sem ZRM) | Apelido do jogador retido no provedor | Registrado; evitar o apelido no TTS se o dono preferir (template sem vocativo) |
| Menores no V2 | LGPD art. 14 | V2 só com declaração de maioridade registrada |
| Gateway público | Abuso, custo | §7: TLS, CORS, token curto, rate limit, orçamento |

Pendências fora do código: política de privacidade cobrindo voz e notas do npwd (documento §20); forma da declaração de maioridade; escolha do provedor após o S2.

## 10. Plano de teste manual

Pré-requisitos: servidor de teste com `npwd`, `pma-voice`, `lw_bridge`; motor e `voice-gateway` rodando; Carlos semeado; orçamento de voz baixo para o teste 7.

1. **Voz desligada nos dois lados:** idêntico ao ADR 0003 passo 8 (indisponível + um SMS fixo).
2. **Ponte ligada, motor desligado:** indisponível + **um** SMS (do motor, via `phone.send_message`); nenhum SMS fixo da ponte.
3. **Voz ligada:** a tela "Em ligação com Carlos" abre em até 2 s; nenhum SMS; um `phone.call.inbound` `voice_requested`; `voice.session.state opened`. Anotar a transição npwd "indisponível" → nossa tela e o foco com o celular aberto.
4. **Motor parado com voz ligada na ponte:** parar o motor e ligar. A ponte detecta o health falho e manda o SMS fixo (`auto_declined`); nada de tela.
5. **Turno V1:** escrever "me busca no hospital". O NPC fala (áudio + legenda) com mediana ≤ 2,5 s em 10 turnos; decisão e tarefa seguem o ADR 0004 (recusa não cria tarefa); um texto do LLM que contradiga a decisão é trocado pelo template **antes** de virar áudio.
6. **Fallback TTS:** derrubar o gateway no meio. O próximo turno chega só como legenda; nada trava.
7. **Orçamento:** esgotar `LW_VOICE_PLAYER_DAILY_USD`. A ligação seguinte vira V0; no cara a cara, o PTT seguinte não abre captação e a caixa de texto continua disponível.
8. **Identidade:** forjar no cliente um `voice.utterance` com `session_id` de outro jogador. O motor ignora (`agent.inbound_ignored`).
9. **Reinício:** reiniciar o motor e a ponte durante uma sessão. A sessão fecha com motivo; o `voice.session.open` pendente volta `failed deadline`; nenhuma sessão velha reabre.
10. **(V2) Consentimento, maioridade e PTT:** sem declaração de maioridade ⇒ texto (§2.6); primeira sessão de voz (ligação ou cara a cara) mostra o aviso; recusar ⇒ texto; aceitar ⇒ PTT só com a tecla da `lw_bridge` e só com sessão aberta (tela de ligação ou cara a cara); outro jogador falando ao lado não aparece na transcrição.
11. **(V2) Sem armazenamento:** o gateway não grava arquivos; logs sem áudio, texto, token ou URL.
12. **pma-voice intacto:** dois jogadores conversando por proximidade e por chamada npwd durante uma sessão de voz de um deles: nada muda para eles.
13. **(V2-texto) Cara a cara, alvo:** com dois NPCs materializados no cone, a 2 m e a 3 m, o PTT abre a sessão com o de 2 m. Com um NPC a 3 m, mas fora do cone (atrás do jogador), ou a 5 m, a fala é ignorada (`no_proximity_target`) e nada é captado. A sugestão da ponte apontando outro NPC não muda o alvo. **NPC parado há 60 s ao lado do jogador** (sem nenhum `npc.entity.state` novo desde o `arrived`) vira alvo. Pedido entregue 10 s depois do PTT é descartado (`stale_request`). Afastar-se a mais de 8 m por mais de 3 s fecha a sessão.
14. **(V2-texto) Cara a cara, resposta e memória:** a fala vira memória só do NPC alvo, e o NPC ao lado não a recebe. A resposta aparece como legenda, sem `/tts` (contador de TTS zerado). Sem consentimento, abre a caixa de texto da `lw_bridge`. A tecla de PTT do pma-voice não abre sessão.

## 11. Consequências

- O slice do Carlos não muda: V0 continua sendo o MVP.
- Toda fala, escrita ou falada, entra por `world_events` e pelo mesmo pipeline do ADR 0004; a voz não cria atalho de decisão.
- V1 adiciona o `voice-gateway`, três comandos, dois eventos, uma rota de eventos do gateway, `voice_sessions` e o delta de orçamento; não edita nada de terceiros.
- V2 depende do S1, de consentimento e de maioridade declarada.
- A política de privacidade precisa citar as notas de voz do npwd independentemente da voz com NPC.
