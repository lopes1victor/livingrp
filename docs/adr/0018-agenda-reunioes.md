# ADR 0018: Agenda do governador: reuniões marcadas pela conversa (F5-20, primeira fatia)

- **Status:** proposto
- **Data:** 2026-12-05
- **Migração:** 0064
- **Relaciona:** ADR 0004 (turno do agente), ADR 0010 (relações, memória com causa), ADR 0011 (governo, painel, interesses e reações às medidas), #123 (palácio e gabinete), #125 (pedido político), capacidades `talk` e `voice`

## 1. Contexto

O governador conversa com secretários, deputados e assessores por SMS e cara a cara. O pedido político (#125) já faz o NPC decidir pelo cargo, pelo interesse e pela relação. Mas não há agenda: "vamos marcar uma reunião" não vira nada no mundo, e o gabinete do palácio (#123) só tem a recepcionista e o assessor de cenário.

Esta fatia cria a agenda:
- o pedido de reunião na conversa;
- a decisão do NPC;
- a reunião na agenda, com lembrete;
- o NPC esperando no gabinete;
- o custo de faltar.

## 2. Decisão

### 2.1 O pedido

- **Quem pede:** só o governador em exercício (o titular do mandato ativo).
- **A quem:** secretário, vice-governador (a assessoria) ou deputado.
- **Por onde:** SMS ou conversa presencial.
- **Como se reconhece:** por regras, sem IA. O texto precisa falar de reunião ("reunião", "audiência", "encontro") com um verbo de marcar ("marcar", "agendar", "conversar no palácio"...). Ele pode trazer dia e hora:
  - dia: "hoje", "amanhã", "depois de amanhã" ou um dia da semana;
  - hora: "às 15h", "15h30", "15:30", "às 3 da tarde" ou "meio-dia";
  - só o período: "de manhã" é 10h, "à tarde" é 15h, "à noite" fica fora do expediente.
- **Onde entra:** o pedido não passa pelo parser nem pelo compositor de resposta. Um gancho no `AgentService`, antes do turno, decide e responde por template. O evento ganha o marcador `agent.inbound_ignored` com `reason: "pre_turn"` e `by` (o que o gancho fez, como `meeting_scheduled`), e sai da fila como os outros marcadores. É o mesmo marcador da resposta ao NPC rebaixado: o índice parcial da 0025 já o cobre, sem migração. A resposta sai pelo canal da conversa, com a chave `event:<id>:<by>`.
- **Fora do gancho:** qualquer outra mensagem segue o turno de sempre.
- **Proposta aberta:** enquanto há uma proposta do NPC esperando, o governador responde:
  - "sim", "pode ser", "fechado"... confirma;
  - "não" ou "deixa" desiste;
  - outra hora pede de novo.
- **Desmarcar:** "desmarcar" ou "cancelar a reunião" cancela a reunião marcada.

### 2.2 A decisão do NPC

A conta é determinística, em inteiros, com o que já existe:

| Termo | Fonte | Valor |
|---|---|---|
| Cargo | `readCivic` (#125) | secretário +300, vice +250, deputado da base +150, deputado fora da base −100 |
| Relação | `readTone` → `regardOf` (#125) | boa +250, neutra 0, ruim −450 |
| Interesse | soma de `gov_policy_reactions.impact` do NPC nos últimos 14 dias virtuais (o que as medidas do governo fizeram com a pauta dele, ADR 0011 emenda 3) | metade da soma, entre −300 e +300 |
| Lealdade | temperamento (`loyalty`, 0 a 100) | (lealdade − 50) × 4 |

O resultado:
- **Recusa** com escore abaixo de 0.
- **Outro horário** com escore entre 0 e 249, quando o horário pedido é para menos de 24 horas virtuais: o NPC propõe o primeiro horário livre depois disso.
- **Aceita** com 250 ou mais. Também aceita entre 0 e 249 quando o pedido já é para 24 horas ou mais.

O horário precisa ser válido, ou o NPC propõe o primeiro horário livre:
- dentro do expediente, com início das 8h às 19h;
- arredondado para a meia hora;
- pelo menos 60 minutos virtuais à frente e até 14 dias;
- sem outra reunião viva do governador nem do NPC a menos de 60 minutos.

Um pedido sem hora também vira proposta do NPC. A reunião marcada ou proposta grava as entradas da conta em `decision`.

### 2.3 A agenda

- **Uma reunião viva por par** (governador, NPC): os estados vivos são `proposed`, `scheduled` e `waiting`. Pedir de novo devolve o horário que já existe.
- **Lembrete:** um SMS do próprio NPC, `LW_GOV_AGENDA_REMIND_MIN` (padrão 30) minutos virtuais antes. Ele fica no histórico da conversa (`npc_proactive_messages`, canal `gov_agenda`). Sem número dos dois lados, não vai.
- **Painel:** o `/governo` ganha a visão Agenda, só do governador, com as próximas reuniões e as últimas encerradas. É uma visão nova do registro (`setView`). Na ponte, só entra a aba conhecida `agenda` em `modules/gov/view.lua`; as seções são de texto, sem mudança na tela.
- **Proposta sem resposta:** expira (`expired`) seis horas virtuais depois do pedido, ou no horário proposto, o que vier antes.

### 2.4 O gabinete

- **Chegada:** na hora marcada, a reunião passa a `waiting`, e o NPC passa a estar no gabinete do palácio.
- **A ponte** (capacidade `gov_agenda`):
  - pergunta ao motor por `GET /v1/bridge/agenda?citizenid=` (a cada 15 s com visitante, 1 min sem ele e 5 min para quem não é o governador; 5 min para todos depois de 404 ou 401) e manda o visitante ao cliente do governador;
  - exige `lw_places_enabled 1` (o gabinete) e `setr lw_gov_agenda_enabled 1`;
  - o cliente cria o NPC no ponto `visitor` do gabinete (`modules/places/config.lua`), ao lado da mesa, só fora da vista dele, e o servidor confere o ped (dono, modelo e distância do ponto) antes de registrá-lo;
  - o ped vai para a rede, para a conversa presencial achá-lo como acha qualquer NPC materializado.
- **Comparecimento**, por qualquer um destes dois caminhos:
  - o governador chega a 3 m do NPC (`POST /v1/bridge/agenda/attend`, que o servidor confere pela posição dele);
  - o governador fala com o NPC pela conversa presencial (o gancho marca e deixa o turno seguir).
- **A reunião em si** é a conversa presencial que já existe; nada novo de IA.
- **Depois do comparecimento** (`held`), o NPC fica 30 minutos virtuais e vai embora. A ponte apaga o ped fora da vista.
- **Falta:** sem comparecimento até `LW_GOV_AGENDA_TOLERANCE_MIN` (padrão 20) minutos virtuais depois da hora, a reunião vira `missed`. Na mesma transação:
  - **relação:** uma entrada no par NPC → governador, tipo `meeting_no_show`, fonte `commitment`: confiança −8, raiva +6, afeto −2, com causa `meeting:<id>:missed`;
  - **memória:** o NPC grava "O governador marcou uma reunião comigo no palácio às 15h e não apareceu.", com a mesma causa e assunto `citizen:<governador>`;
  - **SMS:** o NPC manda "Esperei no palácio e o senhor não apareceu." (canal `gov_agenda`).
- **NPC fora de alcance** na hora (morto, preso, rebaixado): a reunião expira, sem custo.

### 2.5 Portões

- **Motor:**
  - `LW_GOV_AGENDA_ENABLED=false` por padrão, e exige `LW_GOV_ENABLED`. Sem a flag, nada disto existe: nem gancho, nem tick, nem rota, nem visão.
  - **Com a flag e sem a capacidade `gov_agenda`** em `LW_BRIDGE_CAPABILITIES`, o boot grava `gov.agenda_unsupported`. A agenda, o lembrete e o painel funcionam, mas as rotas da ponte não existem. Como o NPC não pode aparecer, a reunião sem comparecimento expira sem custo.
- **Ponte:** `setr lw_gov_agenda_enabled 1`.

### 2.6 Banco (migração 0064)

`gov_meetings`:

| Coluna | Conteúdo |
|---|---|
| `governor_citizen_id`, `npc_citizen_id` | quem pediu e com quem |
| `status` | `proposed`, `scheduled`, `waiting`, `held`, `missed`, `declined`, `cancelled` ou `expired` |
| `starts_virtual` | a hora da reunião (nula na recusa) |
| `requested_virtual` | a hora que o governador pediu, se pediu |
| `asked_virtual` | quando foi o pedido |
| `channel` | `sms` ou `presencial` |
| `source_event_id` | o evento do pedido, único (idempotência) |
| `decision` | as entradas da conta |
| `reminded_virtual`, `waiting_virtual`, `attended_virtual`, `closed_virtual` | os marcos |
| `caused_by` | a causa |

- Índice único parcial por par nos estados vivos.
- Índice `(status, starts_virtual)` para o tick.
- A tabela é mutável, só no estado. Cada passagem grava um `world_events` `gov.meeting.<estado>`.
- Não mexe em CHECK de ninguém e não insere NPC.

## 3. Consequências

- O governador passa a ter compromissos com hora e lugar, e faltar custa na relação, com causa e memória.
- O gancho antes do turno é o único caminho novo na conversa; o parser, o contexto e o compositor não mudam.
- Ficam para depois: reunião fora do palácio, NPC que pede reunião ao governador, pauta da reunião com efeito próprio e a recepcionista anunciando a chegada.

## 4. Testes (resumo)

- **Puros:** o reconhecimento do pedido e da hora, a conta da decisão (cada termo), o horário válido e o primeiro horário livre.
- **No banco:**
  - o pedido por SMS aceito, recusado e com outro horário;
  - a confirmação e a desistência da proposta;
  - pedir de novo sem duplicar;
  - o lembrete uma vez só;
  - a chegada;
  - o comparecimento pela rota e pela conversa;
  - a falta com relação, memória e SMS uma vez só;
  - sem a capacidade, a expiração sem custo;
  - a visão Agenda;
  - rota com 401, 404 e 400.
- **Ponte (busted):** a resposta do motor saneada, quando criar e apagar o visitante, e a conferência do relato do cliente (modelo, distância).
