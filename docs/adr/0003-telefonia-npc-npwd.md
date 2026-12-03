# ADR 0003 — Telefonia do NPC via npwd

- Status: **proposto** (spike para F2-06 e F1-13 parte 2; lote B4)
- Data: 2026-12-03
- Contexto no plano: PLAN.md §1 passo 3, §2 (não editar npwd/Qbox), BACKLOG B4/C5, CONTRACT.md §1 `phone.message.inbound`, §2 `phone.send_message`, §4; documento §8.

## Contexto

O slice do Carlos precisa que o jogador converse com um NPC pelo app **Mensagens** do npwd como se fosse outro contato, e que as respostas do NPC apareçam ali como conversa normal. Ligações de voz ficam para depois (D5), mas o jogador vai tentar ligar e isso não pode travar o telefone.

Restrições: a `lw_bridge` só pode usar exports, eventos e callbacks públicos; não editamos `npwd`, `qbx_npwd` nem `qbx_core`; a ponte não decide nada de negócio.

### Versões inspecionadas (instalação em `D:\LivingWorld\server-data`)

| Recurso | Versão | Fonte |
|---|---|---|
| npwd | **3.15.1-beta.2** (pré-release "Nightly", publicada em 2025-03-27, mesmo dia da 3.16.0 estável) | `resources/[npwd]/npwd/fxmanifest.lua`; `gh release list -R project-error/npwd` |
| qbx_npwd | 1.0.0 | `resources/[npwd]/qbx_npwd/fxmanifest.lua` |
| qbx_core | 1.24.1 | `resources/[qbx]/qbx_core/fxmanifest.lua` |

O npwd vem compilado: o código servidor é um único bundle `resources/[npwd]/npwd/dist/game/server/server.js` (≈2,6 MB). Os números de linha abaixo valem para **esse** arquivo dessa versão. O fonte correspondente está em `apps/game/server/...` no repositório oficial (links abaixo).

## Evidência: o que o npwd expõe (confirmado no código instalado)

### Exports de servidor

