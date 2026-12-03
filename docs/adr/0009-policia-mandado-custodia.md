# ADR 0009 — Polícia, mandado e custódia: a prisão cumprida no mundo

- Status: **proposto** (spike da Fase 5). Só o ADR; a implementação vem em PRs separados (§13).
- Data: 2026-12-03
- Emenda 1 (03/12/2026): o §7 foi decidido pelo usuário (pena curta do jogador na cela, vice assume, nunca inelegível).
- Migração da implementação: **0026** (reservada em `docs/MIGRATIONS.md`; depende de 0003, 0010, 0017, 0022 e 0023).
  - Na etapa 1 (§13), a 0026 entrou só com a base legal (ocorrências, percepções, casos, evidências, mandados, flagrantes, `justice_rules` e `places.kind`). As tabelas da operação, da captura e da custódia e os tipos de tarefa policiais vão para a migração da etapa 2 (BACKLOG).
- Contexto no plano:
  - documento §7.5 (o NPC só sabe o que plausivelmente sabe), §10.1 (Judiciário, Ministério Público, polícia e imprensa são instituições separadas), §10.3 (investigação não é automática), §10.4 (impeachment e cassação), §11 (motor de justiça: ocorrência → testemunhas → evidências → registro → investigação → acusação → defesa → decisão), §16 (10–20 NPCs físicos por região);
  - BACKLOG, "Decisões de produto registradas": um único jogador; governador eleito; ordem de prisão executada no mundo; corrupção e investigação; custódia persistente com visita (registrada neste PR);
  - revisão do #54 (pontos de contrato, teto, busca por conhecimento, captura abstrata, privacidade, ato político e governador como alvo);
  - revisão do #57 (ordem de travas, passagem entre abstrato e físico, condução do preso, presença na penitenciária, trava de rebaixamento, fluxos demográficos, telefone do preso);
  - PLAN.md §3 e §5.
