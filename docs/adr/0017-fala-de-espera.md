# ADR 0017 — Fala de espera: uma frase curta que esconde a latência da IA na conversa falada

- Status: **proposto** (VOZ-02; implementação no mesmo PR). Desligada por padrão (`LW_VOICE_FILLER_ENABLED=false`).
- Data: 2026-12-05.
- Origem: pedido do usuário, nas palavras dele: "um cumprimento padrão de uns 3 ou 4 segundos já predeterminado, uma variação de uns 10 cumprimentos, que é o tempo para a IA pensar e processar".
- Depende de: ADR 0005 (voz) e o PR #118 (voz no jogo: Piper persistente, Kokoro, fila de áudio na ponte), ADR 0004 (turno do agente), ADR 0010 (relações e tom), ADR 0013 (imersão: o NPC nunca sabe que é NPC).
- Sem migração. Sem versão nova de contrato: é um campo opcional de `npc.say` sob a capacidade `voice` que já existe.
- Numeração: o #135 (imprensa) também traz um ADR 0016; este é o 0017.

## 1. Problema

Na conversa falada o jogador fala (push-to-talk), o whisper-server transcreve, o LLM faz o turno (1 a 3 s), e a resposta vira áudio e legenda. No Dell (GTX 1050 Ti, com o GTA aberto) a espera total fica em 3 a 5 s de silêncio depois que o jogador solta a tecla. Uma pessoa de verdade responderia algo na hora ("Hum, deixa eu ver...") e só então daria a resposta.

## 2. Decisão

Quando uma mensagem **presencial** chega a um NPC **com nome** e o turno vai passar pela IA, o motor enfileira, **em paralelo com o parse** (que é o que demora), um `npc.say` com uma **frase de espera** curta (cerca de 2 a 4 s de fala), na voz do próprio NPC, com o áudio **já pré-gerado**. A resposta da IA vem depois, pelo caminho de sempre, **sabendo o que a pessoa acabou de dizer** (§4.3). A ponte garante que a resposta espera o fim da frase de espera, sem cortar e sem sobrepor.

Quando **não** há fala de espera (a regra é pular, nunca atrasar):

| Caso | Por quê |
|---|---|
| `LW_VOICE_FILLER_ENABLED=false` (padrão), voz desligada ou ponte sem `voice` ou sem `talk` | O recurso nem é montado (o boot avisa no log). |
| Parser de regras (sem LLM) | A resposta já sai na hora; a frase só atrasaria. |
| **Disjuntor do LLM aberto** (`IntentParser.unavailable()`) | O turno vai cair nas regras sem chamar o LLM: a resposta sai na hora. |
| Canal SMS | A fala de espera é falada: só existe cara a cara. |
| Pergunta meta ("você é um NPC?") | Resposta fixa, sem IA. |
| Pedestre de rua com diálogo de roteiro (`ambient_talk`) | Não passa por este caminho (rota `/v1/bridge/ambient-talk`, sem turno de IA). |
| Mensagem ignorada, adiada ou de NPC rebaixado, preso ou sem endereço | O turno nem começa: a frase sai depois do roteamento, só quando o turno vai rodar. |
| **Sem o áudio da frase pronto na voz do NPC** | A frase é pulada (§5). |

## 3. Escolha da frase

Código: `engine/src/domain/agent/reply/filler.ts` (puro) e `engine/src/agent/filler.ts` (planejador).

### 3.1 Bancos (pt-BR, sem meta)

90 frases, 109 textos falados (as frases com o rótulo do cargo contam duas vezes: "governador" e "governadora").

| Registro | Cumprimentos (1º contato) | Pensamentos (pergunta ou pedido) | Reconhecimento (agradecimento, despedida) |
|---|---|---|---|
| `service` (quem anda com o governador: motorista, seguranças, equipe, secretários, vice) | 8 + 3 por temperamento ("Pois não, governador? Pode falar.", "Às ordens, governador. Estou ouvindo.") | 8 + 3 ("Um momento, governador, vou verificar.") | 4 ("Compreendido, governador.") |
| `formal` (cargo público fora de serviço: deputado, prefeito) | 10 ("Olá! Fique à vontade, pode falar.") | 10 ("Um momento, deixe-me verificar isso.") | 4 |
| `street` (gente comum, informal) | 10 ("Oi! Tudo bem por aí? Pode falar.") | 10 ("Hum, deixa eu ver... como é que é isso.") | 4 |
| `cold` (relação ruim) | 6, curtas ("Hum. Fala.") | 6, curtas ("Não tenho o dia todo. Já vejo.") | 4 |