| Export | Onde (dist/game/server/server.js) | Fonte oficial | Comportamento verificado |
|---|---|---|---|
| `onMessage(phoneNumber, cb)` | l. ~54175, `server/messages/middleware/onMessage.ts` | [onMessage.ts](https://github.com/project-error/npwd/blob/master/apps/game/server/messages/middleware/onMessage.ts) | Grava `cb` num `Map` chaveado pelo número (**um callback por número; um novo registro sobrescreve**). Chamado em `npwd:sendMessage` (l. ~54214) **depois da tentativa de gravação** (o `handleSendMessage` captura os próprios erros e responde `status: "error"` sem rejeitar, então o callback dispara mesmo se o `INSERT` falhar), só para conversa 1:1 (grupo é ignorado: `numbers.length > 1`). Contexto: `{ data: { ...dados enviados pelo cliente (conversationId, conversationList, message, sourcePhoneNumber, is_embed, embed), tgtPhoneNumber }, source }`. **Não traz o id da mensagem gravada.** O mapa não é limpo quando o recurso registrante para. |
| `emitMessage({ senderNumber, targetNumber, message, embed? })` | l. ~55663, `server/messages/middleware/emitMessage.ts` | [emitMessage.ts](https://github.com/project-error/npwd/blob/master/apps/game/server/messages/middleware/emitMessage.ts) | Chama `MessagesService.handleEmitMessage` (l. ~52231): cria a conversa `senderNumber+targetNumber` se não existir, grava a mensagem (autor = `senderNumber`; `user_identifier` cai para o próprio número quando o remetente não é jogador), marca como não lida e, **se o destinatário estiver online**, emite `npwd:createMessageConversationSuccess`, `npwd:sendMessageSuccess` e `npwd:createMessagesBroadcast` (notificação). Se o destinatário estiver offline, fica gravada e aparece quando ele abrir o app. **Erros são engolidos** (`console.log`) — o export resolve sem indicar falha. |
| `onCall(phoneNumber, cb)` | l. ~52314, `server/calls/middleware/index.ts` + `OnCallService` (l. ~51780) | [index.ts](https://github.com/project-error/npwd/blob/master/apps/game/server/calls/middleware/index.ts), [oncall.service.ts](https://github.com/project-error/npwd/blob/master/apps/game/server/calls/middleware/oncall.service.ts) | Middleware de chamada para um número. `addHandler` faz `push` (l. ~51783): **handlers se acumulam** por número e não há export para removê-los; só são limpos no `onResourceStop` do recurso registrante (l. ~52362) ou quando o npwd reinicia. Contexto: `{ receiverNumber, incomingCaller: { source, name, number }, next(), exit(), reply(msg), forward(numero, anonimo?) }`. `reply` usa o mesmo `handleEmitMessage` (SMS do número chamado para quem ligou). O controller `npwd:beginCall` (l. ~52367-52373) faz `await` no middleware e depois **sempre** chama `handleInitializeCall`. Ver decisão 5 para o efeito de `next()`/`exit()`. `console.log(handlerList.length)` (l. ~51808) roda em toda chamada para número com handler. |
| `generatePhoneNumber()` | l. ~55602 | docs | Gera número no formato `config.general.phoneNumberFormat` checando unicidade só na tabela `players`. **Não usar** para NPC (ver decisão 3). |
| `newPlayer`, `unloadPlayer` | l. ~55608 | docs | Usados pelo `qbx_npwd`; a ponte não chama. |
| `getPlayerData({ source? \| identifier? \| phoneNumber? })` | l. ~55630 | docs | Retorna `{ phoneNumber, firstName, lastName, name, identifier, source }` de jogador **online**; `null` caso contrário. |
| `isPhoneNumberBusy(n)`, `isPlayerBusy(src)` | l. ~55654 | docs | Estado de chamada. |
| `emitRconMessage(src, data)` | l. ~55689 | — | Só reenvia `npwd:sendMessageSuccess` ao cliente; não grava nada. Não usar. |

Documentação oficial: [Server exports](https://projecterror.dev/docs/npwd/api/server-exports) (atualizada em 2024-05-23) e [Client exports](https://projecterror.dev/docs/npwd/api/client-exports). A doc bate com o código instalado nos nomes e formas, com duas diferenças relevantes: (a) não diz que `onMessage` sobrescreve e não é limpo ao parar o recurso; (b) não diz que `emitMessage` engole erros.

### Export de cliente relevante

| Export | Onde | Comportamento |
|---|---|---|
| `fillNewContact({ name, number, avatar })` | `dist/game/client/client.js` (minificado, linha 3: `c("fillNewContact", ...)` → NUI `npwd:addContactExport`) | Abre o app Contatos com o formulário preenchido. **O contato só é criado quando o jogador confirma.** |

### O que **não** existe

- Nenhum export de servidor para **criar contato** no celular de um jogador. O único caminho de escrita é o evento de rede `npwd-contact-add` (l. ~52662), que usa o `source` de quem chamou — só o cliente do próprio jogador. `config.json > defaultContacts` vale para **todos** os jogadores e exige editar a config do npwd.
- Nenhum export para o servidor **iniciar uma ligação** de um número que não é jogador para um jogador (o cliente tem `startPhoneCall`, mas é o jogador ligando).
- Nenhum mecanismo de áudio para uma "parte" não jogadora numa chamada (a voz é `pma-voice`, canal entre dois jogadores).

### Número do jogador (qbx_core → qbx_npwd → npwd)

- `qbx_core` gera `charinfo.phone` com `GenerateUniqueIdentifier('PhoneNumber')` (`server/player.lua:646`), cuja regra está em `config/server.lua:36-39`: `math.random(100,999) .. math.random(1000000,9999999)` → **string de 10 dígitos, sem separadores**, unicidade checada só contra jogadores.
- `qbx_npwd/server.lua`, no `QBCore:Server:PlayerLoaded`: copia `tostring(charinfo.phone)` para `players.phone_number` e chama `exports.npwd:newPlayer({ source, phoneNumber, identifier = citizenid, firstname, lastname })`. Também faz isso para quem já está online no start do recurso.
- Logo, no npwd: **identificador do jogador = `citizenid`** (as tabelas `npwd_*` usam `identifier` = citizenid; o `qbx_core/config/server.lua:76-77` confirma ao listar `npwd_phone_contacts.identifier` para limpeza de personagem) e **número = `charinfo.phone`**.
- `config.json` do npwd: `customPhoneNumber.enabled = false`, `general.phoneNumberFormat = "/(\d{3})(\d{3})(\d{4})/"` (só exibição/geração própria), `database.phoneNumberColumn = "phone_number"`.
- Lookup reverso na ponte: `exports.qbx_core:GetPlayerByPhone(numero)` (`server/functions.lua:130-138`, só online) ou `exports.npwd:getPlayerData({ phoneNumber = numero })`.

## Decisões

### 1. Detectar mensagem do jogador para NPC: `exports.npwd:onMessage`

Para cada número recebido em `GET /v1/bridge/npc-numbers`, a ponte registra `exports.npwd:onMessage(numero, handler)`. O handler:

1. Resolve o jogador pelo `ctx.source` (`exports.qbx_core:GetPlayer(source)` → `citizenid`, `charinfo.phone`). Se não resolver, loga e descarta.
2. Valida tamanho/tipo do texto (o npwd grava até 512 caracteres em `npwd_messages.message`); ignora `is_embed` no MVP (registra `has_embed`).
3. Gera um `id` UUID **uma vez** e enfileira `phone.message.inbound` com `from_citizenid`, `from_number` (do Qbox, não do payload do cliente), `to_number` (`ctx.data.tgtPhoneNumber`), `text`, `npwd_conversation_id` (`ctx.data.conversationId`).
4. Retorna rápido (não faz HTTP dentro do callback; a fila da ponte já faz retry).

Re-registro obrigatório:
- no start da `lw_bridge` (depois do primeiro `npc-numbers`);
- quando a lista de números mudar (refresh de 60 s): registrar novos; para removidos, sobrescrever com um handler que só loga (não há "unregister"; isso funciona porque `onMessage` **sobrescreve** — não vale para `onCall`, ver decisão 5);
- em `onServerResourceStart` do `npwd` (o mapa do npwd é recriado vazio).

Na prática o handler é o mesmo para todos os números e consulta o mapa atual número→NPC da ponte; se o número não for mais de NPC, só loga e não gera evento.

A ponte não interpreta o texto; quem decide é o motor (IA propõe, regras validam).

Alternativa descartada: escutar o evento de rede `npwd:sendMessage` ou fazer polling em `npwd_messages`. O evento é interno (não documentado, nome com typo em vizinhos como `nwpd:deleteConversation`) e o polling acopla ao schema e não dá o `source`.

### 2. Entregar mensagem do NPC: `exports.npwd:emitMessage`

`phone.send_message` vira:

```lua
exports.npwd:emitMessage({ senderNumber = from_number, targetNumber = to_number, message = text })
```

- A conversa aparece no app Mensagens como conversa 1:1 normal, com notificação se o jogador estiver online; se estiver offline, fica gravada e não lida (comportamento de SMS real). Por isso, **como exceção explícita** à regra geral do CONTRACT §2 ("a ponte pode recusar por ... jogador offline"), a ponte **não** recusa `phone.send_message` por jogador offline (ver ajuste 3).
- O npwd não confirma entrega (erros só vão para o console). A ponte reporta `ok` quando o export retornou sem erro, com `data.online` dizendo se havia jogador online com aquele número. `delivered` passa a significar "entregue ao npwd".
- **`emitMessage` é `async` em JS.** Como `handleEmitMessage` engole os erros, a Promise quase sempre resolve; "retornou sem erro" equivale, na prática, a "foi chamado". A implementação (F2-06) deve conferir se a chamada a partir do Lua espera a Promise (no runtime do FiveM, exports JS assíncronos chamados de Lua podem retornar antes de concluir) e, de todo modo, não tratar o retorno como prova de entrega. O único sinal real de falha é o log do npwd.
- Idempotência (at-most-once): `emitMessage` não é idempotente. A ponte grava no KVP o estado `started` com o `id` do comando **antes** de chamar o export e, depois, o resultado final (mesmo mecanismo dos comandos de dinheiro).
  - Comando repetido com resultado final no KVP → reenvia o resultado salvo, sem chamar o export.
  - Comando encontrado após reinício com `started` e **sem** resultado final (a ponte caiu entre gravar e terminar) → reporta `failed` com `detail: "unknown_after_restart"` e **nunca** reenvia. Assim o motor não fica com comando pendente para sempre (PLAN §5 item 6) e não há duplicação; o motor decide se manda uma nova mensagem (com novo `id`).
  - Risco aceito: nesse caso a mensagem pode ter sido entregue ou não; preferimos perder ou repetir por decisão do motor a duplicar automaticamente.
- Texto: a ponte recusa (`rejected`, `detail: "text_too_long"`) acima de 500 caracteres; quebrar mensagens longas é papel do motor.
- `embed` de localização (`{ type = "location", coords, phoneNumber }`) fica para depois (ex.: "estou aqui"), mas o export já suporta.
- O npwd busca o número do jogador pelo número, então o motor precisa mandar `to_number` (ver ajustes).

### 3. Número do NPC

- Formato: **10 dígitos, só números**, igual ao `charinfo.phone` do Qbox (comparação de string exata no npwd: `conversationList` = `"numA+numB"`, e o mapa do `onMessage` é por string).
- Faixa reservada sem colisão: o gerador do `qbx_core` produz `AAA` (100–999) + `BBBBBBB` (1000000–9999999), portanto **o 4º dígito nunca é `0`**. Números de NPC usam o padrão `NNN0NNNNNN`, com prefixo fixo `555` → `5550XXXXXX` (ex.: Carlos `5550100001`, exibido como `555-010-0001` pelo `phoneNumberFormat`). Isso dá 1 milhão de números e não depende de consultar o banco.
- O motor é a autoridade (coluna `citizens.phone_number`, única) e só emite números que casam `^5550\d{6}$`. A ponte valida o padrão ao receber `npc-numbers` e ignora (com log) o que não casar.
- Guarda extra no start da ponte: para cada número de NPC, `exports.qbx_core:GetPlayerByPhone(n)` e `exports.npwd:getPlayerData({ phoneNumber = n })` devem ser `nil`; se não forem, a ponte não registra aquele número e loga erro. (Não cobre jogador offline; por isso o plano de teste inclui uma conferência manual única.)
- Se alguém mudar `identifierTypes.PhoneNumber` no `qbx_core`, a garantia cai — registrado em Riscos.

Alternativa descartada: `exports.npwd:generatePhoneNumber()` — gera no formato com hífens do npwd (diferente do Qbox) e só checa a tabela `players`.

### 4. Contato do NPC no celular ao ser contratado (C5)

Ordem preferida, sem tocar em tabelas do npwd:

1. **Primeira mensagem do NPC** via `emitMessage` ao fechar o contrato ("Oi, aqui é o Carlos, seu motorista. Salva meu número."). Isso já cria a conversa no app Mensagens; é o que garante o canal.
2. **Sugestão de contato** com o export de cliente `fillNewContact({ name = display_name, number = numero, avatar = '' })`, disparado pela parte cliente da `lw_bridge` (`TriggerClientEvent` para o jogador). O npwd abre Contatos com o formulário preenchido e o jogador confirma. Respeita o celular como item (`PhoneAsItem` via `qbx_npwd:HasPhone`): se o jogador não tiver celular, só a mensagem fica.

Isso pede um comando novo `phone.suggest_contact` (ver ajustes). O motor manda quando o contrato é criado; a ponte só executa. Como `HasPhone` é export **de cliente** do `qbx_npwd` (`[npwd]/qbx_npwd/client.lua:33`) e `fillNewContact` também roda no cliente, o resultado exige **ida e volta servidor → cliente → servidor**:

1. O servidor da ponte verifica se o jogador está online (senão `rejected`, `detail: "player_offline"`) e manda `TriggerClientEvent('lw_bridge:client:suggestContact', src, { request_id, number, display_name })`.
2. O cliente chama `exports.qbx_npwd:HasPhone()`; se `true`, chama `exports.npwd:fillNewContact(...)`; responde `TriggerServerEvent('lw_bridge:server:suggestContactResult', request_id, shown)`.
3. O servidor só aceita a resposta se `request_id` estiver pendente **e** a origem (`source`) for o jogador para quem foi enviado; ignora o resto.
4. **Timeout** (config, padrão 10 s) sem resposta → `failed` com `detail: "client_timeout"`.

Repetir o comando só reabre o formulário (inofensivo); não precisa de dedupe por KVP além do `id` já executado.

Alternativas descartadas:
- `INSERT` direto em `npwd_phone_contacts` (identifier = citizenid) via oxmysql: funciona sem interação, mas escreve em tabela de outro recurso, depende do schema da versão e o cliente só vê depois de recarregar a lista. Fica como plano B documentado se o teste mostrar que `fillNewContact` é ruim para a experiência; exigiria ADR próprio.
- `defaultContacts` no `config.json`: global (todos veem o Carlos, contratado ou não) e exige editar config do npwd.

### 5. Chamadas de voz (MVP: caixa postal automática)

O npwd não tem nada pronto para uma parte não jogadora: sem `onCall`, uma ligação para número que não é jogador já cai em "indisponível" (`handleInitializeCall`, l. ~50746, grava em `npwd_calls` com `isUnavailable`). Não há como o servidor iniciar ligação para o jogador nem injetar áudio.

#### Como o npwd trata o middleware (confirmado no código)

O controller `npwd:beginCall` (l. ~52367-52373) é `await oncall_service_default.handle(reqObj, resp)` seguido **sempre** de `calls_service_default.handleInitializeCall(reqObj, resp)`.

| O handler chama | O que acontece |
|---|---|
| nada (nem `next()` nem `exit()`) | A Promise de `CallMiddleware.invoke` (l. ~52326-52358) nunca resolve; o `await` fica pendurado, `handleInitializeCall` **não** roda e o cliente não recebe resposta: **a ligação trava**. Não há resposta dupla. |
| `exit()` | `reject()` cai no `catch` de `OnCallService.handle` (l. ~51816-51834): responde `isUnavailable` e agenda `npwd:callRejected` em 2 s. Depois o controller **ainda** chama `handleInitializeCall`, que responde **de novo** (o `promiseResp` do `onNetPromise` não tem guarda, então é `emitNet` duplo) e grava a chamada em `npwd_calls`. |
| `next()` | Resolve `NEXT`; o laço passa ao próximo handler e, ao fim, `handleInitializeCall` roda uma vez. Como o número do NPC não é de jogador, `getIdentifierFromPhoneNumber(..., true)` devolve `null` e cai no ramo `!receiverIdentifier` (l. ~50760-50771): grava em `npwd_calls` e responde **uma única vez** `isUnavailable: true`. Sem o `callRejected` de 2 s. |

#### Decisão: `reply()` + `next()`

`next()` dá o mesmo resultado visível ("indisponível") com **uma única resposta** ao cliente e sem o evento extra de 2 s, usando o caminho normal do npwd para número inexistente. `exit()` fica descartado por responder duas vezes. O passo 8 do plano de teste confirma a experiência (se a tela de "indisponível" via `next()` for ruim, reavaliar `exit()`).

O handler, **um único para todos os números**:

1. Consulta o mapa **atual** número→NPC da ponte. Se `receiverNumber` não for mais de NPC → `ctx.next()` sem `reply` e sem evento (fim).
2. `ctx.reply("<texto curto vindo da config da ponte>")` — ex.: "Não consigo atender agora. Me manda mensagem."
3. Enfileira o evento novo `phone.call.inbound` `{ from_citizenid, from_number, to_number, outcome: "auto_declined" }` para o motor registrar a chamada perdida (memória do NPC, possibilidade de responder por texto). `from_citizenid`/`from_number` vêm do Qbox pelo `incomingCaller.source`.
4. `ctx.next()`.

Tudo dentro de `pcall`; em qualquer erro, chamar `ctx.next()` (o handler **nunca** pode terminar sem `next()`/`exit()`, senão a ligação trava).

#### Registro: uma vez por número, sem acumular

Ao contrário de `onMessage`, `onCall` **acumula** handlers (`addHandler` faz `push`, l. ~51783) e não tem export de remoção. Registrar de novo o mesmo número geraria vários `reply` (SMS duplicados) por ligação; "sobrescrever" um número removido não é possível. Por isso:

- A ponte mantém um conjunto local `oncall_registered` de números já registrados e chama `exports.npwd:onCall` **uma única vez por número** durante a vida do npwd.
- No refresh de 60 s, só registra números novos que ainda não estão no conjunto. Números removidos continuam registrados no npwd, mas o handler cai no passo 1 (`next()` sem efeito), então a ligação se comporta como para qualquer número inexistente.
- `onServerResourceStart` do `npwd` → zerar `oncall_registered` (o npwd recomeça sem handlers) e registrar tudo de novo.
- Restart da `lw_bridge` → o npwd já remove os handlers dela (`resetResource` no `onResourceStop`, l. ~52362) e o conjunto local nasce vazio; registrar tudo no start.
- O `console.log(handlerList.length)` do npwd vai aparecer no console em toda ligação para número de NPC; é ruído aceito.

O texto do `reply` é fixo na config (não depende do motor) para não haver ida e volta durante a chamada; o motor pode depois mandar uma mensagem personalizada com `phone.send_message`.

Depois do MVP (D5): chamada de voz real exigiria um "jogador fantasma"/canal `pma-voice` com áudio sintetizado ou um app próprio no npwd — fora deste ADR. NPC ligando espontaneamente: no MVP vira mensagem.

## Ajustes ao contrato (propostos; CONTRACT.md não foi editado)

1. **§1 `phone.message.inbound`**: trocar `npwd_message_id?` por `npwd_conversation_id?` (o npwd não entrega o id da mensagem no `onMessage`) e acrescentar `has_embed: bool`. A idempotência continua no `id` do evento, gerado uma vez pela ponte.
   `{ from_citizenid, from_number, to_number, text, npwd_conversation_id?, has_embed }`
2. **§1 novo evento `phone.call.inbound`**: `{ from_citizenid, from_number, to_number, outcome: "auto_declined" }` (outros `outcome` reservados para quando houver voz: `answered`, `missed`).
3. **§2 `phone.send_message`**: payload `{ from_number, to_citizenid, to_number, text }`; `to_number` passa a ser obrigatório (o motor recebe em `player.loaded`) porque o npwd endereça pelo número e o jogador pode estar offline. `text` com 1 a 500 caracteres. Resultado `data: { delivered: bool, online: bool }`, onde `delivered` = aceito pelo npwd. **Exceção explícita** à regra de §2 "a ponte pode recusar por ... jogador offline": essa regra não se aplica a `phone.send_message`; jogador offline gera `ok` com `online: false` (a mensagem fica gravada no celular). A redação de §2 deve passar a dizer "jogador offline, exceto `phone.send_message`".
4. **§2 regras**: estender a deduplicação por KVP (hoje só para dinheiro) a `phone.send_message`, porque o npwd não deduplica. Semântica at-most-once: a ponte grava `started` antes do export e o resultado final depois; `id` com resultado final → reenvia o resultado salvo; `id` com `started` sem resultado após reinício → `failed` com `detail: "unknown_after_restart"`, **sem reenviar**. Novas tentativas são decisão do motor, com novo `id`.
5. **§2 novo comando `phone.suggest_contact`**: `{ to_citizenid, number, display_name, avatar_url? }` → `data: { shown: bool }`. `rejected` (`player_offline`) se o jogador estiver offline; `ok` com `shown: false` se ele não tiver celular; `failed` (`client_timeout`) se o cliente não responder dentro do timeout da ponte (padrão 10 s). Exige ida e volta servidor → cliente → servidor porque `HasPhone` e `fillNewContact` são exports de cliente.
6. **§4 números de NPC**: fixar o formato `^5550\d{6}$` (10 dígitos, só números, 4º dígito 0 — faixa que o `qbx_core` não gera), o motor como autoridade com unicidade, e a ponte ignorando números fora do padrão ou já usados por jogador online. Dizer que a ponte registra `onMessage` (re-registrável, sobrescreve) e `onCall` (**uma vez por número** durante a vida do npwd, porque acumula) e que, quando o `npwd` reinicia, registra tudo de novo. Número removido do mapa deixa de gerar eventos, mesmo que o handler continue registrado no npwd.

## Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Versão instalada é **pré-release** (3.15.1-beta.2); existe 3.16.0 estável do mesmo dia | Comportamento pode mudar em atualização | Fixar a versão no doc de instalação; ao atualizar, repetir o plano de teste. Os exports usados (`onMessage`, `emitMessage`, `onCall`, `getPlayerData`, `fillNewContact`) estão na doc oficial, então são API pública. |
| `onMessage` sobrescreve por número e não é limpo quando a ponte para | Outro recurso registrando o mesmo número rouba as mensagens; após restart da ponte o callback antigo falha até re-registrar | Faixa `5550…` exclusiva da Living World; re-registrar no start da ponte e no start do npwd; teste de restart no plano. |
| `emitMessage` engole erros | Ponte reporta `ok` sem entrega real (ex.: banco fora) | `delivered` = aceito pelo npwd; teste manual confere a conversa; logs do npwd (`sv_npwd.log`) no runbook. |
| Comparação de número por string exata | Jogador que digitar `555-010-0001` (com hífen) cria outra conversa que não chega ao NPC | Incentivar o contato salvo (`fillNewContact`) e a primeira mensagem do NPC; testar no plano se a UI normaliza. Se não normalizar, avaliar registrar `onMessage` também na variante com hífens (ADR futuro). |
| Handler `onCall` que termina sem `next()`/`exit()` | O `await` do controller nunca resolve, `handleInitializeCall` não roda e a ligação trava (sem resposta ao cliente) | Handler sempre em `pcall`, com `next()` garantido no fim e no erro. |
| `exit()` faria o controller responder duas vezes (`catch` do `OnCallService` + `handleInitializeCall`) e emitir `callRejected` em 2 s | Resposta duplicada ao cliente | Usar `next()` (resposta única "indisponível"); passo 8 do teste confirma. |
| `onCall` acumula handlers e não tem remoção | Re-registro gera SMS duplicados; número removido continuaria respondendo | Registrar uma vez por número (conjunto local zerado no restart do npwd); handler consulta o mapa atual e faz `next()` sem efeito para número que não é mais de NPC; passo 9 do teste. |
| `console.log(handlerList.length)` do npwd em toda ligação para número com handler | Ruído no console | Aceito. |
| `onMessage` dispara após a *tentativa* de gravação | O motor pode receber inbound de mensagem que falhou ao gravar no npwd | Impacto baixo; aceito. |
| `emitMessage` assíncrono chamado do Lua | O retorno pode não refletir a conclusão | Tratar retorno só como "chamado"; conferir na implementação. |
| Cliente não responde ao `phone.suggest_contact` | Comando pendurado | Timeout na ponte → `failed` (`client_timeout`). |
| Mudança em `qbx_core` `identifierTypes.PhoneNumber` | Colisão de número | Guarda no start da ponte; checklist de atualização do Qbox. |
| Eventos de rede internos (`npwd:sendMessage`, `npwd:beginCall`, `npwd-contact-add`) | Instáveis entre versões | **Não usados**; só exports documentados. |
| `fillNewContact` depende de UI/celular visível e do item `phone` | Contato pode não ser salvo | A primeira mensagem já garante a conversa; plano B (INSERT) documentado. |
| Mensagem do jogador gravada antes do callback | Se o motor estiver fora, o texto já está no celular mas o evento fica na fila da ponte (memória) | Fila com retry da ponte; perda só se a ponte reiniciar antes de entregar — aceitável no MVP e registrado. |

## Plano de teste manual

Pré-requisitos: servidor com `npwd`, `qbx_npwd`, `lw_bridge`; motor rodando com Carlos semeado (`5550100001`); um personagem com o item `phone`; logs do npwd com `debug.level` padrão.

0. **Colisão (uma vez, pelo administrador, leitura):** no MariaDB, `SELECT citizenid FROM players WHERE phone_number LIKE '5550%' OR JSON_VALUE(charinfo,'$.phone') LIKE '5550%';` deve vir vazio.
1. **Registro:** subir a ponte; log mostra `onMessage`/`onCall` registrados para `5550100001`; nenhum erro de colisão.
2. **Inbound:** no app Mensagens, nova conversa para `5550100001`, enviar "me busca". Esperado: a mensagem aparece enviada; o motor recebe um `phone.message.inbound` com `from_citizenid` certo e `to_number = "5550100001"`; um único evento (sem duplicata).
3. **Formato:** repetir digitando `555-010-0001`. Anotar se a UI normaliza. Se não normalizar, o evento não chega (risco conhecido); registrar o resultado no PR do F2-06.
4. **Outbound online:** motor emite `phone.send_message` de `5550100001`. Esperado: notificação no celular, mensagem na mesma conversa, autor = número do Carlos (ou nome, se o contato estiver salvo); resultado `ok` com `online: true`.
5. **Outbound offline:** jogador desconectado; enviar comando; reconectar. Esperado: mensagem não lida na conversa; resultado `ok` com `online: false`.
6. **Idempotência:** (a) reenviar o mesmo comando (mesmo `id`) já concluído → uma única mensagem no celular e o mesmo resultado reportado; (b) simular queda entre `started` e o resultado (ex.: KVP com `started` gravado à mão em ambiente de teste, ou matar a ponte durante o envio) e reiniciar → resultado `failed` com `detail: "unknown_after_restart"`, nenhum reenvio, comando sai de pendente no motor.
7. **Contato:** `phone.suggest_contact`. Esperado: Contatos abre preenchido com "Carlos" e `5550100001`; após confirmar, a conversa passa a mostrar "Carlos"; resultado `ok` com `shown: true`. Sem o item `phone`: `ok` com `shown: false`. Jogador offline: `rejected` (`player_offline`). Cliente sem responder (ex.: `lw_bridge` cliente parado/travado em teste): `failed` (`client_timeout`) após o timeout.
8. **Chamada:** ligar para `5550100001`. Esperado: tela de indisponível (via `next()`), **um único** SMS automático do Carlos com o texto da config, um único evento `phone.call.inbound` no motor, telefone utilizável em seguida, chamada no histórico do npwd. Anotar se a experiência é aceitável; se não for, reavaliar `exit()` (resposta dupla + `callRejected` em 2 s).
9. **Número removido:** retirar um número de teste da lista do motor (ex.: segundo NPC `5550100002`), esperar o refresh de 60 s e (a) ligar para ele → indisponível **sem** SMS e **sem** `phone.call.inbound`; (b) mandar mensagem → nenhum `phone.message.inbound`. Readicionar o número e repetir → volta a ter **um** SMS por ligação (não dois: o `onCall` não foi registrado de novo).
10. **Restart do npwd:** `restart npwd` (em ambiente de teste) e repetir 2 e 8. Esperado: a ponte re-registrou sozinha e a ligação gera **um** SMS só.
11. **Restart da ponte:** `restart lw_bridge` e repetir 2 e 8. Esperado: funciona sem reiniciar o npwd; ligação gera **um** SMS só (handlers antigos foram removidos pelo npwd).
12. **Grupo:** criar conversa em grupo com o número do Carlos e outro jogador. Esperado: nenhum evento (o npwd ignora grupo no `onMessage`) — comportamento documentado, não bug.

## Consequências

- A `lw_bridge` depende de 5 exports públicos do npwd e de 2 do qbx_core; nenhum arquivo de terceiros é editado e nenhuma tabela `npwd_*` é escrita pela ponte.
- O contrato precisa de uma revisão v0 → v0.1 (seção acima) antes de F2-06 ser implementada.
- Voz real e ligação iniciada pelo NPC ficam explicitamente fora do MVP.
