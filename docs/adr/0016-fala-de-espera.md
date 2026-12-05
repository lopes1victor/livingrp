# ADR 0016 — Fala de espera: uma frase curta que esconde a latência da IA na conversa falada

- Status: **proposto** (VOZ-02; implementação no mesmo PR). Desligada por padrão (`LW_VOICE_FILLER_ENABLED=false`).
- Data: 2026-12-05.
- Origem: pedido do usuário, nas palavras dele: "um cumprimento padrão de uns 3 ou 4 segundos já predeterminado, uma variação de uns 10 cumprimentos, que é o tempo para a IA pensar e processar".
- Depende de: ADR 0005 (voz) e o PR #118 (voz no jogo: Piper persistente, Kokoro, fila de áudio na ponte), ADR 0004 (turno do agente), ADR 0010 (relações e tom), ADR 0013 (imersão: o NPC nunca sabe que é NPC).
- Sem migração. Sem versão nova de contrato: é um campo opcional de `npc.say` sob a capacidade `voice` que já existe.

## 1. Problema

Na conversa falada o jogador fala (push-to-talk), o whisper-server transcreve, o LLM faz o turno (1 a 3 s), e a resposta vira áudio e legenda. No Dell (GTX 1050 Ti, com o GTA aberto) a espera total fica em 3 a 5 s de silêncio depois que o jogador solta a tecla. Uma pessoa de verdade responderia algo na hora ("Hum, deixa eu ver...") e só então daria a resposta.

## 2. Decisão

Quando uma mensagem **presencial** chega a um NPC **com nome** e o turno vai passar pela IA, o motor enfileira, **antes do parse** (que é o que demora), um `npc.say` com uma **frase de espera** curta (cerca de 2 a 4 s de fala), na voz do próprio NPC, com o áudio **já pré-gerado**. A resposta da IA vem depois, pelo caminho de sempre. A ponte garante que a resposta espera o fim da frase de espera, sem cortar e sem sobrepor.

Quando **não** há fala de espera (a regra é pular, nunca atrasar):

| Caso | Por quê |
|---|---|
| `LW_VOICE_FILLER_ENABLED=false` (padrão), voz desligada ou ponte sem `voice` ou sem `talk` | O recurso nem é montado (o boot avisa no log). |
| Parser de regras (sem LLM) | A resposta já sai na hora; a frase só atrasaria. |
| Canal SMS | A fala de espera é falada: só existe cara a cara. |
| Pergunta meta ("você é um NPC?") | Resposta fixa, sem IA. |
| Pedestre de rua com diálogo de roteiro (`ambient_talk`) | Não passa por este caminho (rota `/v1/bridge/ambient-talk`, sem turno de IA): não tem fala de espera. |
| Mensagem ignorada, adiada ou de NPC rebaixado, preso ou sem endereço | O turno nem começa: a frase sai depois do roteamento, só quando o turno vai rodar. |
| **Sem o áudio da frase pronto na voz do NPC** | A frase é pulada (§5). |

## 3. Escolha da frase

Código: `engine/src/domain/agent/reply/filler.ts` (puro) e `engine/src/agent/filler.ts` (planejador).

### 3.1 Bancos (pt-BR, sem meta)

52 frases, 68 textos falados (as frases com o rótulo do cargo contam duas vezes: "governador" e "governadora").

| Registro | Cumprimentos (1º contato) | Pensamentos (turnos seguintes) |
|---|---|---|
| `formal` (equipe, secretários, deputados, vice, prefeitos) | 10 ("Que bom encontrar o governador por aqui.") | 10 ("Um momento, governador, deixe-me verificar.") |
| `street` (gente comum, informal) | 10 ("Fala, governador! Tudo bem por aí?") | 10 ("Hum, deixa eu ver... como é que é isso.") |
| `cold` (relação ruim) | 6, curtas ("Hum. Fala.") | 6, curtas ("Não tenho o dia todo. Já vejo.") |

Regras do banco:

