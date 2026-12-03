# ADR 0005 — Voz com o NPC (ligação e conversa falada)

- Status: **proposto** (spike para F2-07; item D5 do `docs/BACKLOG.md`, opcional no MVP)
- Data: 2026-12-03
- Contexto no plano: PLAN.md §1 passo 3 ("voz fica para depois"), §3 (IA propõe, regras validam; custo de IA limitado), §5; documento §8 ("voz natural é desejável; texto pode servir de fallback"; "transcrição, IA, voz sintetizada e controle do FiveM devem ser componentes separados"), §15 (custo de voz e latência), §17 (política de privacidade de gravações); ADR 0003 (telefonia via npwd, ligação auto-recusada no MVP); ADR 0004 (pipeline `Intent` → `Validator` → resposta).

## 1. Contexto

No MVP (ADR 0003, decisão 5) a ligação para um número de NPC cai como "indisponível" e o NPC responde por SMS. O documento quer, depois, conversa por voz: o jogador liga para o Carlos (ou fala com ele quando o NPC está materializado ao lado) e ouve uma resposta falada.

Isso exige quatro peças que hoje não existem:

1. **Captar** a fala do jogador e levá-la a um serviço de transcrição (STT).
2. **Decidir** o que o NPC responde — já resolvido pelo pipeline do ADR 0004, que recebe texto. A voz só troca a origem do texto.
3. **Sintetizar** a resposta (TTS).
4. **Tocar** o áudio para o jogador, no celular ou no espaço 3D perto do ped.

### 1.1 O que o pma-voice instalado permite (confirmado no código)

| Item | Onde | O que mostra |
|---|---|---|
| Versão | `resources/[voice]/pma-voice/fxmanifest.lua` | pma-voice **7.0.1**, "VOIP built using FiveM's built in mumble" |
| Chamada | `server/module/phone.lua` (`setPlayerCall`, `addPlayerToCall`) | Um "call channel" é só um conjunto de **server IDs de jogadores**; o cliente (`client/module/phone.lua`) liga a voz entre esses IDs via `toggleVoice`/voice targets do Mumble. |
| Servidor externo | `voice.cfg` (`voice_externalAddress`, `voice_externalPort`, comentados) | O pma-voice aceita apontar todos os jogadores para um servidor Mumble externo. |
| Config atual | `voice.cfg` | `voice_useNativeAudio true`, `voice_enableCalls 1`, `voice_enableSubmix 1`. |

Conclusão: **o pma-voice não tem participante não jogador**. Não há export para injetar áudio numa chamada nem para ouvir a voz de um jogador no servidor. O servidor FiveM (Lua/JS) não produz nem recebe áudio.

### 1.2 Caminhos para captar a fala do jogador