Regras do banco:

- **Imersão (ADR 0013):** são falas de pessoa, nunca de sistema, espera técnica ou "processando". O banco entra em `allTemplateTexts()` e, por isso, na varredura IMM-01 (`checkImmersion`).
- **Serviço não é visita (B2):** o motorista, os seguranças e a equipe atendem ("Pois não, governador?", "Às ordens, governador."): sem "visita", "surpresa" ou "não esperava", porque estão em serviço com ele. O teste proíbe essas palavras no registro de serviço.
- **Sem intimidade com estranho (R3):** os cumprimentos de rua e formais não dizem "meu amigo", "quanto tempo" nem "de novo" (o contato pode ser um estranho). Não há "você" no formal nem no serviço.
- **Só o serviço usa o rótulo do cargo (R2):** as frases com `{req}`/`{Req}`/`{o}` ("governador"/"governadora") existem só no registro de serviço, onde o rótulo sempre existe (quem serve o governador o chama assim). Formal, rua e frio não têm marcador. Para outro rótulo, as frases com `{req}` saem da disputa e o serviço ainda tem frases sem ele.
- **Temperamento da segurança (B2):** as frases marcadas `calmo`, `tenso` ou `brincalhao` só entram para o segurança com aquele temperamento (`ReplyVoice.temperament`); quem não tem temperamento só recebe as comuns.
- **Duração:** até 58 caracteres (cerca de 14 caracteres por segundo, 2 a 4 s de fala); 26 ou mais nas formais e de rua; as frias e os reconhecimentos são curtos de propósito. O `voice:pregen --fillers` avisa, no relatório (`outside_range`), a frase cujo áudio gerado saiu de 0,7 a 5 s. A duração real só se mede com a voz real: **não foi medida neste PR** (ver §9).
- A interjeição vai escrita "Hum" (não "Hm"): o TTS soletra "Hm" como letras.

### 3.2 Registro pela relação

`fillerRegisterFor` (puro, testado), nesta ordem:

1. **frio** se o tom do NPC sobre quem fala é ruim: afeto `hostile` ou `cold`, confiança `distrust`, raiva `irritated` ou `furious`, ou mágoa `resentful` ou `bitter` (faixas do ADR 0010 §8.2, lidas de `relations`; com as relações desligadas o tom é neutro). O frio vence o serviço: o segurança zangado não é caloroso;
2. **serviço** se o NPC serve o governador em exercício (`req.relation === 'governor'` ou `delegate.principal`);
3. **formal** se tem cargo público (`CivicSelf.role` diferente de `civil`) e não está em serviço;
4. **rua** nos demais.

### 3.3 Cumprimento, pensamento ou reconhecimento; sem repetir; determinístico

- **Tipo (R3):** a **mensagem inteira** sendo um agradecimento ou despedida curta ("valeu", "obrigado, governador", "até amanhã", "tchau"; "falou" e "fui" só sozinhos) recebe só o **reconhecimento** (não há o que pensar). "O Carlos falou que você me leva", "não sou obrigado a aceitar" e "agradeço se puder me levar" são pedidos e passam pelo pensamento. As frases de reconhecimento são neutras ("Hum, certo, entendi.", "Compreendido, governador."): nunca soam como concordância, porque a resposta que vem depois pode recusar. Senão, o **primeiro contato da conversa** (o par NPC, jogador não falou nos últimos `LW_VOICE_FILLER_CONVERSATION_GAP_S`, 300 s) recebe cumprimento (tom `saudacao`) e os turnos seguintes, **pensamento** (tom `neutro`). O turno conta na conversa mesmo quando a frase é pulada: o cumprimento perdido não volta no turno seguinte.
- **Nunca a mesma frase duas vezes seguidas para o mesmo NPC** (`lastLine` por NPC, vale entre registros).
- **Determinismo:** os candidatos são ordenados por `sha256(semente | id da frase)`; a semente em produção é o id do evento (varia entre mensagens, estável se o turno repetir) e nos testes é uma string fixa.
- Estado só em memória, com teto de 2000 entradas por tabela: é cosmético, e perdê-lo num reinício só repete um cumprimento. Nada no banco.