- **Imersão (ADR 0013):** são falas de pessoa, nunca de sistema, espera técnica ou "processando". O banco entra em `allTemplateTexts()` e, por isso, na varredura IMM-01 (`checkImmersion`).
- **Sem concordância de gênero de quem fala** (o texto não sabe o sexo do NPC) **nem de quem ouve**: o único tratamento é o rótulo do cargo, no gênero do cadastro (`{req}`, `{Req}`, `{o}`), e só para `governador`/`governadora`. Para qualquer outro rótulo ("chefe", "amigo") as frases com `{req}` saem da disputa; cada lista tem ao menos 5 frases sem rótulo.
- **Duração:** 28 a 58 caracteres nas formais e de rua (cerca de 14 caracteres por segundo, 2 a 4 s de fala); as frias são curtas de propósito. O teste confere o tamanho e o `voice:pregen --fillers` avisa, no relatório (`outside_range`), a frase cujo áudio gerado saiu de 0,7 a 5 s. A duração real só se mede com a voz real: **não foi medida neste PR** (ver §9).
- A interjeição vai escrita "Hum" (não "Hm"): o TTS soletra "Hm" como letras.

### 3.2 Registro pela relação

`fillerRegisterFor` (puro, testado), nesta ordem:

1. **frio** se o tom do NPC sobre quem fala é ruim: afeto `hostile` ou `cold`, confiança `distrust`, raiva `irritated` ou `furious`, ou mágoa `resentful` ou `bitter` (faixas do ADR 0010 §8.2, lidas de `relations`; com as relações desligadas o tom é neutro);
2. **formal** se o NPC serve o governador em exercício (`req.relation === 'governor'`) ou tem cargo público (`CivicSelf.role` diferente de `civil`: equipe, secretário, vice, deputado, prefeito; só com o governo ligado);
3. **rua** nos demais.

O frio vence o formal: o secretário zangado não é caloroso.

### 3.3 Cumprimento ou pensamento, sem repetir, determinístico

- **Primeiro contato da conversa** = o par (NPC, jogador) não falou nos últimos `LW_VOICE_FILLER_CONVERSATION_GAP_S` (300 s). Primeiro contato recebe cumprimento (tom `saudacao`); depois, pensamento (tom `neutro`). O turno conta na conversa mesmo quando a frase é pulada: o cumprimento perdido não volta no turno seguinte.
- **Nunca a mesma frase duas vezes seguidas para o mesmo NPC** (`lastLine` por NPC, vale entre registros).
- **Determinismo:** os candidatos são ordenados por `sha256(semente | id da frase)`; a semente em produção é o id do evento (varia entre mensagens, estável se o turno repetir) e nos testes é uma string fixa. Mesma semente, mesma ordem.
- Estado só em memória, com teto de 2000 entradas por tabela: é cosmético, e perdê-lo num reinício só repete um cumprimento. Nada no banco.

## 4. Ordem e espera

### 4.1 No motor

`AgentService.emitFiller` roda em `decide()`, logo depois de `prepareContext` e antes de `parseWithDeadline`: uma transação curta lê o nome do NPC e o tom, o planejador escolhe, e uma segunda transação enfileira o `npc.say` com:

- `filler: true`, `tone` `saudacao` ou `neutro`, `speaker_name`;
- `idempotencyKey = event:<id>:filler` (repetir o turno não repete a frase) e `causedBy = event:<id>`;
- `deadline = agora + LW_VOICE_FILLER_DEADLINE_MS` (5 s): a ponte descarta o comando se não conseguir começar a tempo.

O comando entra na outbox **antes** do da resposta (`seq` menor, e a ponte processa em ordem de `seq`). Erro na fala de espera nunca derruba o turno (vai para o log).

**Falha da IA:** a frase fica sozinha e o caminho de falha de sempre responde depois (a resposta neutra `TURN_FAILED_REPLY`, ou o fallback para as regras). Nada muda no turno.

### 4.2 Na ponte

- **Servidor** (`server/voice.lua`, `modules/voice/voice.lua`): a frase entra na **mesma fila por jogador** (`Serial`) da resposta, então a ordem do motor é mantida. O áudio dela é pedido com prazo de 1 s (e não 3 s: uma frase que prende a fila atrasa a resposta). Sem áudio a tempo, com voz do Kokoro ainda em síntese (`pending`) ou com erro, a frase é **descartada**: nada de legenda sozinha, nada de áudio atrasado. Se a resposta da IA já está na fila atrás dela, também é descartada sem pedir o áudio (`process_job`, puro e testado).
- **Cliente** (`client/talk.lua`): a fila de falas já é única e toca uma por vez (legenda, boca e áudio começam juntos, e a legenda dura o áudio), então a resposta que chega com a frase ainda tocando **espera o fim dela**, sem cortar e sem sobrepor. A frase só entra na fila se ela puder começar em até 1,5 s (`FILLER_MAX_WAIT_MS`); atrás de uma fala longa, é descartada. A resposta nunca é descartada por isso.
- O áudio atrasado do Kokoro da **resposta** continua pela `Playback` (que já soma o fim do áudio anterior, inclusive o da frase).