| Caminho | Como seria | Evidência | Avaliação |
|---|---|---|---|
| **A. NUI `getUserMedia`** | Página NUI da `lw_bridge` pede o microfone e envia o áudio por WebSocket ao gateway de voz | Relatos no fórum Cfx.re: NUI não escolhe dispositivo (usa o padrão do Windows) e houve erros de permissão mesmo após "Permitir" ([1](https://forum.cfx.re/t/cant-access-manage-media-devices-via-nui-possibly-intentional/2106275), [2](https://forum.cfx.re/t/wrong-behaviour-from-nui-permissions/4799010)). A Web Speech API do navegador não funciona no CEF do FiveM ([3](https://forum.cfx.re/t/microphone-input-pick-up-for-js-speech-recognition/2979977)). Nenhuma receita oficial. | Mais simples se funcionar; **incerto**. Precisa de spike (S1). |
| **B. Mumble externo + robô** | Trocar o Mumble embutido por um externo (Murmur/[Zumble](https://docs.qbox.re/dashboard/zumble)) e conectar um robô (cliente Mumble em Node) que recebe a fala do jogador e devolve o TTS | Clientes Mumble comuns nem sempre conectam ao Mumble embutido do FXServer (erro de protocolo/recusa, [4](https://forum.cfx.re/t/connect-to-mumble-server-with-mumble-client/2018033)); com servidor externo é possível, mas o pma-voice endereça jogadores por server ID e o robô não tem server ID: seria preciso alvo por canal (`MumbleAddVoiceTargetChannel`) disputando os voice targets que o pma-voice limpa e recria. Afeta a voz de **todos** os jogadores. | Possível, caro de operar e frágil. Só se A falhar. |
| **C. Sem captação** | O jogador escreve (npwd ou caixa de texto da ligação); o NPC fala | Só usa saída de áudio no cliente (NUI `<audio>`), que recursos de som em NUI já fazem | **Sem risco técnico** e sem dado de voz do jogador. |

### 1.3 Caminhos para tocar a fala do NPC

- **Celular:** áudio na NUI da `lw_bridge` (2D, volume da chamada), com uma tela própria "Em ligação com Carlos".
- **Presencial (camada C, NPC materializado):** o mesmo áudio com volume atenuado pela distância ao ped, calculado no cliente a cada 100 ms. Sem 3D real do motor de áudio do jogo (submix do pma-voice é só para jogadores).

### 1.4 A tela de ligação do npwd

O npwd não deixa um número não jogador "atender" (ADR 0003: `onCall` só permite `reply`/`next`/`exit`/`forward`, e `forward` só vai para número de jogador). Para o jogador ver "em ligação", há duas opções:

1. **Tela própria da `lw_bridge`** aberta quando o handler `onCall` do ADR 0003 detecta que o NPC "atende" (o npwd continua mostrando "indisponível" por baixo e fecha; a nossa tela abre em seguida). Não edita nada de terceiros; a experiência tem um "pulo" visual.
2. **App externo do npwd** ("Living World" no celular, com teclado próprio para ligar a NPCs). O npwd suporta apps externos, mas o registro é no `config.json` do npwd, o que esbarra na regra "não editar recursos de terceiros" (é config, não código). **Decisão da guardiã**; até lá, opção 1.

## 2. Decisão

Voz entra em **três degraus**, cada um com portão de custo e de experiência. Nenhum degrau muda o pipeline de decisão do ADR 0004: a voz só troca a origem do texto (STT) e o destino da resposta (TTS).

| Degrau | O jogador | O NPC | Captação de voz do jogador | Pré-requisito |
|---|---|---|---|---|
| **V0 (MVP, já decidido)** | escreve no npwd | responde por SMS | nenhuma | ADR 0003 |
| **V1 — NPC fala** | escreve (npwd ou caixa de texto da tela de ligação) ou usa respostas rápidas | **fala** (TTS) na tela de ligação ou perto do ped, com legenda | nenhuma | gateway de voz com TTS; orçamento |
| **V2 — conversa falada** | **fala** (push-to-talk dentro da tela de ligação) | fala | caminho A (se o spike S1 passar) ou B | V1 estável; consentimento; spike aprovado |

Motivos para V1 antes de V2: entrega a maior parte da sensação de "o NPC é uma pessoa" sem tratar a voz do jogador (privacidade e captação incertas), e mede custo e latência de TTS de verdade antes de somar STT.

### 2.1 Componente novo: `voice-gateway`

Seguindo o documento §8 (componentes separados), STT e TTS ficam num serviço próprio, **não** no motor nem na ponte:

```
jogador (NUI lw_bridge) ──áudio/texto──► voice-gateway ──texto──► engine (/v1/voice/*)
        ▲                                     │   ▲                       │
        └──────── URL de áudio assinada ◄─────┘   └── texto da resposta ◄─┘ (Decision → ReplyComposer)
```

- `voice-gateway` (Node/TS, pasta `voice/` no monorepo, processo próprio): adaptadores `SttProvider` e `TtsProvider` trocáveis por env; nenhuma regra de negócio; guarda áudio só em memória.
- O **motor** é dono da sessão de voz (quem fala com quem, consentimento, orçamento) e da decisão; o gateway só converte.
- A **ponte (Lua)** só abre/fecha a tela, toca a URL recebida e reporta estado. Ela não fala com provedores nem recebe chaves.
- A NUI fala com o gateway por HTTPS/WebSocket com **token de sessão curto** (emitido pelo motor, expira em minutos, preso a `session_id` + `citizenid`). Chaves de STT/TTS só no gateway (env, não versionado).

### 2.2 Fluxo de um turno (V1)

1. Jogador liga para `5550100001`. A ponte continua sem esperar o motor durante a chamada (ADR 0003): faz `next()` e emite `phone.call.inbound`. Com voz ligada (convar `lw_voice_enabled`), ela **não** faz o `reply` fixo e usa `outcome: "voice_requested"`. O motor decide: se o NPC atende (disponível, orçamento ok), manda `voice.session.open` e a ponte abre a tela de ligação; se não, manda o texto de "não posso atender" por `phone.send_message`, e o resultado visível é o do V0. Assim nunca chegam SMS automático **e** tela de ligação juntos.
2. O jogador escreve na tela; a NUI manda o texto ao motor via evento `voice.utterance` (pela ponte, mesmo canal de eventos).
3. O motor roda o pipeline do ADR 0004 (texto com `source.type = "voice_session"`), grava a `Decision` e o `ReplyComposer` gera `{ text }`.
4. O motor pede ao gateway `POST /tts { session_id, text, voice_id }` e recebe `{ audio_url, duration_ms }` (URL assinada, validade curta).
5. O motor emite `voice.play { session_id, utterance_id, text, audio_url }`; a ponte repassa à NUI, que toca e mostra a legenda.
6. Desligar (jogador, NPC, timeout, orçamento) → `voice.session.close`.

V2 troca o passo 2: com push-to-talk, a NUI manda áudio ao gateway (`wss://.../stt?session=...`); o gateway devolve a transcrição final ao motor (`POST /v1/voice/utterances`, token próprio do gateway). O resto é igual.

### 2.3 Fallback por texto (sempre)

Qualquer falha cai no V0 sem perder a conversa:

| Situação | Comportamento |
|---|---|
| TTS falha ou passa de `LW_VOICE_TTS_TIMEOUT_MS` (padrão 4000) | A NUI mostra só a legenda; o motor também manda o texto por `phone.send_message` se a sessão for por celular |
| STT falha, transcrição vazia ou confiança baixa (V2) | NPC diz/escreve "Não entendi, pode repetir ou mandar mensagem?" (template, sem LLM) |
| Orçamento de voz esgotado (diário ou por jogador) | `voice.session.open` não é emitido; a ligação fica no V0 (SMS automático) |
| Jogador sem consentimento de voz (V2) | V1 (NPC fala, jogador escreve) |
| Microfone indisponível na NUI (V2) | V1, com aviso uma vez |
| Gateway fora do ar | V0 |

A conversa (o texto) é sempre gravada pelo motor como memória do NPC (ADR 0004 §9), seja qual for o canal.

## 3. Provedores candidatos (STT e TTS)

Preços de lista em USD, consultados em 2026-12-03 em fontes públicas e **a confirmar na página oficial antes de orçar** (as fontes divergem entre si). Tudo pt-BR.

### 3.1 STT (só V2)

| Provedor / modelo | Preço aproximado | Latência | Observações |
|---|---|---|---|
| Deepgram Nova-3 (streaming) | ~US$ 0,0077/min (lista); multilíngue citado entre US$ 0,0058 e 0,0092/min ([pricing](https://deepgram.com/pricing)) | streaming, parcial em centenas de ms | Cobra por segundo processado; diarização/keyterms são extras |
| OpenAI `gpt-4o-mini-transcribe` | ~US$ 0,003/min (estimativa a partir de US$/token; [modelo](https://developers.openai.com/api/docs/models/gpt-4o-mini-transcribe)) | por arquivo/stream | Cobrança por token, valor por minuto é estimativa |
| Azure AI Speech (tempo real) | por hora de áudio; 5 h/mês grátis ([pricing](https://azure.microsoft.com/pricing/details/speech/)) | streaming | Valores não apareceram na consulta; checar na calculadora |
| Whisper local (self-host, GPU) | custo de máquina | depende da GPU | Sem envio de voz a terceiros; mais operação |

### 3.2 TTS (V1 e V2)

| Provedor / modelo | Preço aproximado | Latência | Observações |
|---|---|---|---|
| ElevenLabs Flash/Turbo | ~US$ 0,04–0,05 por 1.000 caracteres ([pricing](https://elevenlabs.io/pricing/api)) | ~75 ms anunciado (modelo) | Vozes pt-BR boas; cobra por caractere |
| OpenAI `gpt-4o-mini-tts` | ~US$ 0,015/min (estimativa a partir de US$/token; [modelo](https://developers.openai.com/api/docs/models/gpt-4o-mini-tts)) | baixa | Uma fonte de terceiros cita desligamento previsto do snapshot; checar antes de adotar |
| Azure Neural TTS | por 1 M de caracteres; 0,5 M/mês grátis ([pricing](https://azure.microsoft.com/pricing/details/speech/)) | baixa | Muitas vozes pt-BR |
| Piper / TTS local | custo de máquina | baixa em CPU | Qualidade inferior; zero custo variável |

### 3.3 Custo e latência por minuto de conversa

Premissas: 1 minuto de ligação ≈ 30 s de fala do jogador + 30 s do NPC; ~150 palavras/min ⇒ ~450 caracteres de resposta do NPC por minuto; ~4 turnos por minuto.

| Item | V1 | V2 | Conta |
|---|---|---|---|
| STT | — | ~US$ 0,002–0,005 | 0,5 min × US$ 0,003–0,0092 |
| TTS | ~US$ 0,007–0,023 | igual | 450 caracteres × US$ 0,04–0,05/1k (ElevenLabs) ou 0,5 min × US$ 0,015 (OpenAI) |
| LLM (ADR 0004: intent + reply) | 4 turnos × custo de um turno | igual | o mesmo orçamento `ai_budget_counters` do ADR 0004 §10; com o parser por regras, zero |
| **Total voz (sem LLM)** | **~US$ 0,01–0,02/min** | **~US$ 0,01–0,03/min** | |

Ordem de grandeza: 100 minutos de ligação por dia ≈ US$ 1–3/dia só de voz. O limite real é o orçamento (§4), não o preço.

Latência alvo de um turno (fim da fala do jogador → início do áudio do NPC), **a medir no spike**:

| Etapa | Estimativa |
|---|---|
| STT final após o fim da fala (V2) | 300–800 ms |
| Pipeline do ADR 0004 (regras) / (LLM) | < 50 ms / 700–2000 ms |
| TTS até o primeiro byte | 100–400 ms |
| Rede e NUI começar a tocar | 100–300 ms |
| **Total** | **V1 ~0,3–2,7 s; V2 ~0,6–3,5 s** |

Portão de experiência: mediana ≤ 2,5 s e p95 ≤ 4 s no teste manual. Acima disso, mostrar "Carlos está pensando..." e preferir respostas por regras.

## 4. Orçamento

Estende o registro de orçamento do ADR 0004 §10 com dois `purpose` novos, contados em unidades do provedor:

- `tts`: caracteres sintetizados.
- `stt`: segundos de áudio transcritos.

Limites por env (padrões conservadores): `LW_VOICE_TTS_CHARS_PER_DAY=200000`, `LW_VOICE_STT_SECONDS_PER_DAY=7200`, `LW_VOICE_MAX_SESSION_S=300`, `LW_VOICE_SESSIONS_PER_PLAYER_PER_DAY=10`. Esgotado ⇒ V0. O contador sobrevive a reinício (mesma regra PER-03 do ADR 0004).

## 5. Privacidade (gravação de voz)

A voz do jogador é dado pessoal; vira dado biométrico sensível quando usada para identificar a pessoa ([LGPD art. 5º, II e art. 11](https://www2.camara.leg.br/legin/fed/lei/2018/lei-13709-14-agosto-2018-787077-normaatualizada-pl.html)). Não faremos identificação por voz, mas o desenho trata a voz como sensível mesmo assim.

1. **V1 não capta voz do jogador.** Só o texto que ele escreve, como no V0.
2. **V2 é opt-in explícito**: na primeira ligação de voz, a NUI mostra um aviso destacado (o que é captado, para quem vai — nome do provedor —, que o áudio não é guardado, como revogar). O motor grava o consentimento (`player_voice_consents`: `citizenid`, versão do texto, data, revogado_em). Sem consentimento ⇒ V1.
3. **Só push-to-talk dentro da tela de ligação.** Nunca captar a voz de proximidade do pma-voice; nunca captar outros jogadores (no caminho B, o robô só recebe o alvo do jogador em sessão).
4. **Áudio não é armazenado**: o gateway transcreve em streaming e descarta. Logs só com `session_id`, duração e custo, nunca o áudio. A transcrição vira memória do NPC (é a conversa, como um SMS) com a mesma retenção das mensagens.
5. **Provedor**: usar as opções de não retenção / não treinamento do provedor escolhido e registrar no runbook qual foi ativada. Whisper local é a alternativa se essa garantia não existir.
6. **Áudio do NPC** (TTS) não é dado pessoal; URLs expiram em minutos e o cache pode durar a sessão.
7. Revogar consentimento: comando no celular/painel; efeito imediato (próxima sessão já é V1).
8. A política de privacidade do servidor (documento §17) precisa citar a voz antes do V2 ir ao ar — **pendência do dono do servidor**, fora do código.

## 6. Ajustes propostos ao CONTRACT (não editado aqui)

Versão sugerida: v0.2, só quando o V1 for implementado.

**Eventos (ponte → motor)**

- `phone.call.inbound`: novo valor de `outcome`, `"voice_requested"` (voz ligada: a ponte não mandou o SMS fixo e o motor deve responder com `voice.session.open` ou com `phone.send_message`). Com voz desligada continua `"auto_declined"`.

| type | payload |
|---|---|
| `voice.session.state` | `{ session_id, citizenid, state, detail? }` onde `state` ∈ `opened`, `closed_by_player`, `ui_error`, `mic_unavailable`, `consent_given`, `consent_denied` |
| `voice.utterance` | `{ session_id, citizenid, text }` — texto escrito na tela de ligação (V1). Idempotente pelo `id` do evento. 1 a 500 caracteres |

**Comandos (motor → ponte)**

| type | payload | data no resultado |
|---|---|---|
| `voice.session.open` | `{ session_id, citizen_id, citizenid, mode: "phone" \| "proximity", display_name, gateway_url, session_token, expires_at, capture: "none" \| "ptt" }` | `{ opened: bool }`; `rejected` `player_offline` |
| `voice.play` | `{ session_id, utterance_id, text, audio_url?, duration_ms? }` — sem `audio_url` = só legenda (fallback) | `{ shown: bool }` (tocar não é confirmado; NUI é do jogador) |
| `voice.session.close` | `{ session_id, reason }` | `{ closed: bool }` |

Regras:
- `gateway_url` precisa estar numa lista permitida da ponte (convar `lw_voice_gateway_allow`, só `https://`); `audio_url` precisa começar por essa URL. Recusa (`rejected`, `invalid_gateway_url`) fora disso.
- `session_token` nunca é logado pela ponte.
- Uma sessão de voz ativa por jogador; abrir outra fecha a anterior.

**Rotas novas no motor (gateway → motor, token próprio `LW_VOICE_GATEWAY_TOKEN`)**: `POST /v1/voice/utterances` `{ session_id, text, confidence, audio_seconds }` (V2) — idempotente por `utterance_id`.

## 7. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| `getUserMedia` não funciona ou é instável no CEF do FiveM | V2 pelo caminho A inviável | Spike S1 antes de qualquer código de V2; plano B é o caminho B; V1 não depende disso |
| Caminho B exige trocar o Mumble de todos | Regressão de voz entre jogadores | Só com servidor de teste e ADR próprio |
| "Pulo" visual da tela do npwd ("indisponível") para a nossa tela | Experiência estranha | Teste manual 3; se ruim, propor app externo do npwd (decisão da guardiã sobre config de terceiro) |
| Latência > 4 s | Conversa artificial | Regras como padrão, LLM só quando preciso; "está pensando..."; TTS em streaming |
| Custo de TTS sobe com respostas longas | Orçamento estoura | `ReplyComposer` limitado a 280 caracteres (ADR 0004 §6); limites por dia e por jogador |
| Preços/modelos dos provedores mudam ou são descontinuados | Orçamento errado, quebra | Adaptadores trocáveis; preço em config; reconferir na implementação |
| Jogador fala algo ofensivo ou tenta manipular o NPC por voz | Igual ao texto | Mesmo pipeline do ADR 0004: transcrição é só contexto, o `Validator` decide |
| Áudio de outros jogadores captado por engano | Privacidade | Só PTT na tela; nunca proximidade; teste 7 |
| Token de sessão vazado do cliente | Uso do gateway por terceiros | Token curto, preso a sessão e jogador; limites por sessão |

## 8. Spikes antes de implementar

- **S1 (V2, caminho A):** NUI mínima da `lw_bridge` pedindo microfone, gravando 5 s e mandando a um servidor local. Medir: permissão, dispositivo usado, qualidade, se interfere no pma-voice (o jogador continua falando com outros?). Resultado registrado no PR do spike.
- **S2 (V1):** TTS de 3 provedores com o mesmo texto pt-BR; medir tempo até o primeiro byte do Brasil e custo real de 100 respostas típicas do Carlos.

## 9. Plano de teste manual (V1; V2 marcado)

Pré-requisitos: servidor de teste com `npwd`, `pma-voice`, `lw_bridge`; motor e `voice-gateway` rodando; Carlos semeado; orçamento de voz configurado baixo para o teste 6.

1. **Ligar com voz desligada** (`LW_VOICE_ENABLED=false`): comportamento idêntico ao ADR 0003 passo 8 (indisponível + SMS).
2. **Ligar com voz ligada:** a tela "Em ligação com Carlos" abre em até 2 s; **nenhum** SMS automático chega; um único `phone.call.inbound` com `outcome: "voice_requested"`; evento `voice.session.state opened`. Com o Carlos indisponível (fora do expediente), em vez da tela chega **um** SMS do motor.
3. **Experiência da transição** npwd "indisponível" → nossa tela: anotar se é aceitável.
4. **Turno V1:** escrever "me busca no hospital". O NPC fala (áudio + legenda) em ≤ 2,5 s na mediana de 10 turnos; a `Decision` e a tarefa seguem o ADR 0004 (recusa não cria tarefa).
5. **Fallback TTS:** derrubar o gateway no meio da sessão. O próximo turno chega como legenda e SMS; nada trava.
6. **Orçamento:** esgotar `LW_VOICE_TTS_CHARS_PER_DAY`. A ligação seguinte vira V0.
7. **(V2) Consentimento e PTT:** primeira ligação mostra o aviso; recusar ⇒ V1; aceitar ⇒ PTT funciona só com a tecla pressionada e só na tela; outro jogador falando ao lado **não** aparece na transcrição.
8. **(V2) Áudio não guardado:** conferir que o gateway não grava arquivos e que os logs não têm áudio nem transcrição.
9. **Reinício:** reiniciar o motor durante uma sessão. A sessão fecha com motivo registrado; a próxima ligação abre normalmente; o contador de orçamento continua.
10. **pma-voice intacto:** dois jogadores conversando por proximidade e por chamada npwd entre si durante uma sessão de voz com NPC de um deles: nada muda para eles.

## 10. Consequências

- O slice do Carlos não muda: V0 continua sendo o MVP.
- V1 adiciona o `voice-gateway`, três comandos e dois eventos, e uma NUI na `lw_bridge`; não edita nada de terceiros.
- V2 depende do spike S1 e de consentimento; até lá, a voz do jogador não é captada.
- A decisão sobre app externo do npwd (config de terceiro) fica com a guardiã.