## 4. Ordem e espera

### 4.1 No motor

`AgentService.emitFiller` roda em `decide()` logo depois de `prepareContext`, **em paralelo com o parse** (R7): o parse começa na hora e a fala de espera (duas transações curtas e a conferência do áudio) corre ao lado dele. O turno só **confirma ou falha depois que a fala terminou de ser enfileirada**, o que mantém a garantia de ordem (a fala de espera tem `seq` menor que a resposta). O `npc.say` leva:

- `filler: true`, `tone` `saudacao` (cumprimento) ou `neutro`, `speaker_name`;
- `idempotencyKey = event:<id>:filler` (repetir o turno não repete a frase) e `causedBy = event:<id>`;
- `deadline = agora + LW_VOICE_FILLER_DEADLINE_MS` (5 s): a ponte descarta o comando se não conseguir começar a tempo.

Erro na fala de espera nunca derruba o turno (vai para o log). **Falha da IA:** a frase fica sozinha e o caminho de falha de sempre responde depois (`TURN_FAILED_REPLY` ou o fallback para as regras).

### 4.2 A resposta depois do cumprimento (B1)

A frase falada vai para o `ReplyTarget` da decisão (`reply_target.filler = { kind, text, line_id }`), então a recomposição (reentrega, resposta tardia) a conhece. Na entrega:

- o compositor presencial recebe `already_said` (o texto da frase); o prompt mostra `acabou_de_dizer` em `<contato>` e a regra: "a pessoa disse isso em voz alta um instante atrás: continue dali, sem cumprimentar de novo e sem repetir";
- o texto da resposta (do LLM ou do template) perde a abertura de cumprimento no começo (`afterFiller`: "Opa, amigo! Em que posso ajudar?" vira "Em que posso ajudar?"). A abertura só sai quando vem seguida de pontuação ou do fim, ou de um vocativo (um ou mais: "senhor governador") com pontuação: "Pois não vou fazer isso", "Fala com o Roberto", "Salve o número" e "E aí ele disse" ficam intactos (a abertura também é verbo ou conector); na dúvida, não tira. Se só sobra o cumprimento, a sobra mínima é uma de "Pode falar.", "Diga.", "Estou ouvindo." ou "Em que posso ajudar?" que a fala de espera não tenha dito. Só depois de uma frase de **cumprimento**; depois de pensamento ou reconhecimento o texto passa como está;
- o tom `saudacao` da resposta vira `neutro` depois do cumprimento falado (`toneAfterFiller`): o aceno do ped já saiu na frase.

Teste do par exato: frase "Olá! Não esperava te ver por aqui." seguida de "Opa, amigo! ..." entrega "Em que posso ajudar?".

### 4.3 Na ponte

- **Servidor** (`server/voice.lua`, `modules/voice/voice.lua`): a frase entra na **mesma fila por jogador** (`Serial`) da resposta, então a ordem do motor é mantida. O áudio dela é pedido com prazo de 1 s (e não 3 s). Sem áudio a tempo, com voz do Kokoro ainda em síntese (`pending`) ou com erro, a frase é **descartada** (nada de legenda sozinha, nada de áudio atrasado), e o motivo (`act.why`) vai para o log de debug (R4). Se a resposta da IA já está na fila atrás dela, também é descartada sem pedir o áudio (`process_job`, puro e testado). Um `npc.say` normal com áudio pendente sai com `late_audio = true`, para o cliente saber que o áudio dele ainda vem.
- **Cliente** (`client/talk.lua`) (R1): a fila de falas é única e toca uma por vez, então a resposta que chega com a frase ainda tocando **espera o fim dela**, sem cortar e sem sobrepor. A frase de espera só entra se puder começar em até 1,5 s contando a fila (`Lines:wait_ms`) **e a voz da resposta anterior ainda tocando** (`Playback:blocked_ms`, a partir de `busy_until`), e é descartada se o **áudio atrasado** da resposta anterior ainda é esperado (`Playback:late_expected`). A frase de espera não avança o `seq` da `Playback`, então o áudio atrasado da resposta anterior nunca vira "fora de ordem" por causa dela. A resposta nunca é descartada por isso.

## 5. Áudio: pré-gerado, nunca esperado