## 5. Áudio: pré-gerado, nunca esperado

`VoiceService.fillerAudio(speaker, texto, { fill })` só confere o disco (pré-gerado e cache) e responde `true`/`false`; **nunca espera síntese**. O planejador percorre a ordem determinística e fica com a primeira frase cujo áudio existe; se nenhuma tem, pula o turno (`no_audio`).

- **Kokoro (Dora, Alex, Santa):** sem o áudio de `voice:pregen --fillers`, a frase é **pulada**. Nunca gera na hora (2 a 4 s de CPU por frase não valem uma frase de espera).
- **Piper (Faber, Cadu):** decisão: **sem aquecimento de frases no boot**. As 68 frases em 7 vozes são 476 sínteses (uns 3 a 5 minutos de CPU, estimativa, com o GTA aberto), e a CPU é do jogo. Em vez disso, a primeira candidata da ordem cujo áudio falta é gerada **em segundo plano**, uma frase por vez, no processo já aquecido (cache em disco, o mesmo id que a fala usaria); a frase é pulada agora e sai na hora nas próximas. Sem `voice:pregen --fillers` o banco do Piper vai enchendo com o uso. Com o lote rodado, é instantâneo desde a primeira vez.

## 6. Lote `voice:pregen --fillers`

`npm run voice:pregen -- --fillers` (junta com `--manifest` e `--prologue`): para **cada voz do elenco** (`castVoices`: as 4 variações do Faber, as 3 do Cadu, a Dora, o Alex e o Santa = 10 vozes) gera **cada texto** do banco (68), em `LW_VOICE_PREGEN_DIR/<id>.wav`, no mesmo id que o motor calcula na hora (hash de voz + texto). Pula o que já existe; sai com 1 se alguma geração falhar; o relatório traz `voices`, `texts`, `generated`, `skipped`, `failed` e `outside_range`.

**Não rodar sem a voz ligada.** São 680 áudios: 476 do Piper e 204 do Kokoro (2 a 4 s cada, uns 7 a 14 minutos de Kokoro, estimativa pela medição de `tools/kokoro/README.md`). Este PR não roda a geração.

## 7. Contrato

`npc.say` ganha `filler?: true` (só o literal `true`). Sem versão nova: ponte antiga ignora o campo e mostraria a frase como fala normal, mas o motor só emite com `voice` e `talk` em `LW_BRIDGE_CAPABILITIES` (motor e ponte saem do mesmo repositório). Documentado em `docs/CONTRACT.md` (capacidade `voice`). O painel de privacidade do admin mostra `filler` (o texto continua oculto).

## 8. Configuração

| Variável | Padrão | Efeito |
|---|---|---|
| `LW_VOICE_FILLER_ENABLED` | `false` | Liga a fala de espera. Exige `LW_VOICE_ENABLED`, `voice` e `talk` na ponte; sem eles o boot avisa e não monta. |
| `LW_VOICE_FILLER_CONVERSATION_GAP_S` | `300` | Silêncio que encerra a conversa (a próxima mensagem volta a ser cumprimento). |
| `LW_VOICE_FILLER_DEADLINE_MS` | `5000` | Prazo para a ponte começar a frase; passou, o comando é descartado. |

## 9. Limites e o que fica para depois

- **Duração real:** o intervalo de 2 a 4 s é pelo tamanho do texto. A medição com o Piper e o Kokoro reais é feita no primeiro `voice:pregen --fillers` (relatório `outside_range`) e no teste em jogo (`docs/lw_bridge-teste-manual.md`).
- **Parser LLM:** o motor decide a frase pelo parser configurado (`parser.name === 'llm'`), não por prever o custo da chamada; se o orçamento estiver esgotado e o turno cair nas regras, a frase já saiu (inofensiva).
- **Frase de espera e memória do NPC:** a frase é um `npc.say` da outbox, não uma decisão; não entra no histórico do diálogo nem na memória do NPC.
- **Voz de rua sem diálogo de IA** (`ambient_talk`): sem frase, por decisão do produto.
- **Estado em memória:** com mais de um motor ativo cada instância tem o seu; efeito colateral possível é um cumprimento repetido. Aceito.
- **Frase de espera e a resposta com a mesma pessoa falando:** a resposta da IA pode começar com cumprimento ("Oi!") depois da frase de espera. É um custo da frase pré-gravada; o compositor da resposta não sabe dela. Se incomodar em jogo, a saída é dar ao compositor a última frase dita (próximo passo).