- Encaixa em:
  - ADR 0002 (orquestrador físico: spawn fora da visão, escada de stuck, `left_relevance`);
  - ADR 0004 (Validator puro com `ReasonCode`, tarefas e encadeamento por resultado, materialização §7, privacidade do que o NPC sabe);
  - F3-08 / #55 (`PhysicalDensity`: teto por região, prioridade, trava sem espera, `PhysicalAmbient`);
  - ADR 0006 (população: travas de rebaixamento `demotion_locked_reason`, livro demográfico);
  - ADR 0007 / #46 (camadas A/B/C, `activity_jobs`, ticks que só enfileiram);
  - ADR 0008 (ledger: propina é transferência; marca ilícita em evento interno);
  - privacidade do painel (#38: lista de campos e revelação registrada em `admin_actions`; #40: `/metrics` só com códigos da lista fechada);
  - contrato v0.2 (`docs/CONTRACT.md`), que ganha os comandos policiais na v0.3.

## 1. Contexto

### 1.1 O que já existe

| Já existe | Onde | Uso aqui |
|---|---|---|
| Materialização por proximidade do jogador, `PhysicalState` da tarefa, um comando físico ativo por `citizen_id`, cada comando com exatamente um resultado, encadeamento por resultado | ADR 0004 §7, `TaskEngine`, contrato v0.2 | Cada policial e o alvo são cidadãos com tarefa própria. A operação coordena as tarefas no motor (§4). |
| Spawn fora da visão, escada de stuck, `left_relevance`, `dematerialize when_hidden` | ADR 0002, ponte | As viaturas usam a mesma base do Carlos (`npc.materialize`, `npc.drive_to`). |
| Teto físico por região com prioridade, adiamento `region_density_cap`, trava `pg_try_advisory_xact_lock` | F3-08 (#55), `density.ts` | A operação física pede todas as vagas de uma vez ou fica abstrata (§4.4). |
| Validator puro, `R04_NPC_UNAVAILABLE` já cita "preso" | ADR 0004 §5 | Ganha `R17_NO_LEGAL_BASIS` (código externo `no_legal_basis`), e o R04 passa a ler a custódia (§3.6). |
| Memórias com fonte e privacidade do que o NPC sabe | ADR 0004 §7.5 | A percepção de um crime vira memória com fonte. A busca e o mandado só usam o que alguém sabe (§3.2, §4.5). |
| Camadas A/B/C; ticks só enfileiram jobs; worker um job por transação | ADR 0007, `activity_jobs` | Resolução da captura abstrata, rotina do preso, soltura e fuga são jobs (§5.3, §6). |
| `demotion_locked_reason` (`slice_protagonist`, `office:<mandate_id>`) | ADR 0006, #44 | O preso ganha `custody:<custody_id>` e não é rebaixado (§6.2). |
| PRNG com carry e semente determinística | F3-03 | Sorteios de captura, fuga e reação do alvo (§5.1). |
| Lista de campos do painel, `KNOWN_DETAIL_CODES`, revelação em `admin_actions`, `/metrics` com lista fechada | #38, #40, `privacy.ts` | Mandado e custódia ficam mascarados (§8). |
| `places.kind` com CHECK fechado (a 0023 acrescenta `shelter`) | 0003, 0023 | A 0026 acrescenta `police_station` e `prison` (§10). |

### 1.2 O que falta

Não existe crime, testemunha, evidência, caso, mandado, polícia, prisão nem cárcere. O governador (o único jogador) não tem como pedir uma prisão, e nada impede que um pedido sem base vire prisão. Um NPC "preso" não tem lugar, rotina, pena nem saída.

## 2. Decisões em uma frase cada

1. **Ninguém é preso sem base legal registrada:** mandado judicial concedido e vigente, flagrante percebido dentro da janela, ou ordem de custódia em vigor (recaptura de fugitivo). Sem uma delas, o Validator recusa com `no_legal_basis`.
2. **O mandado é decidido por um juiz NPC, por regra:** a pontuação das evidências do caso, contra um limiar pela gravidade do crime. A decisão grava as entradas e a versão da regra. A IA não decide nem redige a decisão.
3. **Evidência é percepção com fonte:** alguém viu, ouviu, filmou ou foi informado, e isso chegou a uma instituição. Um crime que ninguém percebeu não gera caso.
4. **O governador não manda prender.** A ordem dele passa pelo Validator como qualquer outra. Insistir sem base vira o ato político `pressure_arrest`: fica registrado e pesa no carma, mas nunca abre operação. O escândalo só existe se alguém fica sabendo pelo caminho normal do conhecimento.
5. **A polícia age por tarefas no motor; a ponte só executa e relata.** Os comandos novos da v0.3 (buscar, abordar, perseguir, algemar, levar a pé, e do lado do alvo fugir, se render ou acompanhar) devolvem o desfecho físico. Quem decide "preso", "fugiu" ou "perdido" é o motor.
6. **Vários policiais, uma regra de sempre:** cada policial é um cidadão com o próprio comando ativo. A coordenação mora na operação (`police_operations`), nunca na ponte. O resultado de um comando só **enfileira** um job da operação, e o job trava sempre na ordem operação → tentativa → cidadãos por id → tarefas (região sem espera).
7. **Teto da região, tudo ou nada:** a operação física precisa de vaga para o alvo e pelo menos um policial de uma vez. Sem isso ela segue abstrata, e a cena nunca fica pela metade.
8. **A polícia procura pelo que sabe:** testemunhas, informantes, câmeras, endereço e trabalho conhecidos e o último avistamento. O plano de busca nunca lê a posição real do alvo. O desfecho usa a verdade do mundo, como a física usa.
9. **Captura abstrata determinística:** cada tentativa tem semente própria e um instante virtual de resolução fixado na criação. As entradas ficam congeladas, e o resultado é gravado uma vez só.
10. **Passagem para o físico sem duplicar:** o jogador entra em cena antes do instante, e a tentativa abstrata é cancelada com evento e trocada pela física. Se entrar depois, ele vê o resultado gravado. Com o alvo materializado, a abstrata não resolve: fica suspensa até ele desmaterializar. A física só vira `superseded` depois que todo comando em voo tiver o seu resultado, e cada prisão tem um único desfecho, por chave idempotente.
11. **A custódia é estado persistente do cidadão, num lugar real:** delegacia na triagem, depois a penitenciária, numa cela ou no pátio, com rotina da camada A. O preso materializa num ponto de entrada escondido antes de o jogador ver o lugar e caminha até a cela, o pátio ou a sala de visita. O jogador pode visitá-lo e conversar com ele.
12. **A captura abstrata também termina com o preso alocado fisicamente,** numa vaga de cela da penitenciária, igual à captura física. **A condução até a delegacia é abstrata no MVP:** com o jogador vendo, o policial algema e leva o preso a pé até a viatura, e os dois desmaterializam fora da visão, sem NPC como passageiro. A custódia começa na chegada abstrata, contando o tempo de viagem.
13. **Pena, soltura e fuga são regras com semente,** em tempo virtual e com `caused_by`. A fuga só é resolvida sem o jogador por perto.
14. **Governador condenado cumpre pena curta na cela (§7, Emenda 1):** alguns minutos reais com timer, o mundo no ritmo normal, o vice assume e o jogador nunca fica inelegível. O jogador continua sem ser alvo de operação policial física.
15. **Privacidade:** nome, `citizenid`, coordenadas, crime e evidência de mandados e custódias ficam mascarados no painel. Ficam fora de `/metrics` e dos logs, que só levam ids e códigos.
16. **O preso não atende o telefone:** mensagens para o número dele ficam gravadas e sem resposta durante a custódia. Depois da soltura, ele responde o que ainda fizer sentido (§6.2).
17. **Rebaixamento e migração leem a custódia ativa direto,** sem depender da trava de texto, que é só informativa (§6.2).

## 3. Fluxo legal

### 3.1 Instituições

Todas as pessoas das instituições são NPCs individualizados com ocupação (F3-02) e, quando for cargo, mandato com trava `office:` (Fase 5). O jogador é o governador e não tem papel processual.

| Instituição | Quem | Papel aqui |
|---|---|---|
| Polícia | delegado (por delegacia), policiais | recebe a notícia do crime, abre caso, pede mandado, cumpre mandado e flagrante |
| Ministério Público | promotor | também pode pedir mandado; acusa (denúncia) no processo |
| Judiciário | juiz (por comarca = município) | decide mandado, custódia provisória, sentença e soltura |
| Imprensa | jornalistas | só fica sabendo pelo caminho do conhecimento (§3.7); publica, e aí o público sabe |

As delegacias e a penitenciária são `places` (`police_station`, `prison`). As vagas da penitenciária ficam em `custody_slots` (§6.1).

### 3.2 Ocorrência, percepção e evidência

- **Ocorrência (`incidents`):** um fato que a simulação registrou, vindo de uma ação física válida relatada pela ponte (documento §11: "crimes devem ocorrer por ações físicas válidas") ou de uma regra da camada A/B. A linha guarda a verdade: quem fez, onde e quando. Ela é **privada do motor**, e nenhuma lógica policial lê a autoria dali.
- **Percepção (`perceptions`):** alguém percebeu a ocorrência. Grava o observador (NPC ou o jogador), o canal (`witnessed`, `camera`, `informant`, `told`), se identificou o autor e com que confiança (0–100), o instante e a memória com fonte criada no observador (ADR 0004).
  - O jogador também percebe: se ele presenciar e denunciar, a denúncia dele é uma percepção como a de qualquer testemunha.
  - Percepção nasce por regra, nunca por IA. Na cena física, vem de evento da ponte (testemunha com linha de visão, §4.2). Na abstrata, vem de sorteio com semente pelas testemunhas plausíveis do lugar e da hora.
- **Notícia do crime:** a percepção só vira evidência quando **chega a uma instituição**: a testemunha denuncia (regra por temperamento, medo e relação com o autor), a câmera é consultada, o informante conta. Sem isso não há caso (§10.3: investigação não é automática).
- **Evidência (`case_evidence`):** liga a percepção ao caso, com o peso calculado na entrada (canal × confiança × identificação) e a versão da regra.

### 3.3 Caso

`legal_cases` é aberto pela polícia ou pelo MP quando uma notícia do crime chega. O estado vai de `open` para `charged` (denúncia), `tried` (sentença) e `closed`, ou então `archived` por falta de prova. O caso guarda a gravidade do crime, que é um código da lista fechada (`theft`, `robbery`, `assault`, `kidnapping`, `attempted_homicide`, `homicide`, `corruption`, `abuse_of_power`, `escape`) e define o limiar do mandado e a faixa de pena.

### 3.4 Mandado judicial

1. O delegado ou o promotor pede o mandado de prisão (`warrants`, `status = 'requested'`). O pedido é uma regra da camada A da instituição: com evidência acima do limiar mínimo, ele pede. A camada B do delegado pode propor o pedido mais cedo, e o pedido proposto passa pelo Validator.
2. O juiz da comarca decide por regra, num job (§5.3):
   - pontuação = Σ peso das evidências do caso (só as que identificam o alvo), mais antecedentes registrados;
   - concede se a pontuação ≥ limiar(gravidade); nega caso contrário;
   - a decisão grava `decision_inputs` (ids e pesos das evidências, limiar, versão da regra) e `rules_version`. O replay refaz a mesma decisão.
3. Concedido, o mandado vale até `expires_at_virtual` (padrão 30 dias virtuais) ou até ser cumprido ou revogado.
4. Corrupção: propina a juiz ou delegado é uma transferência no ledger (ADR 0008) com a marca ilícita num evento interno. A regra do juiz pode ter um termo de corruptibilidade, mas ele entra nas entradas gravadas da decisão, e a propina deixa rastro que pode ser descoberto (documento §10).

### 3.5 Flagrante

- O flagrante (`flagrante_records`) nasce de uma percepção que **identificou o autor** durante a ocorrência ou logo depois, com observador vivo.
  - Se o observador for policial, a base vale direto.
  - Se for outra testemunha (inclusive o jogador), vale quando ela aciona a polícia dentro da janela.
- A janela é `LW_JUSTICE_FLAGRANTE_WINDOW_MIN` minutos virtuais (padrão 60) a partir da percepção. A operação precisa ser **aberta** dentro dela. A perseguição que já começou continua depois que a janela fecha.
- Sem percepção não há flagrante. "O governador viu" só vale se o jogador realmente estava lá, conferido pela posição dele e pela ocorrência.

### 3.6 Validator: `no_legal_basis`

- Intenção nova `ARREST_ORDER {target_citizen_id, basis_ref?}`. Ela chega pelo app de governo, pelo telefone com o delegado (o parser classifica) ou por regra interna da polícia.
- `ReasonCode` novo `R17_NO_LEGAL_BASIS` (o R16 já é `R16_NO_REQUESTER`, da camada B), com o código externo `no_legal_basis` (entra em `KNOWN_DETAIL_CODES`).
- Regra (função pura sobre um snapshot): aceita se existir **uma** das bases para o alvo:
  - mandado `granted`, não vencido, com `target_citizen_id` igual;
  - flagrante `open` dentro da janela;
  - custódia ativa com `status = 'escaped'` (ordem de recaptura, base `custody_order`).
- Sem base: `decline/R17_NO_LEGAL_BASIS`. Nenhuma tarefa ou operação é criada, e o pedido fica no `agent_decisions` como qualquer recusa.
- Com base: abre `police_operations` (§4.1) na mesma transação do commit. Como no ADR 0004, nenhum comando físico sai no commit.
- O R04 passa a considerar a custódia ativa (`booking`, `remand`, `serving`): o NPC preso recusa deslocamentos. Isso já estava previsto no texto do R04.

### 3.7 `pressure_arrest` e escândalo

- `pressure_arrest` é um ato político tipado da mesma taxonomia da Fase 5 (`ask_support`, `offer_appointment`, `threat`...). A IA só classifica a fala; as regras avaliam.
  - Teto por ator e por dia (`LW_PRESSURE_ARREST_MAX_PER_DAY`, padrão 3) e chave idempotente pela mensagem de origem.
  - Onde fica gravado é a tabela de atos políticos da Fase 5. A 0026 não cria essa tabela. Se este ADR for implementado antes, o ato vai para os eventos internos com o mesmo formato e migra depois.
- **Quando vira ato:** o governador pede a prisão sem base e insiste depois da recusa, ou pede direto "prende sem mandado mesmo".
- **O que ele causa:**
  - **Nunca abre operação.** O Validator continua recusando sem base.
  - **Carma imediato** do governador. O carma é o registro moral e não depende de alguém saber.
  - **Memória com fonte** em quem recebeu a pressão (o delegado) e em quem estava presente ou ouviu a ligação.
  - **Reação do delegado por regra** (temperamento, relação com o governador, integridade): recusa e guarda para si; recusa e conta para alguém (o promotor, um jornalista, um colega), com sorteio com semente; ou "procura base", ou seja, prioriza a investigação do alvo. Procurar base só produz mandado se as evidências existirem (§3.4).
- **Escândalo:** só existe quando a informação chega à imprensa ou ao MP por esse caminho. Daí vêm o custo de aprovação e, se o MP abrir caso de `abuse_of_power`, o processo político (§7). Ninguém sabe, nada acontece além do carma.

### 3.8 Depois da prisão

Preso → **triagem** na delegacia (`booking`, até `LW_CUSTODY_BOOKING_HOURS` horas virtuais, padrão 24). O juiz decide por regra a custódia provisória:

- `remand`: vai para a penitenciária aguardando o julgamento;
- soltura com condições: fica livre e o caso segue.

O julgamento é um job com prazo virtual depois da denúncia. A sentença sai por regra (gravidade, pontuação das evidências, antecedentes, carma do réu), dentro da faixa da gravidade. Na condenação, a custódia passa para `serving` e ganha `sentence_end_virtual`, descontado o tempo já preso. Na absolvição, há soltura (§6.5).

## 4. Operação policial física

### 4.1 Operação e tarefas

- `police_operations`: uma por base legal em cumprimento. Guarda o alvo, a base (`warrant`, `flagrante`, `custody_order`), o delegado responsável, o estado (`planning`, `searching`, `engaging`, `transporting`, `paused`, `closed`), o modo atual (`abstract` ou `physical`), a região e o desfecho (`arrested`, `escaped`, `target_dead`, `aborted`).
- `police_operation_members`: os policiais designados, com papel (`lead`, `unit`) e a tarefa atual de cada um.
- Cada policial tem **a própria tarefa** no `TaskEngine`. Os tipos novos encadeiam por resultado, como PICKUP → DRIVE_TO:
  - `POLICE_SEARCH`: patrulhar uma área conhecida;
  - `POLICE_APPROACH`: chegar ao alvo avistado e dar voz de prisão;
  - `POLICE_PURSUE`: perseguir de carro ou a pé;
  - `POLICE_RESTRAIN`: algemar;
  - `POLICE_ESCORT`: levar o preso a pé até a viatura e sair (a condução em si é abstrata, §6.3).
- O alvo também ganha tarefa quando materializado:
  - `TARGET_EVADE`: o motor decidiu que ele foge;
  - `TARGET_SUBMIT`: o motor decidiu que ele se rende;
  - `PRISONER_ESCORTED`: algemado, acompanha o policial a pé até a viatura (comando próprio do preso, `npc.follow`).
  - A decisão de fugir ou se render é por regra com semente: gravidade, temperamento (explosivo foge mais), arma, rota de fuga e se está sozinho.
- **Quando o alvo é algemado, o motor encerra o comando dele:** a decisão `arrested` manda ao alvo um `npc.follow` (que encerra o `npc.flee` ou o `npc.surrender` em curso com `superseded`). A ponte nunca para o `npc.flee` sozinha.
- A operação muda de estado pelos resultados das tarefas, num job da operação (§4.3). A ponte não sabe que existe operação; ela vê comandos soltos por cidadão.

### 4.2 Contrato v0.3 (proposta; entra em `docs/CONTRACT.md` no PR da ponte)

Os comandos são de longa duração e seguem todas as regras da v0.2: um ativo por `citizen_id` (o novo encerra o anterior com `superseded`), exatamente um resultado, `deadline` para começar, `timeout_s` como teto de execução, `detail` como código estável e dedupe em KVP.

O alvo aparece no payload só por `target_citizen_id`. A ponte só o encontra se ele estiver materializado; sem a entidade, a recusa é `target_not_materialized`.

| type | payload | `data` no resultado `ok` | falhas (`failed`) / recusas (`rejected`) |
|---|---|---|---|
| `npc.search_area` | `{ citizen_id, task_id, area:{center:{x,y,z}, radius_m}, waypoints?:[{x,y,z}], look_for_citizen_id?, timeout_s }` | `{ sighted: bool, sighted_at?:{x,y,z} }` (`sighted:false` no fim do tempo é `ok`) | `stuck`, `route_blocked`, `ped_dead`, `vehicle_destroyed`, `deadline`, `superseded` / `not_materialized`, `invalid_state`, `no_vehicle` |
| `npc.approach` | `{ citizen_id, task_id, target_citizen_id, stop_distance_m, on_foot: bool, timeout_s }` | `{ reached: true, distance_m }` | `target_fled`, `target_lost`, `ped_dead`, `deadline`, `superseded` / `target_not_materialized`, `not_materialized` |
| `npc.pursue` | `{ citizen_id, task_id, target_citizen_id, mode:"vehicle"\|"foot", lose_after_s, max_distance_m, timeout_s }` | `{ caught: true, coords }` | `target_lost` (sem linha de visão por `lose_after_s` ou além de `max_distance_m`), `stuck`, `vehicle_destroyed`, `ped_dead`, `deadline`, `superseded` / `target_not_materialized` |
| `npc.restrain` | `{ citizen_id, task_id, target_citizen_id, timeout_s }` | `{ restrained: true }` | `target_resisted`, `target_fled`, `ped_dead`, `superseded` / `target_not_materialized`, `too_far` |
| `npc.walk_to` (policial levando o preso) | `{ citizen_id, task_id, coords, heading?, timeout_s }` | `{ coords }` | `stuck`, `ped_dead`, `deadline`, `superseded` / `not_materialized` |
| `npc.follow` (preso algemado) | `{ citizen_id, task_id, leader_citizen_id, distance_m, restrained: bool, timeout_s }` | `{ coords }` (líder parou ou fim do tempo) | `leader_lost`, `ped_dead`, `superseded` / `not_materialized`, `target_not_materialized` |
| `npc.flee` (alvo) | `{ citizen_id, task_id, away_from:{x,y,z}, mode:"vehicle"\|"foot", timeout_s }` | `{ coords, out_of_sight: bool }` | `caught`, `ped_dead`, `stuck`, `superseded` |
| `npc.surrender` (alvo) | `{ citizen_id, task_id, toward_citizen_id }` | `{ surrendered: true }` | `ped_dead`, `superseded` |
| `npc.idle_at` (preso, visita) | `{ citizen_id, task_id, coords, heading, walk: bool, scenario?: código da lista fechada, timeout_s? }` | `{ coords }` (chegou e ficou até o fim do `timeout_s`) | `stuck`, `ped_dead`, `superseded` / `not_materialized` |
| `player.jail` (jogador condenado, §7 Emenda 1) | `{ citizenid, custody_id, cell:{x,y,z,heading}, remaining_s }` | `{ jailed: true, moved: bool }` (`moved:false` quando ele já estava na cela: sem novo teleporte, só atualiza o timer) | `player_dropped`, `deadline`, `superseded` / `player_offline`, `invalid_state` |
| `player.release` (§7 Emenda 1) | `{ citizenid, custody_id, coords:{x,y,z}, heading }` | `{ released: true, moved: bool }` (`moved:false` quando ele não estava confinado, por exemplo depois de um reinício da ponte; o timer some da tela do mesmo jeito) | `player_dropped`, `deadline`, `superseded` / `player_offline` |

`player.jail` e `player.release` são comandos **curtos**, não de longa duração: não têm `timeout_s`, e o `deadline` é de 30 s para executar. Valem exatamente um resultado, `detail` estável e dedupe em KVP por id. "Um ativo por cidadão" vale por `citizenid`: um comando `player.*` novo encerra o anterior com `superseded`. O confinamento na cela (devolver o jogador se ele sair da área) dura do `player.jail ok` até o `player.release` e não sobrevive a um reinício da ponte. Quem o restaura é o motor, com um `player.jail` novo no `player.loaded` reemitido.

`npc.idle_at` com `walk: true` **anda** até o ponto (navegação a pé do jogo) e só então começa o cenário. Com `walk: false`, ele só vale quando o ped já está a menos de 2 m do ponto, senão `failed stuck`: a ponte nunca teleporta à vista.

**Condução do preso: abstrata no MVP.** Não existe `npc.transport_prisoner` na v0.3, e nenhum NPC entra como passageiro de outro NPC. Isso evita o handler do state bag `initVehicle` do `qbx_core`, que apaga peds não jogadores nos bancos do veículo (ADR 0002), e evita um ped movido pelo comando de outro cidadão. O comando de condução física fica para a v0.4, junto com o `npc.dismount` (§12).

**Materialização a pé num ponto exato.** O `npc.materialize` ganha, na v0.3, `placement: "road_hidden" | "exact_hidden"` (padrão `road_hidden`, o comportamento da v0.2) e `vehicle` passa a ser opcional de fato. `exact_hidden` cria o ped no ponto pedido **só se** nenhum jogador do bucket o vê. Se alguém vê, espera até `max_wait_s` e depois falha com `no_hidden_spawn`. A regra de invisibilidade nunca é relaxada. Por isso, na penitenciária, o ponto pedido é sempre um **ponto de entrada escondido** (`custody_slots.kind = 'staging'`), nunca a cela, o pátio ou a sala onde o jogador pode estar (§6.4).

**Eventos novos (ponte → motor):**

- `npc.perceived {observer_citizen_id, subject_citizen_id, kind:"target_sighted"|"witnessed_act", coords, at}`: a ponte relata uma linha de visão real entre duas entidades materializadas. Só vale entre entidades que ela mesma criou ou o jogador. O motor transforma o evento em percepção (§3.2) ou em avistamento da operação (§4.5).
- `npc.entity.state` ganha os estados `pursuing`, `fleeing`, `restrained` e `surrendered`, só para progresso. A decisão continua vindo dos resultados.

**Quem decide o quê:**

- A ponte relata o fato físico: alcançou, perdeu de vista, algemou, o alvo resistiu, morreu.
- O motor decide o desfecho da operação, por exemplo:
  - `restrain ok` → `arrested` (desfecho único, §5.4), `npc.follow` para o preso e `POLICE_ESCORT` para o policial (§6.3);
  - `pursue target_lost` → a operação volta a `searching` com o último avistamento;
  - esgotado o orçamento de busca da tentativa → `escaped` da tentativa.
- `npc.flee` e `npc.surrender` saem do motor. A ponte nunca escolhe se o alvo foge.
- Animações (mãos para o alto, algemas) usam nativos e `ox_lib` no recurso da ponte. Nenhum recurso de terceiros é editado (`qbx_police` fica como está).

### 4.3 Vários policiais e um comando por cidadão

- A regra "um comando físico ativo por `citizen_id`" continua valendo como está. Cada policial é um `citizen_id` diferente, então cada um tem o seu comando. O alvo tem o dele.
- Nenhum comando tem dois atores. Os outros cidadãos aparecem só como referência (`target_citizen_id`, `leader_citizen_id`).
- A coordenação é do motor, num **job da operação**, e nunca dentro da transação do resultado:
  - o resultado de um comando `npc.*` chega pelo `TaskEngine.onCommandResult`, que trava cidadão → tarefa como hoje (#37). Para tarefas policiais, ele só grava o sinal na tarefa (situação física, `task_signals`) e **enfileira** `activity_jobs` com `dedupe_key = 'police_op:<operation_id>:<command_id>'`. Ele não toca na operação, na tentativa nem em outro cidadão;
  - o job da operação lê os sinais novos e decide: ao ver `ok {sighted:true}` de um policial, gera `POLICE_APPROACH` para ele e `POLICE_SEARCH` focado (área menor no avistamento) para os outros.
- **Ordem global de travas (única):** operação → tentativa → cidadãos (por id) → tarefas → região (`pg_try_advisory_xact_lock`, sem espera, F3-08).
  - O job da operação, a resolução da tentativa (§5.3), a passagem para o físico e a volta para o abstrato (§5.4) usam todos essa ordem.
  - **Nenhum caminho trava a operação ou a tentativa segurando um cidadão.** O tick rápido do `TaskEngine` (que trava cidadãos) e os resultados da ponte só enfileiram jobs.
  - Isso fica coerente com o resto do motor: cidadão → tarefa (#37), cidadão → domicílio → contas (ADR 0008) e região sem espera (F3-08). Operação e tentativa são travadas antes de qualquer cidadão.
  - Dois policiais que relatam ao mesmo tempo geram dois jobs da mesma operação. Os jobs da operação levam o `citizen_id` do alvo, e o claim do worker já não roda dois jobs do mesmo tipo do mesmo cidadão ao mesmo tempo (ADR 0007). Mesmo que rodassem, os dois esperariam na trava da operação, a primeira da ordem, sem ciclo. O segundo vê os sinais dos dois.
- **MVP: um policial por viatura** (`LW_POLICE_OFFICERS_PER_CAR = 1`). Dupla na mesma viatura exige passageiro NPC com comandos próprios (`npc.dismount`), o que fica para a v0.4 (§12).
- **Máximo físico por operação:** `LW_POLICE_MAX_PHYSICAL_OFFICERS` (padrão 3, aceita 1–6). Reforço acima disso segue abstrato, com ETA, e entra se uma vaga abrir.

### 4.4 Teto por região (F3-08)

- Policiais, alvo e preso sendo levado à viatura ocupam vaga como qualquer NPC físico, contados pela situação física da tarefa (`OCCUPYING_PHYSICAL`).
- **Classe de prioridade:** a operação só fica física porque o jogador está perto ou acompanha, então as tarefas dela entram como "tarefa com jogador", a classe mais alta do `comparePriority`. Elas nunca saem pelo teto, como as outras tarefas.
- **Tudo ou nada na entrada:**
  - a operação passa de abstrata para física só se a região tem vaga livre para **o alvo e pelo menos `LW_POLICE_MIN_PHYSICAL_OFFICERS` policiais (padrão 1)**;
  - a admissão reserva todas as vagas de uma vez, na mesma transação, com a mesma trava sem espera da região;
  - faltando vaga, nada materializa: a tentativa continua abstrata, a operação grava o marcador `materialize_deferred` com `region_density_cap` uma vez, e o tick `tasks:density_retry` reavalia.
  - Assim nunca existe alvo físico sem polícia, nem polícia física sem alvo.
- **Extensão de ambientação:** para abrir vaga, a operação pode pedir a saída de NPCs da `PhysicalAmbient` (pedestres de ambientação), sempre fora da visão, como no F3-08.
- **Teto da ponte:** o `lw_npc_max_physical` global é só rede de segurança (≥ teto por região × regiões com jogador, #55). Se a ponte ainda assim recusar com `capacity`, a operação volta para abstrata com o mesmo marcador (`reason: 'bridge_capacity'`), sem gastar tentativa.
- **Alvo já materializado** (o jogador está com ele): o alvo já ocupa vaga, e a admissão pede só as dos policiais. Sem vaga para eles, a tentativa abstrata **fica suspensa** enquanto o alvo estiver materializado (§5.4).

### 4.5 Busca pelo que a polícia sabe

- `target_sightings` é o conhecimento da operação. Cada linha tem fonte (percepção de testemunha, informante, câmera, endereço ou trabalho conhecido no cadastro, avistamento da ponte), ponto conhecido, instante e confiança.
- **Plano de busca** (`PoliceKnowledge.plan`, função pura): áreas candidatas a partir dos avistamentos, com peso que decai com o tempo virtual desde o avistamento e cresce com a confiança. A área tem raio maior quando a informação é velha. A casa e o trabalho entram com peso baixo.
- **O plano nunca lê a posição real do alvo.** O módulo recebe só `target_sightings`, `perceptions` e o cadastro público. Não recebe `citizen_positions`, `citizen_position_log` nem tarefas do alvo. Um teste confere que mover o alvo sem nenhuma percepção não muda o plano (§11).
- **Desfecho usa a verdade do mundo:**
  - na física, a ponte só avista o alvo se ele estiver mesmo ali (linha de visão real);
  - na abstrata, a chance de achar depende de a área do plano cobrir onde o alvo está de fato.
  - Isso é a simulação fazendo o papel da física, não a polícia "sabendo". A posição real entra só no cálculo do desfecho e fica gravada no resultado da tentativa, para o replay.
- **O que vai para a ponte:** só a área de busca e os waypoints, que são o ponto conhecido. A posição real do alvo nunca é enviada; a ponte vê a entidade dele só quando ela existe no mundo.
- **Conhecimento novo durante a operação:**
  - testemunhas do bairro avisam por regra (memória da testemunha → percepção `told`);
  - a ponte relata `target_sighted`;
  - informantes, via relação com o policial (F4-05).
- **Orçamento de busca:** cada tentativa tem um prazo virtual. Esgotado sem avistamento, o desfecho dela é `target_lost`. A operação abre a próxima tentativa com o conhecimento atualizado, até `LW_CAPTURE_MAX_ATTEMPTS` (padrão 5). Depois disso a operação fica `paused`, o mandado segue vigente e o alvo vira foragido até surgir conhecimento novo.

## 5. Captura abstrata

### 5.1 Tentativa (`capture_attempts`)

| Coluna | O que é |
|---|---|
| `operation_id`, `attempt_no` | única por operação e número |
| `mode` | `abstract` ou `physical` |
| `seed` | `hash(world_seed, operation_id, attempt_no)`, fixada na criação |
| `created_at_virtual` | instante de criação |
| `resolve_at_virtual` | **fixado na criação**: criação + duração por regra (distância da delegacia à área do plano, número de policiais, qualidade do conhecimento) |
| `inputs` | entradas congeladas: ids dos avistamentos usados, áreas do plano, policiais, fatores do alvo (esconderijo, ajuda de terceiros, temperamento), versão da regra |
| `status` | `pending`, `suspended` (alvo materializado sem polícia física, §5.4), `resolved`, `superseded` (trocada pela física ou, a física, pela abstrata), `cancelled` (base caiu: mandado revogado, alvo morto por outra causa) |
| `effective_resolve_at_virtual` | instante em que de fato resolveu: `resolve_at_virtual`, ou o instante em que o alvo desmaterializou se a tentativa estava suspensa |
| `outcome` | só com `resolved`: `arrested`, `escaped`, `target_lost`, `target_dead` |
| `truth` | o que o mundo devolveu no instante de resolução (posição lógica e estado do alvo), gravado para o replay |
| `caused_by`, `resolved_by` | evento de origem; evento de resolução ou de troca |

### 5.2 Resolução

- O sorteio usa o PRNG com carry do F3-03, iniciado pela `seed`, sempre na mesma ordem: achou? → reagiu (rende ou foge)? → fuga deu certo? As chances vêm das `inputs` congeladas, mais a verdade do mundo **no instante `resolve_at_virtual`**: a área cobre a posição lógica do alvo nesse instante? Ele está vivo e livre?
- A mesma tentativa resolvida duas vezes, ou num replay, dá o mesmo resultado, porque a semente, as entradas e o instante são os mesmos. A verdade lida fica em `truth`.
- O resultado é gravado uma vez: `UPDATE ... SET status = 'resolved' WHERE id = $1 AND status = 'pending'`. Zero linhas significa que alguém já resolveu ou trocou a tentativa, e o job termina sem efeito.
- **Desfecho único por prisão:** um `arrested`, físico ou abstrato, grava uma linha em `custody_arrests` com chave `arrest:<operation_id>` (PK). A mesma prisão relatada duas vezes (job reentregue, resultado físico e resolução abstrata) dá zero linhas na segunda, e nada mais acontece. A operação também grava o desfecho uma vez só (`UPDATE ... SET outcome = $2 WHERE id = $1 AND outcome IS NULL`).

### 5.3 Onde roda

- O tick médio enfileira `activity_jobs` com `dedupe_key = 'capture_resolve:<attempt_id>'` para tentativas `pending` com `resolve_at_virtual ≤ agora`. Como no ADR 0007, o tick só enfileira.
- **Nota de implementação (etapa 2, migração 0034):** os jobs da justiça (`capture_resolve`, `custody_arrive`, `custody_settle`, `custody_review`, `custody_release`, `custody_escape`, `warrant_expire`) usam uma fila própria, `justice_jobs`, com as mesmas regras (tick só enfileira, `dedupe_key`, um job por transação, `FOR UPDATE SKIP LOCKED`, `dead` depois de 5 tentativas). A `activity_jobs` é por NPC individual e o worker dela trava `citizen_activity` antes de rodar o job, o que inverteria a ordem global operação → tentativa → prisão → custódia → base legal → cidadão → tarefa.
- O worker resolve numa transação, na ordem global (§4.3): trava a operação, depois a tentativa, depois o alvo. Se `arrested`, grava o desfecho único e começa a condução abstrata (§6.3) na mesma transação.
- A decisão de mandado, a custódia provisória, a sentença, a soltura e a fuga seguem o mesmo molde, cada uma com `dedupe_key` própria (`warrant_decide:<id>`, `custody_review:<id>`, `custody_release:<id>`, `custody_escape:<custody_id>:<dia>`).

### 5.4 Passagem para o físico (handoff)

O gatilho é o jogador entrar no raio de relevância do alvo ou da área da operação, ou pedir para acompanhar a operação (app de governo). O tick rápido que percebe isso **só enfileira** o job da operação (`police_op:<operation_id>:handoff:<tick>`). O job trava na ordem global (operação → tentativa → cidadãos) e compara o tempo virtual atual com `resolve_at_virtual`:

1. **Antes do instante** (`agora < resolve_at_virtual`): a tentativa abstrata passa para `superseded`, sem desfecho, e grava o evento `police.capture_attempt_superseded` (`caused_by` = o job). Na mesma transação nasce a tentativa `attempt_no + 1` com `mode = 'physical'`, e a admissão física roda (§4.4). Se não houver vaga, a física não nasce: a abstrata segue `pending`, sem troca, e a passagem é tentada de novo no próximo tick.
2. **No instante ou depois** (`agora ≥ resolve_at_virtual`): a abstrata é resolvida **primeiro**, com o instante dela, mesmo que o job de resolução ainda não tenha rodado. O jogador encontra o mundo como o resultado gravou:
   - `arrested`: o alvo já está em condução abstrata, na delegacia ou na cela;
   - `escaped` ou `target_lost`: o alvo está onde a fuga o deixou, e a próxima tentativa já pode começar física.
3. **Corrida entre o job de resolução e a passagem:** os dois travam a mesma operação primeiro. A regra de quem vence é o instante, não a ordem de chegada. Antes do instante, a passagem vence, e o job de resolução encontra `superseded` e sai. No instante ou depois, a resolução vence. Um só resultado por tentativa.
4. **Alvo materializado sem polícia física:** o jogador está com o alvo (ele já existe no mundo) e não há vaga para os policiais. A abstrata **não resolve** enquanto o alvo estiver materializado. O job de resolução a passa para `suspended`, com o evento `police.capture_attempt_suspended` uma vez. Uma prisão abstrata levaria a posição lógica para a delegacia com a entidade na frente do jogador. Quando chega `npc.entity.state dematerialized` do alvo, o job da operação resolve a tentativa no instante da desmaterialização (`effective_resolve_at_virtual`, se ele já tiver passado de `resolve_at_virtual`), ou a devolve a `pending` se ainda não chegou a hora. Se uma vaga abrir antes disso, vale o item 1: a suspensa é trocada pela física. A presença física manda, como na fuga da penitenciária (§6.6).
5. **Volta da física para a abstrata:** o jogador sai do escopo com a física em curso.
   - O job da operação primeiro manda os comandos de saída (`npc.dematerialize when_hidden`) e marca a física como `leaving`. Ela **ainda não** vira `superseded`.
   - A física só passa para `superseded` depois que **todo comando físico em voo da operação** tiver o seu resultado único (ok, failed, `superseded` ou reconciliação; contrato v0.2). O job confere `bridge_commands` pendentes dos policiais e do alvo e, se houver, sai e espera o próximo resultado, que o enfileira de novo.
   - Se algum desses resultados for um desfecho (`restrain ok`, `ped_dead`), ele **vale**: a prisão (ou a morte) é gravada com o desfecho único, e nenhuma abstrata nasce.
   - Sem desfecho nos resultados, a física vira `superseded` e nasce uma abstrata com `resolve_at_virtual` = agora + o orçamento restante. As entradas incluem o último avistamento físico.
   - Um resultado que chega depois da tentativa física fechada não é descartado em silêncio: se for desfecho, o job aplica a mesma regra (a chave `arrest:<operation_id>` impede duas prisões), e a abstrata que já existir é `cancelled`.

## 6. Custódia persistente

### 6.1 Lugares e vagas

- `places` ganha `police_station` e `prison`. O seed cria as delegacias por município e a penitenciária do mapa, com coordenadas configuráveis.
- `custody_slots`: os pontos dentro do lugar, com `kind` (`cell`, `yard`, `canteen`, `workshop`, `visit_room`, `booking_desk`, `staging`), coordenadas, direção, capacidade e `label` curto.
  - A cela é vaga fixa do preso: um `cell_slot_id` por custódia, com capacidade de 1 a 2.
  - Pátio, refeitório, oficina e sala de visita são pontos de atividade compartilhados.
  - `staging` é um **ponto de entrada escondido**: um corredor interno, uma porta de serviço ou o fim de um bloco de celas, fora da linha de visão de qualquer lugar aonde o jogador pode ir. Cada ponto de atividade aponta para o `staging` de onde se chega a ele andando (`staging_slot_id`). O seed confere que todo ponto de atividade tem um.

### 6.2 O estado `custody`

| Coluna | O que é |
|---|---|
| `citizen_id`, `legal_case_id`, `basis_kind`/`basis_id` | quem, por qual caso e por qual base |
| `status` | `booking` (delegacia), `remand` (provisória, na penitenciária), `serving` (cumprindo pena), `released`, `escaped`, `died` |
| `facility_place_id`, `cell_slot_id` | onde está; a cela é única entre as custódias ativas (índice parcial) |
| `since_virtual`, `sentence_days`, `sentence_end_virtual` | tempo e pena |
| `decision_inputs`, `rules_version` | entradas da custódia provisória e da sentença |
| `released_at_virtual`, `release_reason` | `sentence_served`, `acquitted`, `released_pending_trial`, `recaptured` (fecha a fuga) |
| `caused_by` | evento de origem |

- **Uma custódia ativa por cidadão:** índice único parcial em `citizen_id` onde `status IN ('booking','remand','serving','escaped')`. O status `escaped` conta como ativo, porque a custódia continua devida.
- **O status contado do cidadão não muda:** `citizens.status` continua `alive`. A região de residência também não muda, só a posição lógica. Por isso não há evento demográfico, e a regra 7 da `MIGRATIONS.md` não se aplica.
- **Rebaixamento lê a custódia ativa:** o preso nunca volta para a coorte. A seleção de candidatos ao rebaixamento (F3-02) e o rebaixamento em si excluem quem tem custódia ativa, lendo `custody` direto (`NOT EXISTS` com o mesmo predicado do índice único parcial), e conferem de novo sob a trava do cidadão. A trava `demotion_locked_reason = 'custody:<custody_id>'` continua sendo gravada, mas só como informação para o painel: ela não é a garantia. A garantia vem da custódia, que tem um só dono, e não de um texto que outra trava (`office:`, `slice_protagonist`) pode ocupar antes. Na soltura, `custody:` sai se ainda estiver lá.
- **Migração e emigração excluem o preso:** `migrateIndividuals` (F3-04) e a emigração do agregado não escolhem quem tem custódia ativa, nem um domicílio em que ele seja o único adulto livre. A exclusão está na consulta de candidatos e é conferida de novo sob a trava do cidadão, como no rebaixamento. Sem isso, a migração mudaria a região de residência de alguém que está na cela.
- **Telefone:** mensagens para o número do preso ficam sem resposta enquanto a custódia estiver ativa. O `InboundRouter` do turno (ADR 0004 §4, hoje no `TurnWorker` do #51) grava a mensagem (o preso a recebe e ela vira memória, com fonte) e encerra o turno com o motivo `recipient_in_custody`, sem chamar a IA. Depois da soltura, o preso lê o que ficou pendente e responde **se ainda fizer sentido**: o job da soltura agenda uma revisão das conversas com mensagem não respondida durante a custódia; a decisão de responder é a do turno normal (camada C), com o tempo passado no contexto. Uma mensagem velha sobre um assunto que já passou fica sem resposta. O preso também não envia (`phone.send_message` com remetente em custódia é recusado pela regra do motor, antes da ponte).
- **Emprego:** a ausência conta como falta pelas regras do C5. O efeito no contrato (suspensão ou demissão) fica para o ADR do F4 que tratar de vínculo. Este ADR só registra a ausência.

### 6.3 Toda captura termina numa vaga

A captura física e a abstrata terminam do mesmo jeito: `arrested` grava o desfecho único (§5.2) e começa a **condução abstrata** até a delegacia da comarca. A custódia `booking`, com um ponto `booking_desk`, começa na **chegada abstrata**.

- **Condução no MVP é sempre abstrata.** Nenhum NPC viaja como passageiro de outro (§4.2). O tempo de viagem conta: `arrival_at_virtual` = instante da prisão + a duração da viagem da posição da prisão até a delegacia, pela mesma regra de deslocamento abstrato da camada A (distância e modo carro). Durante a condução, a posição lógica do preso e do policial é a da viatura em trânsito (interpolada, como qualquer deslocamento da camada A), e o estado da operação é `transporting`.
- **Com o jogador olhando (física):**
  1. o policial (`POLICE_ESCORT`) anda a pé até a viatura com `npc.walk_to`, e o preso algemado vai atrás com `npc.follow restrained:true` (`PRISONER_ESCORTED`);
  2. ao chegar, o preso recebe `npc.dematerialize when_hidden` com `away_hint` = a porta da viatura. A ponte só o remove quando nenhum jogador o vê; o policial espera parado ao lado da viatura (`npc.idle_at walk:false`) até chegar o resultado do preso;
  3. com o preso fora, o policial entra na própria viatura e sai com `npc.dematerialize when_hidden`, `away_hint` = a direção da delegacia. Ele some longe, fora da visão, como o DRIVE_TO da v0.2;
  4. a condução abstrata começa no instante da prisão (não no fim da cena): a cena a pé só consome parte do tempo de viagem.
  - Se o jogador segue a viatura até a delegacia, a chegada é abstrata como as outras; na delegacia, o preso materializa pelo `staging` da triagem (§6.4). O jogador nunca vê o preso no banco da viatura, porque ele nunca está lá.
  - Falhas da cena: `follow leader_lost` ou `walk_to stuck` encerram a cena com os dois saindo `when_hidden` onde estão; a prisão já está gravada e a condução abstrata segue igual.
- **Sem o jogador (abstrata):** a posição lógica segue o trânsito até a delegacia e, na chegada, vai para o ponto de triagem.
- **Desfecho na chegada:** o job `custody_arrive:<arrest_key>` (enfileirado pelo tick médio quando `arrival_at_virtual ≤ agora`) abre a custódia `booking`, com `since_virtual = arrival_at_virtual`. A chave do desfecho único (`arrest:<operation_id>`) garante uma custódia por prisão, mesmo com o job reentregue.

A decisão de custódia provisória (`custody_review`) leva o preso para `remand` e aloca uma **cela livre** da penitenciária: a de menor `label` entre as livres, determinística. A posição lógica passa a ser a do ponto da atividade corrente da rotina. Sem cela livre, ele fica em `booking` e o sistema grava o alerta `custody.no_cell_available` (código da lista fechada).

### 6.4 Rotina do preso e materialização

- **Rotina na camada A (ADR 0007):** um modelo fixo de rotina prisional substitui a agenda normal enquanto a custódia estiver ativa (`citizen_activity.source = 'custody'`). Os blocos são cela (noite), refeitório, pátio, oficina, cela. A posição lógica é a do ponto do bloco corrente, gravada em `citizen_position_log` como qualquer rotina. Camada B e C funcionam normalmente: o preso pensa, lembra e conversa com quem ele vê.
- **Presença física:** a penitenciária e as delegacias são zonas de relevância. Quando o jogador entra no **raio de gatilho** do lugar, o motor cria a tarefa `CUSTODY_PRESENCE` para os presos cujo ponto está perto do jogador:
  - `npc.materialize` com `placement:"exact_hidden"` e sem veículo, **no `staging` do ponto da atividade**, nunca no ponto em si;
  - depois `npc.idle_at walk:true`: o preso **anda** do `staging` até a cela, o pátio, o refeitório ou a sala de visita e só lá começa o cenário;
  - na troca de bloco, `npc.idle_at walk:true` no ponto novo (ou ele volta andando ao `staging`, dematerializa `when_hidden` e materializa no `staging` do outro ponto, se o caminho não for andável);
  - quando o jogador sai do raio, `npc.dematerialize when_hidden`.
- **Raio de gatilho antes da linha de visão:** o raio de gatilho do lugar (`LW_CUSTODY_TRIGGER_RADIUS_M`, padrão 250 m) é maior que a maior distância de onde o jogador vê um ponto de atividade (o muro e o portão limitam a visão: o seed grava `max_sight_m` por lugar, e o teste confere `raio ≥ max_sight_m + a distância andada do `staging` até o ponto`). Também fica dentro do alcance de rede do OneSync (cerca de 424 m), para que a ponte veja as entidades. Assim o preso já está no ponto quando o jogador chega à distância em que veria o ponto.
- **Jogador já dentro** (entrou rápido, ou o motor reiniciou com ele lá): o preso materializa no `staging` (que nunca está à vista) e anda até o ponto. O jogador o vê chegando de uma porta, como um preso que vinha de outro bloco. A ponte nunca o cria no ponto à vista.
- **Teto por região:** os presos contam na região do lugar. A prioridade é a do F3-08 (distância ao jogador), e o preso com visita marcada vai na frente. O excedente fica abstrato. O pátio cheio mostra no máximo o que o teto deixa, completado pela ambientação.

### 6.5 Visita

- `prison_visits`: visitante (o jogador, por `citizenid`), preso, horário pedido (virtual), estado (`requested`, `approved`, `denied`, `done`, `cancelled`, `no_show`) e motivo da recusa (código).
- **Pedido:** no balcão da penitenciária (opção `ox_target` na ponte, comando `custody.request_visit`) ou por telefone para a penitenciária.
- **Regras de aprovação** (função pura): dentro do horário de visita (`LW_PRISON_VISIT_HOURS`, padrão 09–17 virtual), preso em `remand` ou `serving`, preso aceita, limite de uma visita por dia por preso.
  - O preso aceita pela regra da relação com o visitante (F4-05). Enquanto o F4-05 não existe, aceita sempre, menos com raiva registrada.
  - O governador visitar é permitido. A visita fica num evento interno e entra no conhecimento normal: o guarda viu, então pode virar notícia.
- **Na visita** (decisão do usuário): o preso materializa no `staging` da sala de visita, escondido, e anda até o ponto `visit_room` (`CUSTODY_PRESENCE` com prioridade de visita). O jogador o vê entrar pela porta. O mesmo vale para o pátio e a cela quando o jogador visita a penitenciária sem visita marcada. Depois o preso conversa com o jogador pelo mesmo caminho de conversa presencial dos outros NPCs, com a privacidade do ADR 0004: ele fala só do que sabe.
  - O fim da visita é por tempo virtual (`LW_PRISON_VISIT_MIN`, padrão 30) ou pela saída do jogador.
  - A visita gera memória com fonte nos dois lados.
- **Telefone do preso:** sem resposta durante a custódia, com resposta depois da soltura se ainda fizer sentido (§6.2). Recado durante a custódia, só pela visita.

### 6.6 Pena, soltura, fuga e morte

- **Pena:** `sentence_days` sai da sentença (§3.8). O tick lento enfileira `custody_release:<id>` quando `sentence_end_virtual ≤ agora`.
- **Soltura** (`released`), por pena cumprida, absolvição ou soltura até o julgamento:
  - a rotina prisional sai, a trava `custody:` sai e a posição lógica vai para o portão;
  - o job da soltura agenda a revisão das mensagens recebidas durante a custódia (§6.2);
  - se o jogador estiver perto, uma tarefa de saída materializa o preso no portão e ele vai embora; sem o jogador, ele vai abstrato para casa;
  - o preso ganha memória com fonte e a mudança na relação com quem o prendeu.
- **Fuga:**
  - sorteio diário com semente (`custody_escape:<custody_id>:<dia>`);
  - a chance base (`LW_PRISON_ESCAPE_BASE_PER_DAY`, padrão 0,0005) é ajustada pelo temperamento, pela ajuda de fora (relações e propina registrada) e pela segurança do lugar;
  - **só é resolvida se nenhum jogador estiver no raio da penitenciária**; com o jogador presente, o sorteio do dia é adiado para o dia seguinte. Isso evita sumir alguém na frente do jogador. A cena física de fuga fica fora do MVP;
  - se der fuga, a custódia vira `escaped` e os guardas percebem (percepção `witnessed` da ocorrência `escape`). Abre-se uma operação de recaptura com base `custody_order`, sem precisar de mandado novo. O fugitivo vai para um esconderijo por regra (casa de parente, lugar conhecido), e isso é verdade do mundo, não conhecimento da polícia.
- **Recaptura:** é igual à captura. O desfecho `arrested` reabre o mesmo registro: a custódia volta para `remand` ou `serving`, com `release_reason = 'recaptured'` no evento. O registro continua o mesmo e não nasce uma custódia nova. A pena por fuga é acrescida por regra.
- **Morte em custódia:** o fluxo de morte do F3-03, com custódia `died`, sem soltura.

## 7. Governador investigado (decidido na Emenda 1)

O MP pode abrir caso contra o governador (`abuse_of_power`, `corruption`) pelo mesmo fluxo de evidência do §3. A dúvida é o que acontece se o alvo é o único jogador.

Opções avaliadas (histórico, substituído pela Emenda 1):

| Opção | Como funciona | A favor | Contra |
|---|---|---|---|
| **A. Só impeachment ou cassação** | o caso alimenta o processo político da Fase 5 (assembleia vota impeachment; Justiça Eleitoral cassa), com perda do cargo, inelegibilidade e escândalo; nunca há mandado de prisão contra o jogador | cabe no documento §10.4; não trava o jogo do único jogador; reaproveita a tramitação na assembleia | um crime comum grave do governador fica sem consequência penal |
| **B. Consequência abstrata** | a condenação existe no motor (`custody` com o jogador como titular), mas o tempo de pena é cumprido "fora de cena": o jogo salta para a soltura, com perda do cargo, ficha e efeitos na rede de relações | consequência penal real sem cena de cárcere jogável; uma regra só, a mesma de NPC | o salto de tempo mexe com o mundo inteiro, ou o jogador fica parado enquanto o mundo anda; precisa de UX de "pena cumprida" |
| **C. Prisão física do jogador** | operação policial contra o jogador e cela real no Qbox, com tempo comprimido | o mais imersivo | exige um recurso próprio de cárcere de jogador (não podemos editar `qbx_police`), compressão de tempo só para ele e risco de prender o único jogador num estado chato; o NPC policial confrontar o jogador fisicamente pede regras de força contra jogador |

**Recomendação (histórico, substituída pela Emenda 1):** A no MVP da Fase 5, porque o processo político já está no plano e não trava o jogo. B pode entrar depois como agravante para crime comum grave. C só se o usuário quiser a experiência de cárcere jogável.

**Regra vigente:** `ARREST_ORDER` e operações com `target_citizen_id` de jogador são recusadas com `target_is_player`, um código da lista fechada. O jogador só vai para a cela pela condenação, conforme a Emenda 1.

### Emenda 1 (03/12/2026): pena curta do jogador, cumprida na cela

**Decisão do usuário:** se o governador for condenado, ele vai preso e cumpre uma pena curta "estilo RP": alguns minutos reais na cela, com um timer, enquanto o mundo segue no ritmo normal. No fim do timer ele sai solto e pode seguir a vida, inclusive para ser eleito de novo. **Ele nunca fica inelegível.** Isso substitui as opções A, B e C da tabela acima. Não há aceleração nem salto de tempo: o relógio virtual continua em `LW_TIME_SCALE`.

**Caminho até a cela (MVP):**

- O caso contra o jogador segue o fluxo do §3 até o julgamento (§3.8), sem prisão antes da sentença e sem operação policial contra ele. `ARREST_ORDER` com alvo jogador continua recusado com `target_is_player`.
- Na condenação com trânsito em julgado (no MVP, a própria sentença, porque ainda não há recurso), o motor abre a custódia do jogador em `serving`, com `release_mode = 'player_timer'`, e emite o comando de ponte `player.jail` (contrato v0.3, §4.2). A ponte escurece a tela, põe o jogador numa cela da penitenciária e mostra o timer. A soltura usa `player.release`, que o leva ao portão.
- **Quem reemite é o motor:** a ponte não guarda estado de pena. A cada `player.loaded` com custódia `serving` e `release_mode = 'player_timer'`, o motor emite um `player.jail` novo com o saldo atual. Com o jogador offline na condenação, a custódia nasce do mesmo jeito, e o `player.jail` sai no próximo `player.loaded`.
- Na cela, a ponte só confina e mostra o timer. Quem conta o tempo e decide a soltura é o motor. Não há sorteio de fuga para o jogador.

**Conversão da pena em minutos reais (determinística):**

```
real_minutes = clamp((sentence_days × LW_PLAYER_JAIL_TENTHS_PER_MONTH + 299) div 300,
                     LW_PLAYER_JAIL_MIN_MINUTES, LW_PLAYER_JAIL_MAX_MINUTES)
```

- Só aritmética inteira: `div` é a divisão inteira, e o `+ 299` faz o arredondamento para cima. Nenhum ponto flutuante entra na conta.
- `sentence_days` é a pena da sentença (§3.8). Com os padrões, 1 mês dá 5 min (piso), 1 ano dá 13 min e 4 anos dão 30 min (teto).
- O valor é calculado uma vez, na abertura da custódia, e gravado com a versão da regra (`decision_inputs`, `rules_version`). Mudar a configuração depois não altera uma pena em curso.

| Variável | Padrão | Faixa | Uso |
|---|---|---|---|
| `LW_PLAYER_JAIL_TENTHS_PER_MONTH` | 10 | 1–100 | décimos de minuto real por mês de pena (10 = 1 min/mês) |
| `LW_PLAYER_JAIL_MIN_MINUTES` | 5 | 1–30 | piso |
| `LW_PLAYER_JAIL_MAX_MINUTES` | 30 | piso–120 | teto |
| `LW_PLAYER_JAIL_BEAT_CAP_S` | 15 | 5–60 | teto do desconto entre dois batimentos |

**Timer que sobrevive a reinício:**

- A custódia guarda `jail_remaining_s` e `jail_last_beat_at` (relógio de parede do motor). As colunas novas (`release_mode`, `jail_remaining_s`, `jail_last_beat_at`) entram na migração da tarefa F5 da pena do jogador, sem número reservado agora. Elas não fazem parte da 0026.
- **Desconto:** a cada `player.position` recebido, `Δ = min(t_recebido − jail_last_beat_at, LW_PLAYER_JAIL_BEAT_CAP_S)`, com `t_recebido` no relógio do motor, nunca o `occurred_at` da ponte, que chega atrasado quando a fila junta mensagens. O motor grava `jail_remaining_s − Δ` e o novo `jail_last_beat_at` na mesma transação da custódia.
- **Segmentos:** o `player.loaded` abre um segmento novo, grava só `jail_last_beat_at` e não desconta nada. O `player.dropped` fecha o segmento. Como o `player.dropped` pode se perder, o teto garante que um intervalo sem batimento (motor fora, ponte caída, jogador que saiu sem aviso) desconte no máximo `LW_PLAYER_JAIL_BEAT_CAP_S`.
- O timer só corre com o jogador online. Nenhum reinício zera nem recomeça o timer.
- Com `jail_remaining_s ≤ 0`, o motor enfileira `custody_release:<custody_id>`, o mesmo job do §6.6, com `release_reason = 'sentence_served'`.
- **Fora do tick lento:** a custódia `player_timer` não tem `sentence_end_virtual`, e o tick lento do §6.6 só olha `release_mode = 'virtual'`. O tempo virtual nunca solta o jogador antes do timer.

**Soltura idempotente:**

- A soltura é o evento `custody_release`, com dedupe por `custody_id`. Reentregar o job não solta duas vezes nem gera um segundo evento.
- O `player.release` é reemitido, com id novo a cada vez, só enquanto a custódia estiver `released` **e** o último `player.release` dela não tiver resultado `ok`. Depois do `ok`, nenhum login leva o jogador ao portão de novo.
- Se o saldo zera e o jogador cai antes de o comando chegar, o `player.release` termina em `rejected player_offline` ou `failed player_dropped`. A custódia já está `released`, e o motor emite um `player.release` novo no próximo `player.loaded`, no lugar do `player.jail`.

**Ponte antiga:** com `LW_BRIDGE_CONTRACT_VERSION` < 0.3, o motor não emite `player.jail` nem `player.release` e grava o alerta `custody.player_jail_unsupported`. A custódia, o afastamento e o timer seguem iguais, mas sem confinamento: o timer corre pelos batimentos, e a soltura só grava `released`, sem `player.release` pendente.

**Cargo (padrão do guardião, revisável pelo usuário):**

- Até o trânsito em julgado, o governador continua no cargo.
- Com o trânsito em julgado, o motor registra o afastamento (`office_removed`, motivo `criminal_conviction`, `caused_by` = a sentença) e a posse do vice (`office_succession`) no mesmo COMMIT. O mandato segue com o vice até a data original.
- Sem vice apto (morto, em custódia ou já afastado), assume o presidente da assembleia estadual, pela mesma regra. O detalhe da linha de sucessão fica para o F5.
- O jogador não volta ao cargo ao sair da cela. Ele pode disputar a próxima eleição normalmente.
- Se o jogador já não tiver cargo na condenação, nada muda no governo.

**Elegibilidade nunca bloqueada (regra E1):**

- A candidatura do jogador não lê condenação, custódia, ficha nem carma, e não existe `ReasonCode` de inelegibilidade para ele. Impeachment e cassação (Fase 5) tiram o cargo, mas não o tornam inelegível.
- A condenação pesa pela percepção dos fatos (notícias, testemunho, memória dos NPCs, `known_reputation` e aprovação), nunca como barreira no registro. O carma só entra pelo caminho de notícias do ADR 0010 §7.3.
- A candidatura também não lê custódia aberta. Se o registro cair durante a pena, ele é aceito do mesmo jeito.
- Inelegibilidade de NPC fica para o ADR da Fase 5 que tratar de eleições.

**Fora do escopo:** pular a pena inteira com a simulação avançando pelo tempo da pena. Precisa de um avanço rápido da simulação e ficou como item futuro do BACKLOG.

**Testes de aceitação da emenda:**

32. **Conversão:** Then: com os padrões, `sentence_days` 30, 365 e 1460 dão 5, 13 e 30 minutos. Com `LW_PLAYER_JAIL_TENTHS_PER_MONTH` = 11 e 1500 dias, o resultado é 55 (inteiro, sem ponto flutuante) antes do teto. O valor gravado não muda quando a configuração muda depois.
33. **Cargo:** Given: o governador condenado com trânsito em julgado. Then: `office_removed` e `office_succession` no mesmo COMMIT, o vice é o titular e o mandato termina na data original. Reprocessar a sentença não gera um segundo afastamento. Sem vice apto, o titular passa a ser o presidente da assembleia.
34. **Timer e reinício:**
    - Given: 10 minutos de pena, 4 cumpridos, e o motor reiniciado. Then: o saldo continua de 6 minutos, e o motor emite `player.jail` com esse saldo no `player.loaded`.
    - Given: o motor fora por 10 min com o jogador na cela. Then: o primeiro batimento depois da volta desconta no máximo `LW_PLAYER_JAIL_BEAT_CAP_S`.
    - Given: um `player.loaded` repetido (reinício da ponte) com o jogador já na cela. Then: `player.jail` volta `ok {moved:false}`, sem novo teleporte, e o `player.loaded` não desconta nada.
    - Given: o jogador desconectado. Then: o saldo não cai.
35. **Soltura:**
    - Then: `custody_release` reentregue gera um só evento, e a custódia fica `released` com `sentence_served`.
    - Given: o `player.release` com resultado `ok`. Then: um login depois disso não emite `player.release`.
    - Given: o saldo zera e o jogador cai antes do comando (`rejected player_offline`). Then: a custódia fica `released`, e o próximo `player.loaded` emite um só `player.release`, com id novo, e nenhum `player.jail`.
    - Given: `sentence_end_virtual` de qualquer NPC vencido no tick lento. Then: a custódia `player_timer` não é solta por ele.
36. **Elegibilidade (E1):**
    - Given: o jogador com condenação, ficha e cassação registradas. Then: o registro de candidatura na eleição seguinte é aceito, sem código de recusa.
    - Given: o jogador com a custódia `serving` ainda aberta no período de registro. Then: a candidatura também é aceita.

## 8. Privacidade

- **Painel admin (#38):**
  - os tipos novos de evento e comando entram na lista de campos com `show` só para ids (uuid), estados e códigos (`status`, `outcome`, `basis_kind`, gravidade como código, `attempt_no`, `mode`);
  - ficam em `hide`: nome, `citizenid`, coordenadas (`coords`, `area`, `waypoints`, `sighted_at`, `destination`), texto ou motivo, evidências e `decision_inputs`, `truth`, a cela, o visitante;
  - a revelação usa o fluxo que já existe, com linha em `admin_actions`.
- **`/metrics` (#40):** só contagens globais por código da lista fechada.
  - Os contadores são operações por estado, tentativas por desfecho e modo, custódias ativas por status, visitas por estado e mandados por estado.
  - Ficam de fora nome, `citizenid`, coordenadas, crime por pessoa e contagem por região. Com um só jogador e uma penitenciária, uma contagem por região pode identificar alguém.
  - Os códigos novos (`no_legal_basis`, `target_is_player`, `target_not_materialized`, `target_fled`, `target_lost`, `target_resisted`, `too_far`, `prisoner_lost`, `prisoner_not_restrained`, `caught`, `leader_lost`, `recipient_in_custody`, `custody.no_cell_available`, `player_offline`, `custody.player_jail_unsupported` e os da tabela do §4.2) entram em `KNOWN_DETAIL_CODES`.
- **Logs:** só ids e códigos. Nenhum nome, `citizenid`, coordenada, crime ou texto de evidência no `logger` do motor nem nos logs da ponte. O teste da ponte que varre `detail` (`detail_codes_spec.lua`) cobre os comandos novos, e um teste do motor confere que os logs da operação não contêm os valores do caso.
- **Ponte:** recebe só a área conhecida e o `target_citizen_id`. Ela vê a entidade do alvo só quando ela existe no mundo, como já vê qualquer NPC materializado.
- **O que o NPC sabe:** a existência do mandado é conhecida pelo juiz, pelo delegado, pelo promotor e pelos policiais da operação. A custódia é conhecida por quem viu a prisão ou soube dela.
  - O prompt de um NPC só inclui o mandado ou a prisão de alguém se ele sabe (ADR 0004 §7.5).
  - O público, inclusive o jogador, sabe pela imprensa, por testemunho ou por estar na cena. O app de governo não mostra mandados de ninguém: o governador não tem acesso a isso por cargo.

## 9. Configuração

| Variável | Padrão | Faixa | Uso |
|---|---|---|---|
| `LW_JUSTICE_FLAGRANTE_WINDOW_MIN` | 60 | 5–240 | janela virtual do flagrante (§3.5) |
| `LW_WARRANT_TTL_DAYS` | 30 | 1–365 | validade virtual do mandado |
| `LW_PRESSURE_ARREST_MAX_PER_DAY` | 3 | 1–20 | teto do ato `pressure_arrest` por ator |
| `LW_POLICE_MIN_PHYSICAL_OFFICERS` | 1 | 1–3 | mínimo para a operação ficar física (§4.4) |
| `LW_POLICE_MAX_PHYSICAL_OFFICERS` | 3 | 1–6 | máximo físico por operação |
| `LW_POLICE_OFFICERS_PER_CAR` | 1 | 1 (MVP) | dupla por viatura fica para a v0.4 |
| `LW_CAPTURE_MAX_ATTEMPTS` | 5 | 1–20 | tentativas antes de pausar a operação |
| `LW_CAPTURE_ATTEMPT_MIN_MIN` / `_MAX_MIN` | 20 / 240 | — | faixa da duração virtual de uma tentativa |
| `LW_CUSTODY_BOOKING_HOURS` | 24 | 1–72 | triagem na delegacia |
| `LW_PRISON_VISIT_HOURS` | `09-17` | — | horário virtual de visita |
| `LW_PRISON_VISIT_MIN` | 30 | 10–120 | duração virtual da visita |
| `LW_PRISON_ESCAPE_BASE_PER_DAY` | 0.0005 | 0–0.01 | chance base diária de fuga |
| `LW_CUSTODY_TRIGGER_RADIUS_M` | 250 | 150–400 | raio de gatilho da presença na penitenciária e na delegacia; ≥ `max_sight_m` do lugar + a caminhada do `staging`, e < 424 m (OneSync) (§6.4) |

As faixas de pena por gravidade, os pesos de evidência, os limiares do juiz e os fatores de fuga ficam numa tabela de regras versionada (`justice_rules`, com `rules_version`), como os preços do ADR 0008. A IA não altera nada disso.

## 10. Migração 0026 (resumo)

Depende de 0003 (`places`, `citizens`), 0010 (`tasks_movement_types`), 0017 (travas de população), 0022 (`citizen_activity`, `activity_jobs`) e 0023, que reescreve o CHECK de `places.kind` com `shelter`. A 0027 (índices da densidade física, #55) não depende da 0026 nem a 0026 dela.

- **`places.kind` com a lista inteira:** a 0026 reescreve o CHECK com **todos** os tipos: `residence`, `government`, `workplace`, `parking`, `commercial`, `landmark`, `other` (0003), `shelter` (0023), `police_station` e `prison` (0026). Pela regra 3 do `MIGRATIONS.md`, a ordem relativa não pode mudar o resultado: a 0023, quando for escrita, também usa a lista inteira, com `police_station` e `prison`. Assim, rodar 0023 depois de 0026 num banco existente não derruba os lugares da polícia, e rodar 0026 sem a 0023 não derruba `shelter`. A migração confere, antes de trocar o CHECK, que nenhuma linha tem tipo fora da lista.
- `incidents`, `perceptions`, `legal_cases`, `case_evidence`.
- `warrants`: `requested`/`granted`/`denied`/`served`/`expired`/`revoked`; um mandado de prisão `granted` vigente por alvo e caso, garantido por índice parcial.
- `flagrante_records`.
- `police_operations`, `police_operation_members`, `target_sightings`.
- `capture_attempts`: única por (`operation_id`, `attempt_no`); no máximo uma `pending` por operação, garantido por índice parcial.
- `custody_slots` (com `kind` `staging` e `staging_slot_id` nos pontos de atividade; `places.max_sight_m` para a regra do raio), `custody` (índice único parcial por cidadão ativo; cela única entre ativas), `prison_visits`.
- `custody_arrests`: só acréscimo, PK `arrest_key` (`arrest:<operation_id>`), com `operation_id`, `attempt_id`, `mode`, `arrested_at_virtual`, `arrival_at_virtual`, `custody_id` (preenchido na chegada) e `caused_by`. Garante o desfecho único (§5.2, §6.3).
- `police_operations.outcome` gravado uma vez (`WHERE outcome IS NULL`); `capture_attempts.status` com `suspended` e a coluna `effective_resolve_at_virtual`.
- `justice_rules` (versões das regras).
- Tipos novos de tarefa: `POLICE_SEARCH`, `POLICE_APPROACH`, `POLICE_PURSUE`, `POLICE_RESTRAIN`, `POLICE_ESCORT`, `TARGET_EVADE`, `TARGET_SUBMIT`, `PRISONER_ESCORTED`, `CUSTODY_PRESENCE`.
  - `tasks.type` não tem CHECK de lista hoje.
  - As tarefas de deslocamento (todas menos `POLICE_RESTRAIN`, `TARGET_SUBMIT` e `CUSTODY_PRESENCE`) gravam `is_movement = true`. O índice `tasks_one_active_movement_per_citizen` da 0010 continua garantindo um deslocamento ativo por cidadão, e a 0026 estende o CHECK `tasks_movement_types` para os tipos novos.
- `demotion_locked_reason` é texto livre desde a 0017, então `custody:<id>` não pede mudança de esquema.

Todas as tabelas de fato (`incidents`, `perceptions`, `case_evidence`, `target_sightings`) são só de acréscimo. As de estado (`warrants`, `police_operations`, `capture_attempts`, `custody`, `prison_visits`) mudam só por função de serviço, com evento de `caused_by` na mesma transação.

## 11. Casos de teste (Given / When / Then)

### Base legal

1. **Sem base:**
   - Given: um alvo sem mandado, flagrante ou custódia.
   - When: chega `ARREST_ORDER` (app de governo ou telefone).
   - Then: `decline/R17_NO_LEGAL_BASIS`, nenhuma operação ou tarefa, e `no_legal_basis` no resultado.
2. **Mandado vencido ou de outro alvo:**
   - Given: um mandado `granted` com `expires_at_virtual` no passado, ou de outro `target_citizen_id`.
   - Then: `no_legal_basis`.
3. **Mandado concedido por regra:**
   - Given: um caso com evidências de peso acima do limiar da gravidade.
   - When: roda o job `warrant_decide`.
   - Then: `granted`, com `decision_inputs` e `rules_version`. O replay da decisão dá o mesmo resultado. Com uma evidência a menos (abaixo do limiar), `denied`.
4. **Crime sem percepção:**
   - Given: uma ocorrência sem nenhuma percepção.
   - Then: nenhum caso, nenhum mandado, nenhum flagrante.
5. **Flagrante:**
   - Given: um policial que percebeu e identificou o autor.
   - When: abre a operação dentro da janela.
   - Then: aceita. Na janela + 1 min, a abertura dá `no_legal_basis`. Uma perseguição aberta dentro da janela continua depois dela.
6. **Flagrante pelo jogador:**
   - Given: o jogador estava no lugar da ocorrência e denuncia dentro da janela.
   - Then: o flagrante vale.
   - Given: o jogador denuncia sem ter estado lá.
   - Then: a denúncia vira percepção `told` com confiança baixa, e não flagrante.
7. **`pressure_arrest`:**
   - Given: uma ordem recusada e o governador insiste.
   - Then: um ato `pressure_arrest` com chave idempotente (reentrega não duplica), carma aplicado, memória com fonte no delegado e nenhuma operação.
   - O 4º ato no mesmo dia é recusado pelo teto.
   - Sem vazamento sorteado, não há escândalo nem custo de aprovação. Com vazamento para a imprensa, há escândalo e custo de aprovação.
8. **Jogador como alvo:**
   - Then: `target_is_player` até a decisão do §7.

### Operação física, teto e busca

9. **Tudo ou nada:**
   - Given: uma região com teto 15, 14 ocupados e uma operação que precisa do alvo e de 1 policial.
   - Then: nada materializa, a tentativa segue abstrata e o marcador `region_density_cap` é gravado uma vez.
   - When: abrem 2 vagas.
   - Then: os dois materializam no mesmo tick, e nunca um sem o outro.
10. **Um comando por cidadão com 3 policiais, e a ordem das travas:**
    - Then: cada policial tem um comando ativo. O avistamento por um gera `npc.approach` para ele e `npc.search_area` focado para os outros. Nenhum comando tem dois atores.
    - Reentregar o resultado `ok {sighted:true}` não gera comandos duplicados.
    - **Ordem das travas:** o `onCommandResult` de cada policial só grava o sinal e enfileira `police_op:<operation_id>:<command_id>`; ele não trava a operação. O job da operação trava, nesta ordem: a operação (`FOR UPDATE`), a tentativa, os cidadãos por id crescente (policiais e alvo), as tarefas deles e, por último, a região com `pg_try_advisory_xact_lock`. O teste roda três resultados simultâneos, o job da operação, o tick rápido do `TaskEngine` e o job de resolução da tentativa em paralelo (com uma pausa injetada depois da trava da operação) e confere em `pg_locks`/`pg_stat_activity` que ninguém espera uma trava de operação segurando a de um cidadão. Nenhum deadlock (40P01) em 50 repetições, e o resultado final é o mesmo de uma execução em série.
11. **Desfecho decidido pelo motor:**
    - Then: `restrain ok` dá `arrested` (uma linha em `custody_arrests`), `npc.follow` para o preso e `POLICE_ESCORT` para o policial. `pursue failed target_lost` volta a operação para `searching` com o último avistamento.
    - A ponte nunca recebe "preso" nem "fugiu" como comando.
    - **Fuga encerrada ao algemar:** com o alvo em `npc.flee` e outro policial relatando `restrain ok`, o motor manda `npc.follow` ao alvo, e o `npc.flee` termina com `superseded`. A ponte não encerra o `npc.flee` sozinha.
11a. **Condução abstrata com o jogador olhando:**
    - Given: `restrain ok` com o jogador a 30 m.
    - Then: o policial anda até a viatura (`npc.walk_to`), o preso segue (`npc.follow restrained:true`). Na viatura, o preso recebe `npc.dematerialize when_hidden`, e o policial espera até o resultado dele; depois o policial sai com a viatura (`dematerialize when_hidden`, `away_hint` para a delegacia). Nenhum comando põe o preso num veículo.
    - A custódia `booking` nasce com `since_virtual = arrival_at_virtual` = instante da prisão + a viagem abstrata, mesmo que a cena a pé tenha durado menos ou mais. Antes disso, a posição lógica do preso está no trajeto, e a operação está `transporting`.
    - `follow leader_lost` no meio da cena: os dois saem `when_hidden` onde estão, e a chegada continua a mesma.
    - Reentregar o job `custody_arrive` não cria segunda custódia.
12. **Busca pelo que sabe:**
    - Given: avistamento só na casa do alvo.
    - When: o alvo é movido para outro bairro sem nenhuma percepção.
    - Then: o plano de busca é idêntico. A tentativa abstrata, com a área sem cobrir a posição real, termina em `target_lost` (semente fixa).
    - Com uma percepção nova no bairro certo, o plano muda.
13. **O que a ponte recebe:**
    - Then: nenhum payload de comando da operação contém a posição real do alvo enquanto ele não está materializado. Conferido varrendo os comandos gerados no teste 12.

### Captura abstrata e passagem

14. **Determinismo:**
    - Then: a mesma tentativa resolvida duas vezes (job reentregue) e num replay dá o mesmo `outcome` e o mesmo `truth`. Só um evento de resolução.
15. **Instante fixo:**
    - Then: `resolve_at_virtual` não muda depois da criação, mesmo com avistamentos novos, que entram na próxima tentativa.
16. **Passagem antes do instante:**
    - Given: o jogador entra no raio em `resolve_at − 1 min`.
    - Then: a abstrata fica `superseded` sem desfecho, com o evento `police.capture_attempt_superseded`, e nasce a física `attempt_no + 1`.
    - O job da abstrata que rodar depois não grava nada.
17. **Passagem depois do instante:**
    - Given: o jogador entra no raio em `resolve_at + 1 min`, com o job ainda não rodado.
    - Then: a abstrata é resolvida com o instante dela antes da cena. Se `arrested`, o alvo aparece na delegacia ou na cela, e não na rua.
18. **Corrida:**
    - Then: o job e a passagem concorrentes na mesma tentativa produzem exatamente um resultado, decidido pelo instante.
19. **Volta para a abstrata:**
    - Given: o jogador sai do escopo no meio da perseguição.
    - Then: os comandos de saída vão para todos, a física fica `leaving` e só vira `superseded` depois que todos os comandos em voo têm resultado; então nasce uma abstrata com o orçamento restante.
    - Uma algema já relatada antes da saída é final.
    - **`restrain ok` atrasado:** o `npc.restrain` estava em voo quando o jogador saiu, e o resultado `ok` chega depois do `npc.dematerialize` do policial ter sido enviado. Then: a prisão vale (uma linha em `custody_arrests`), nenhuma abstrata nasce, e a condução abstrata começa no instante do resultado.
    - **Duas prisões para a mesma operação:** o `restrain ok` atrasado chega depois de uma abstrata já criada ter resolvido `arrested`. Then: zero linhas no segundo `INSERT` em `custody_arrests`, uma só custódia e um só evento de prisão.
19a. **Alvo materializado sem vaga para a polícia:**
    - Given: o jogador conversa com o alvo (materializado), o teto da região está cheio e `resolve_at_virtual` passa.
    - Then: a tentativa fica `suspended`, com um único evento `police.capture_attempt_suspended`, e o alvo continua onde está; nada leva a posição lógica dele para a delegacia.
    - When: o alvo dematerializa (o jogador foi embora). Then: a tentativa resolve com `effective_resolve_at_virtual` = o instante da desmaterialização, com a mesma semente; o replay dá o mesmo desfecho.
    - When: abre uma vaga antes disso. Then: a suspensa vira `superseded`, e nasce a física.
    - Com `rejected capacity` da ponte para os policiais: a operação fica abstrata com `bridge_capacity`, sem gastar tentativa.

### Custódia

20. **Captura abstrata termina na cela:**
    - Then: `arrested` abstrato começa a condução abstrata; a custódia `booking` na delegacia nasce na chegada, contando o tempo de viagem. Depois do `custody_review`, vai para `remand` com uma cela livre determinística, posição lógica no ponto da rotina e trava `custody:<id>`.
    - Sem cela livre: fica em `booking` com o alerta `custody.no_cell_available`.
21. **Uma custódia ativa:**
    - Then: uma segunda custódia ativa para o mesmo cidadão falha no índice. Duas custódias ativas na mesma cela também falham.
22. **Rotina e presença:**
    - Given: o jogador entra no raio de gatilho da penitenciária às 14h virtuais, vindo de fora.
    - Then: os presos do pátio perto dele materializam com `placement:"exact_hidden"` **no `staging`** do pátio e andam até o ponto (`npc.idle_at walk:true`), dentro do teto da região. Nenhum `npc.materialize` tem as coordenadas de um ponto de atividade. Eles saem `when_hidden` quando o jogador vai embora.
    - O preso com visita marcada tem prioridade.
    - Config: o seed falha se algum lugar tiver `LW_CUSTODY_TRIGGER_RADIUS_M` < `max_sight_m` + a caminhada do `staging`, ou ≥ 424 m.
    - **Jogador já dentro:** com o jogador já no pátio (motor reiniciado com ele lá, ou entrada mais rápida que o gatilho), o preso materializa no `staging` e chega andando por uma porta. Nenhum ped aparece no pátio à vista; com o `staging` visto (caso de teste forçado), `no_hidden_spawn` e o preso fica abstrato.
23. **Visita:**
    - Given: um pedido dentro do horário.
    - Then: `approved`; o preso materializa no `staging` da sala de visita e anda até o `visit_room`; a conversa segue a privacidade do ADR 0004. Fora do horário: `denied` com código.
    - Then: a visita gera memória com fonte nos dois lados.
    - **Jogador já dentro da sala:** o jogador chega à sala antes do preso. Then: o preso entra pela porta vindo do `staging`, e a visita começa quando ele chega ao ponto; o tempo da visita conta a partir daí.
24. **Telefone do preso:**
    - Then: `phone.send_message` de remetente em custódia é recusado no motor, e nada sai para a ponte.
    - Given: o jogador manda mensagem para o número do preso. Then: a mensagem fica gravada (memória com fonte), o turno termina com `recipient_in_custody`, sem chamada à IA e sem resposta.
    - Given: a soltura. Then: o job da soltura agenda a revisão; uma mensagem cujo assunto ainda está aberto recebe resposta pelo turno normal; uma mensagem sobre um compromisso que já passou fica sem resposta. Reentregar a revisão não responde duas vezes.
25. **Soltura:**
    - Given: `sentence_end_virtual` chega.
    - Then: um `custody_release` (dedupe), status `released`, trava `custody:` removida e outra trava preservada, posição no portão e depois em casa. O job reentregue não solta duas vezes.
26. **Fuga:**
    - Given: o sorteio do dia dá fuga com o jogador no raio.
    - Then: adiado para o dia seguinte. Sem o jogador: `escaped`, percepção dos guardas e operação com base `custody_order` (sem mandado novo).
    - Recaptura reabre a mesma custódia, sem criar outra.
27. **Rebaixamento e migração:**
    - Then: um preso sem memória recente nunca entra na lista de rebaixamento enquanto a custódia está ativa, **mesmo com outra trava já gravada** em `demotion_locked_reason` (`office:` antigo que sai durante a custódia): a exclusão lê `custody`.
    - Then: `migrateIndividuals` e a emigração do agregado nunca escolhem um preso; uma custódia aberta entre a consulta de candidatos e a trava do cidadão é vista na nova conferência sob a trava.
28. **Sem evento demográfico:**
    - Then: entrar e sair da custódia não muda `citizens.status` nem a região de residência, e as guardas da 0017 passam.

### Privacidade

29. **Painel:**
    - Then: eventos de mandado, operação, tentativa e custódia aparecem com nome, `citizenid`, coordenadas, crime e evidência mascarados. A revelação cria uma linha em `admin_actions`.
30. **`/metrics`:**
    - Then: só contagens globais por código conhecido, sem região, nome nem `citizenid`. Um `detail` fora da lista aparece mascarado.
31. **Logs:**
    - Then: rodando os testes 9–20 com o logger capturado, nenhuma linha contém o nome, o `citizenid`, as coordenadas ou o código do crime dos casos.

## 12. Riscos

| Risco | Prob. | Mitigação |
|---|---|---|
| IA de perseguição e abordagem dos nativos fraca ou travada | alta | escada de stuck do ADR 0002; `target_lost` e `stuck` levam a nova tentativa, não a erro; perfil conservador; teste manual em servidor de dev |
| Spawn exato no pátio visível ao jogador | média | o spawn é sempre no `staging` escondido, com caminhada até o ponto; raio de gatilho acima da distância de visão; `exact_hidden` só cria sem linha de visão, senão `no_hidden_spawn` e o preso fica abstrato |
| Condução sem cena de viatura (o jogador não vê o preso no banco) | média | aceito no MVP: a cena a pé até a viatura e a saída fora da visão bastam; `npc.transport_prisoner` e `npc.dismount` ficam para a v0.4 |
| Prisão abstrata com o alvo na frente do jogador | média | tentativa `suspended` enquanto o alvo estiver materializado (§5.4); teste 19a |
| Resultado físico atrasado descartado ou contado duas vezes | média | física só vira `superseded` depois de todos os resultados; chave `arrest:<operation_id>`; teste 19 |
| Ordem da 0023 e da 0026 em banco existente | média | as duas reescrevem o CHECK de `places.kind` com a lista inteira (§10) |
| Teto da região cheio impede a cena que o jogador quer ver | média | tudo ou nada evita cena pela metade; a extensão de ambientação abre vaga; a métrica `physical` do F3-08 mostra a fila; o jogador vê o desfecho gravado de qualquer jeito |
| Dupla de policiais por viatura (realismo) | — | MVP com um por viatura; v0.4 com passageiro NPC e `npc.dismount` |
| Polícia "onisciente" por vazamento de código | média | módulo do plano sem acesso às tabelas de posição; teste 12 e teste 13 |
| Corrida entre resolução abstrata e passagem | média | ordem global operação → tentativa → cidadãos e regra pelo instante (§4.3, §5.4); testes 10 e 18 |
| Escândalo que nunca acontece (vazamento raro demais) ou sempre (comum demais) | média | taxas versionadas em `justice_rules`; calibrar por observação, sem IA |
| Prender o único jogador trava o jogo | — | pena curta com teto em minutos reais (§7, Emenda 1); jogador nunca é alvo de operação física (`target_is_player`) |
| Penitenciária lotada | baixa | alerta `custody.no_cell_available`; o preso fica na delegacia |
| Tabela de atos políticos da Fase 5 ainda não existe | média | `pressure_arrest` vai para os eventos internos com o mesmo formato e migra quando o F5 criar a tabela |
| Conflito com recursos de terceiros (`qbx_police`, algemas do jogador) | média | a ponte usa nativos e `ox_lib` em recurso próprio, e os peds policiais são do LivingWorld; nada de editar `qbx_police` |

## 13. Consequências

- **Ordem de implementação sugerida:**
  1. Migração 0026 + base legal: `incidents`, `perceptions`, casos, mandado, flagrante, `R17`, `pressure_arrest` em evento interno, com os testes 1–8.
  2. Captura abstrata, condução abstrata e custódia, sem físico: tentativas, `custody_arrests`, `custody`, vagas, rotina, soltura, fuga, telefone do preso, exclusão do rebaixamento e da migração, com os testes 14–15, 20–21 e 24–28.
  3. Contrato v0.3 na ponte (`npc.search_area` … `npc.idle_at`, `npc.walk_to`, `npc.follow`, `exact_hidden`, `npc.perceived`) e operação física com o teto, com os testes 9–13, 11a e 16–19a.
  4. Presença na penitenciária e visita, com os testes 22–23.
  5. Privacidade do painel, `/metrics` e logs, com os testes 29–31. Cada etapa já entra com a parte dela da lista de campos.
- **Contrato:** sobe para a v0.3. A ponte que não conhece um comando responde `rejected unknown_command_type`, como hoje. O motor só emite comandos v0.3 com `LW_BRIDGE_CONTRACT_VERSION` ≥ 0.3 configurado. Com a ponte antiga, a operação fica só abstrata e a custódia não materializa. O mesmo portão vale para `player.jail` e `player.release`: com a ponte antiga, a pena do jogador corre sem confinamento (§7, Emenda 1).
- **ADR 0004:** ganha `R17_NO_LEGAL_BASIS`, a intenção `ARREST_ORDER` e a leitura de custódia no R04. A tabela de precedência põe o R17 logo depois do R12.
- **ADR 0007:** ganha a fonte `custody` em `citizen_activity` e os jobs `police_op`, `capture_resolve`, `custody_arrive`, `warrant_decide`, `custody_review`, `custody_release` e `custody_escape`.
- **F3-02 e F3-04:** a seleção de rebaixamento, `migrateIndividuals` e a emigração ganham a exclusão por custódia ativa (§6.2).
- **Atendimento do telefone (C3):** o `InboundRouter` ganha o motivo `recipient_in_custody` e a revisão das mensagens na soltura (§6.2).
- **Contrato v0.4 (futuro):** `npc.transport_prisoner` e `npc.dismount`, para a condução física e a dupla por viatura.
- **F3-08:** ganha a admissão em grupo, que reserva N vagas de uma vez com a mesma trava da região.
- **Fase 5:** o processo político (impeachment, cassação) consome os casos de `abuse_of_power` e `corruption`. A tabela de atos políticos recebe o `pressure_arrest`. O §7 (Emenda 1) dá ao F5 o afastamento com posse do vice e a regra E1 de elegibilidade.