`VoiceService.fillerAudios(speaker, textos, { fill })` resolve a voz **uma vez**, confere os arquivos de todas as candidatas juntos (pré-gerado e cache) e responde `boolean[]`; **nunca espera síntese**. O planejador chama o probe uma vez, em lote, e fica com a primeira candidata da ordem determinística cujo áudio existe; se nenhuma tem, pula o turno (`no_audio`).

- **Kokoro (Dora, Alex, Santa):** sem o áudio de `voice:pregen --fillers`, a frase é **pulada**. Nunca gera na hora (2 a 4 s de CPU por frase). **Aviso no boot (R8):** com a flag ligada, o motor confere a cobertura (`fillerCoverage`) e registra `voice.filler_audio_missing` com o que falta por voz do Kokoro.
- **Piper (Faber, Cadu):** **sem aquecimento de frases no boot**. A primeira candidata da ordem cujo áudio falta é gerada **em segundo plano**, **no máximo uma síntese por vez em todo o serviço** (R5: sem rajada de Piper competindo com a fala ao vivo), no processo já aquecido (cache em disco, o mesmo id que a fala usaria); a frase é pulada agora e sai na hora nas próximas. Sem `voice:pregen --fillers` o banco do Piper vai enchendo com o uso.

## 6. Lote `voice:pregen --fillers`

`npm run voice:pregen -- --fillers` (junta com `--manifest` e `--prologue`): para **cada voz do elenco** (`castVoices`: as 4 variações do Faber, as 3 do Cadu, a Dora, o Alex e o Santa = 10 vozes) gera **cada texto** do banco (109), em `LW_VOICE_PREGEN_DIR/<id>.wav`, no mesmo id que o motor calcula na hora (hash de voz + texto). Pula o que já existe; sai com 1 se alguma geração falhar; o relatório traz `voices`, `texts`, `generated`, `skipped`, `failed` e `outside_range`.

**Não rodar sem a voz ligada.** São 1090 áudios: 763 do Piper e 327 do Kokoro (2 a 4 s cada, uns 11 a 22 minutos de Kokoro, estimativa pela medição de `tools/kokoro/README.md`). Este PR não roda a geração.

## 7. Contrato

`npc.say` ganha `filler?: true` (só o literal `true`). Sem versão nova: ponte antiga ignora o campo e mostraria a frase como fala normal, mas o motor só emite com `voice` e `talk` em `LW_BRIDGE_CAPABILITIES` (motor e ponte saem do mesmo repositório). Documentado em `docs/CONTRACT.md` (capacidade `voice`), incluindo o `filler_no_voice` e o `filler_dropped`. O painel de privacidade do admin mostra `filler` (o texto continua oculto). A ponte acrescenta `late_audio` ao evento cliente `lw_bridge:talk:say` (interno do recurso, não é contrato com o motor).

## 8. Configuração

| Variável | Padrão | Efeito |
|---|---|---|
| `LW_VOICE_FILLER_ENABLED` | `false` | Liga a fala de espera. Exige `LW_VOICE_ENABLED`, `voice` e `talk` na ponte; sem eles o boot avisa e não monta. |
| `LW_VOICE_FILLER_CONVERSATION_GAP_S` | `300` | Silêncio que encerra a conversa (a próxima mensagem volta a ser cumprimento). |
| `LW_VOICE_FILLER_DEADLINE_MS` | `5000` | Prazo para a ponte começar a frase; passou, o comando é descartado. |

## 9. Limites e o que fica para depois

- **Duração real:** o intervalo de 2 a 4 s é pelo tamanho do texto. A medição com o Piper e o Kokoro reais é feita no primeiro `voice:pregen --fillers` (relatório `outside_range`) e no teste em jogo (`docs/lw_bridge-teste-manual.md`).
- **Parser LLM:** o motor decide pelo parser configurado (`parser.name === 'llm'`) e pelo disjuntor; se o orçamento estourar no meio e o turno cair nas regras, a frase já saiu (inofensiva).
- **Frase de espera e memória do NPC:** a frase é um `npc.say` da outbox, não uma decisão; não entra no histórico do diálogo nem na memória do NPC.
- **Voz de rua sem diálogo de IA** (`ambient_talk`): sem frase, por decisão do produto.
- **Estado em memória:** com mais de um motor ativo cada instância tem o seu; efeito colateral possível é um cumprimento repetido. Aceito.
- **Temperamento fora da segurança:** só a segurança do governador tem `ReplyVoice.temperament`; os demais usam as frases comuns.
