# Backlog priorizado

IDs iguais aos da planilha do roadmap. Status aqui é indicativo; a planilha é atualizada pela guardiã a cada merge.
Ordem = prioridade. "Lote" agrupa o que pode rodar em paralelo.

## Concluído
- F0-01..F0-04 auditoria; base Qbox escolhida.
- F1-01, F1-02 servidor FiveM + Qbox + MariaDB no ar.
- F1-04 repositório (este repo; raiz = server-data).

## Lote A — em paralelo agora

### A1 · engine: esqueleto, Postgres e migrações (F1-05, F1-06)
- `engine/` Node 24 + TypeScript ESM, Fastify, zod, pino, vitest, `pg`.
- `docker-compose.yml` na raiz com `postgres:16` e `redis:7` (portas só em 127.0.0.1); `.env.example`.
- Runner de migrações SQL versionadas (`engine/migrations/NNNN_*.sql`, tabela `schema_migrations`).
- Migração inicial: `citizens`, `households`, `household_members`, `occupations`, `accounts`, `ledger_transactions`, `ledger_entries`, `tasks`, `memories`, `world_events`, `bridge_commands`, `world_clock`.
- `GET /v1/health`; autenticação Bearer nas rotas `/v1/bridge/*`.
- Testes: migração aplica do zero e é reexecutável; health; 401 sem token.
- **Aceite:** `docker compose up -d && cd engine && npm ci && npm test` verde.

### A2 · lw_bridge: esqueleto e adaptadores de identidade/dinheiro (F1-12, F1-13 parte 1)
- `resources/[livingworld]/lw_bridge` (fxmanifest, Lua 5.4, ox_lib), convars do contrato, `lw_secrets.cfg.example`.
- Cliente HTTP do contrato: fila de eventos com retry/backoff, long-poll de comandos, envio de resultados, dedupe por `id`.
- Adaptadores (só exports públicos): identidade (`qbx_core` → `citizenid`, nome, telefone), dinheiro (`qbx_core` Player money / Renewed-Banking) com idempotência por KVP.
- Eventos `player.loaded`, `player.dropped`, `player.position` (throttle).
- Lógica pura em módulos testáveis com busted (rodando em Docker); `docs/lw_bridge-teste-manual.md`.
- **Aceite:** testes busted verdes; recurso sobe no servidor sem erro mesmo com o motor desligado.

## Lote B — depende de A1 (e A2 para B4)

- **B1** (F1-07, F1-08, F1-09) Ingestão `/v1/bridge/events` idempotente; fila/outbox de comandos com long-poll e resultados; Redis para filas/jobs; relógio virtual persistido (`LW_TIME_SCALE`) com ticks; snapshot/replay básico.
- **B2** (F1-10, F2-01) Domínio de cidadão (pessoa, residência, família, emprego, agenda, posição lógica, veículo próprio) + seed idempotente do **Carlos** e sua família; `GET /v1/bridge/npc-numbers`.
- **B3** (F1-11) Ledger de dupla entrada (centavos, soma zero, idempotency_key única, saldo derivado), conta `ext:qbox`; fluxo `money.charge_player`/`pay_player` conciliado com o resultado da ponte.
- **B4** (F1-13 parte 2, F2-06, F2-08) Ponte: mensagens npwd de/para número de NPC; orquestrador físico `npc.materialize`/`npc.dematerialize` sem teleporte visível (spawn fora da visão do jogador, culling), relatório de estados.

## Lote C — slice do Carlos

- **C1** (F2-03) Memória: fatos com fonte, importância, resumo; contexto do agente limitado ao que o NPC sabe.
- **C2** (F2-04, F2-12) Agente: `IntentParser` por regras (padrão/testes) + adaptador LLM opcional (Claude via env, orçamento de tokens). Saída = `Intent` zod (`PICKUP_PLAYER`, `DRIVE_TO`, `DECLINE`, `NEGOTIATE`, `SMALL_TALK`, `NOTIFY_CONTACT`).
- **C3** (F2-05, F2-11) Motor de tarefas: validador (disponibilidade, expediente, contrato vigente, um deslocamento ativo, veículo ok) → `tasks` + comandos; máquina de estados; tarefas encadeadas (avisar outro NPC).
  - ~~Pendência (C3, revisão do #28): **worker de turno**~~ — feito (feat/C3-turn-worker, migração 0025): fila reconstruível de `world_events`, turno fora da transação do evento, resposta numa 2ª transação (`decision:<id>:reply`), reprocesso de decisão sem resposta, ordem por NPC e `AgentService` com o adaptador LLM quando `LW_LLM_ENABLED=true` e há teto global. Texto original: Hoje o turno do agente roda na transação do evento e só com o parser por regras (o `AgentService` recusa outro parser; `LW_LLM_ENABLED` é ignorado com aviso). Antes de ligar o LLM: fila reconstruível a partir de `world_events` não processados, turno fora da transação do evento e **resposta numa 2ª transação idempotente** (`decision:<id>:reply`), mais o reprocesso de decisão sem resposta (ADR 0004 §4.1/§4.5, PER-04).
  - ~~Pendência (depois do C1, #24): memória `fact/shared_location`~~ — feito (fix/F2-05-pendencias-c3).
- **C4** (F2-02) Rotina fora de cena: agenda por tick, deslocamento abstrato com tempo de viagem coerente.
- **C5** (F2-10) Contratar/demitir pelo celular; salário pago pelo ledger no tick lento.
- **C6** (F2-09) Ponte: `npc.drive_to`/`npc.wait_for_player`, estacionar, detecção de stuck/carro destruído e recuperação.

## Lote D — fechamento do slice

- **D1** (F2-13) Testes do slice ponta a ponta (simulador de ponte em TS), incluindo reinício do motor, recusa sem tarefa, dinheiro sem duplicação, falhas físicas.
- **D2** (F1-14) Observabilidade: logs estruturados com `caused_by`, métricas básicas, replay de eventos.
- **D3** (F1-15) Painel admin mínimo (cidadãos, tarefas, eventos, ledger).
- **D4** (F1-03) Admin no jogo: documentação do `add_principal` (depende do identificador do usuário).
- **D5** (F2-07) Voz (STT/TTS) — opcional no MVP, depois de medir custo.

## Depois do slice
Fase 3 (F3-01..09), Fase 4 (F4-01..09), Fase 5 (F5-01..11), Fase 6 (F6-01..06), na ordem e dependências da planilha.

## Decisões de produto registradas

- **Um único jogador (decisão do usuário, 03/12/2026):** o servidor tem **só o usuário** como jogador online; todo o resto da sociedade são NPCs. Candidatos, adversários, sócios, deputados, juízes, policiais, alvos de prisão e eleitores são sempre NPCs. Nenhuma mecânica pode depender de outro jogador humano. Onde o código já fala em "jogadores" no plural (posição, relevância, privacidade), vale para N ≥ 1 sem exigir mais de um.

- **Fase 5, política (decisão do usuário, 03/12/2026):** o personagem do usuário começa o jogo **já como governador eleito**, no primeiro mandato. Nas eleições seguintes ele disputa normalmente e **pode perder**. Requisito do F5-01 (estrutura política) e do F5-03 (eleições).
  - **Estado:** governador (e vice). O mandato inicial do jogador é criado pelo seed como resultado de uma eleição fictícia já ocorrida, com histórico e votos, e não como cargo fixo.
  - **Regiões = municípios** (Los Santos, Sandy Shores, Paleto Bay; documento §10.1), cada um com **prefeito** e **câmara de vereadores**.
  - **Distritos/bairros** dentro dos municípios (base para zona eleitoral e opinião local).
  - **Assembleia estadual** com **deputados eleitos por região**.
  - O seed grava `demotion_locked_reason = office:<mandate_id>` em todo NPC com mandato (vice, prefeitos, vereadores, deputados) já na criação. Candidatos NPC em campanha não ficam travados.
  - Critério de aceite do F5-01: os votos da eleição fictícia do seed cabem no eleitorado das células de cada região.
  - Os titulares de cargo ficam protegidos contra rebaixamento (ver a pendência do PR #44 abaixo).
- **Fase 4, temperamento, relações e carma (decisão do usuário, 03/12/2026):** requisito do F4-05 (relações) e do F4-06 (reputação), e entra no ADR da Fase 4 que tratar deles.
  - **Temperamento:** cada NPC individualizado tem traços estáveis (por exemplo calmo, explosivo, rancoroso, leal, generoso), determinísticos a partir do seed e da promoção. Eles mudam a intensidade com que a raiva e o afeto sobem e a velocidade com que esfriam.
  - **Temperatura de relacionamento:** cada par de pessoas (NPC↔NPC e NPC↔jogador) tem um estado emocional com eixos como afeto/amor, amizade/confiança, raiva e ódio/rancor. Ele sobe ou desce com eventos com fonte (ajuda, favor, traição, dívida paga ou calote, agressão, promessa cumprida ou quebrada) e **esfria com o tempo virtual**, mais devagar em quem é rancoroso.
  - **Carma:** o acúmulo moral das ações de cada jogador e de cada NPC. Ninguém lê o carma de outro: ele só afeta como os outros tratam a pessoa (preços e favores, votos na Fase 5, tratamento pela justiça) **pela percepção**, ou seja, pelo que cada um testemunhou, ouviu contar ou leu em notícia. Um estranho que não sabe de nada trata a pessoa de forma neutra (ADR 0010 §7).
  - **Fala do jogador mexe no relacionamento:** quando o jogador xinga, elogia, ameaça, pede desculpa ou agradece a um NPC na conversa, a IA (ou o parser por regras, quando a IA está desligada) só **classifica** a mensagem num ato social tipado com intensidade (`insult`, `praise`, `threat`, `apology`, `thanks`...). Esse ato vira um evento com fonte (`caused_by` = a mensagem). O motor de regras aplica a variação na temperatura conforme o temperamento do NPC e o histórico do par. A IA nunca escreve o valor.
  - **Regras:** tudo é calculado por regras determinísticas a partir de eventos com fonte, com `caused_by`, idempotência e livro só de acréscimo, e é reconstruível por replay. A IA **só lê** esses valores para dar o tom da conversa e **nunca** os define. O NPC só usa o que ele sabe (privacidade do ADR 0004).
- **Referência de design da simulação política e econômica (decisão do usuário, 03/12/2026):** o motor das Fases 4–5 se inspira no *estilo* de simuladores geopolíticos de governo. Só as mecânicas genéricas servem de referência; nenhum nome, texto, dado ou arte de jogo existente entra no repo. Requisito dos ADRs da Fase 5 e do F4 no que tocar a economia.
  - **Indicadores macro** do estado e de cada município: PIB, desemprego, inflação, dívida pública, criminalidade, saúde e educação. São derivados por regras da população (coortes e individualizados) e do ledger.
  - **Aprovação do governante** segmentada por grupo social e por coorte (faixa, renda, região, ocupação). Alimenta as eleições (F5-03).
  - **Orçamento por pasta** (secretarias), com impostos e alíquotas ajustáveis. Toda receita e despesa passa pelo ledger de dupla entrada.
  - **Leis e decretos com efeito defasado** nos indicadores, com a curva de efeito definida por regras e versionada.
  - **Atores coletivos:** partidos, sindicatos e grupos de pressão, cada um com interesses e reação a medidas.
  - **Secretarias** com titulares NPC nomeados (com a trava `office:` contra rebaixamento).
  - **Crises e eventos aleatórios** determinísticos por semente (PRNG com carry, como no F3-03).
  - **Painel/app de governo** no jogo, pelo qual o governador (o usuário) opera orçamento, impostos, leis e nomeações. Toda ação vira um comando validado pelo motor, e a IA só propõe ou explica.
- **Fases 4–5, governo jogável (decisão do usuário, 03/12/2026):** a experiência de governar deve ser viva, como um simulador de governo num mundo real e melhorado com IA. Requisito do F5 (e do F4 na economia).
  - **Painéis de governo** no jogo (app/tablet do governador): economia (impostos, alíquotas, orçamento por secretaria, investimentos, indicadores com histórico), leis, nomeações e agenda. Cada ação vira um comando validado pelo motor e lançado no ledger quando mexe em dinheiro.
  - **Projetos de lei com tramitação na assembleia:** o projeto é apresentado (pelo governador, por deputados NPC ou por bancadas), passa por comissão, emendas e votação em plenário, e depois por sanção ou veto, com prazos no tempo virtual. Se aprovado, os efeitos entram com defasagem nos indicadores.
  - **Voto dos deputados NPC** calculado por regras a partir de:
    - partido e orientação da bancada;
    - interesses e base eleitoral da região;
    - temperatura de relacionamento com o governador e com quem fez lobby;
    - carma e reputação percebida;
    - pressão de grupos e sindicatos;
    - opinião dos eleitores dele.

    A IA só explica o voto ou dá o tom da fala; ela nunca decide o voto.
  - **Lobby e negociação política por conversa:** o jogador conversa com políticos NPC (telefone ou presencial) para pedir apoio, oferecer cargo, emenda ou apoio em troca de voto, ou pressionar. A IA classifica a fala em atos políticos tipados (`ask_support`, `offer_appointment`, `offer_amendment`, `threat`, `promise`...). As regras avaliam se o NPC aceita, conforme interesses, relacionamento e temperamento, e registram o acordo como **compromisso rastreável**: promessa cumprida ou quebrada mexe no relacionamento e no carma.
  - **Corrupção e investigação:** ofertas ilegais (propina) são atos possíveis, mas deixam rastro no ledger e em eventos, e podem ser descobertas (documento §10). Nenhum atalho fora das regras.
- **Fase 5, ordem de prisão executada no mundo (decisão do usuário, 03/12/2026):** uma prisão é cumprida de fato por NPCs policiais. Viaturas vão até o alvo, procuram, abordam, perseguem se ele fugir, prendem e levam à delegacia ou prisão. Usa a mesma base física do Carlos: `npc.materialize`, `npc.drive_to`, spawn fora da visão, stuck e recuperação, e encadeamento por resultado.
  - **Base legal obrigatória:** o governador não prende ninguém diretamente. A ordem só vira tarefa policial com mandado judicial (juiz NPC decide por regras e provas) ou com flagrante registrado. O validador recusa uma ordem sem base (`no_legal_basis`).
  - **Abuso de poder:** se o governador pressionar a polícia a prender sem base, a pressão é um ato político possível, mas gera escândalo, custo de aprovação e carma, e pode virar investigação ou impeachment (documento §10).
  - **Alvo fora de cena:** os alvos são NPCs. Se o alvo não está materializado perto do jogador, a captura é resolvida pela simulação abstrata, com chance por regras conforme esconderijo, ajuda de terceiros e recursos da polícia, e o resultado é registrado do mesmo jeito. Se o jogador está por perto ou quer acompanhar, a prisão acontece fisicamente, com abordagem, fuga ou perseguição e condução.
  - **Resultado sempre rastreável:** mandado, tarefa, tentativas, prisão ou fuga são eventos com `caused_by`, e a custódia entra no estado do cidadão.
  - **Implementação do ADR 0009 por etapas (§13):**
    - **Etapa 1 (F5-06, PR da branch `feat/F5-06-justica-etapa1`):** migração 0026 só com a base legal (`justice_rules`, `incidents`, `perceptions`, `legal_cases`, `case_evidence`, `warrants`, `flagrante_records`, `places.kind` com a lista inteira) e o módulo `engine/src/domain/justice`: ocorrência, percepção com memória com fonte, notícia do crime (caso, evidência, flagrante), denúncia do jogador conferida pela posição, pedido e decisão do mandado por regra com replay, e a base legal da ordem de prisão (`R17_NO_LEGAL_BASIS`, `target_is_player`), com os testes 1–6 e 8. O `pressure_arrest` (teste 7: ato tipado, teto diário, chave idempotente, carma e memória no delegado) já existe desde o ADR 0010 (#68).
    - **Pendências da etapa 1 que ficaram para a etapa 2:** a intenção `ARREST_ORDER` no parser e no Validator do turno (telefone com o delegado, precedência do R17 logo depois do R12) e no app de governo; os jobs `warrant_decide` (o corpo é `decideWarrant`) e o pedido automático do mandado pela camada A da instituição; o status `expired` gravado por tick (a base legal já ignora mandado vencido); a regra de denúncia da testemunha (temperamento, medo, relação com o autor) e o sorteio com semente das testemunhas na cena abstrata; a reação do delegado ao `pressure_arrest` (guarda, conta ou procura base) e o vazamento para a imprensa/MP; ocupações policiais por código (hoje pela lista fechada de títulos do #68). A denúncia do jogador só identifica o apontado com posição GRAVADA dele perto do lugar e da hora (`player.position` ou `npc.entity.state`; revisão do #78): a presença lógica da camada A (posição em hora virtual no histórico) ainda não conta e entra junto com a etapa 2. `flagrante_records.status` (`open` → `used`) ganha `updated_at` e a transição por função de serviço quando a operação o consumir (etapa 2).
    - **Etapa 2:** migração nova (número a reservar) com operação, captura e custódia (`police_operations` e membros, `target_sightings`, `capture_attempts`, `custody_slots`, `custody`, `custody_arrests`, `prison_visits`, tipos policiais em `tasks_movement_types`); captura e condução abstratas, custódia, rotina, soltura, fuga, telefone do preso e exclusão do rebaixamento e da migração (testes 14–15, 20–21 e 24–28).
    - **Etapas 3–5:** contrato v0.3 e operação física (testes 9–13, 11a, 16–19a); presença na penitenciária e visita (22–23); privacidade do painel, `/metrics` e logs dos eventos `justice.*` e da operação (29–31).
- **Fase 5, custódia persistente com visita (decisão do usuário, 03/12/2026; ADR 0009 §6):** o preso fica em custódia como estado persistente do cidadão, num lugar real (delegacia na triagem, depois a penitenciária), com rotina prisional da camada A (cela, refeitório, pátio, oficina).
  - **Visita:** o jogador pode visitar o preso. O preso materializa num **ponto de entrada escondido** dentro da prisão e anda até a cela, o pátio ou a sala de visita. O raio que dispara a materialização fica antes da linha de visão do jogador, então ele nunca vê um preso surgir.
  - **Captura abstrata também termina na cela:** o preso preso fora de cena ocupa uma vaga real na penitenciária, como o preso pela cena física.
  - **Condução até a delegacia abstrata no MVP:** com o jogador vendo, o policial algema e leva o preso a pé até a viatura; a viatura sai e os dois desaparecem fora da visão, sem NPC passageiro. A custódia começa na chegada abstrata, contando a viagem. A condução física (`npc.transport_prisoner`) fica para a v0.4.
  - **Telefone:** mensagens para o preso ficam sem resposta durante a custódia; depois da soltura, ele responde o que ainda fizer sentido.
- **Fase 5, governador condenado (decisão do usuário, 03/12/2026; ADR 0009 §7, Emenda 1):** o governador condenado vai preso e cumpre uma pena curta "estilo RP": alguns minutos reais na cela, com timer, enquanto o mundo segue no ritmo normal. A conversão da pena em minutos é determinística, com piso e teto configuráveis.
  - **Cargo (padrão revisável pelo usuário):** com o trânsito em julgado, o governador é afastado e o vice assume até o fim do mandato. O jogador pode disputar a próxima eleição.
  - **Nunca inelegível:** nenhuma condenação, ficha, impeachment ou cassação bloqueia a candidatura do jogador (regra E1).
  - **Tarefa F5, pena do jogador:** custódia do jogador com timer persistente, `player.jail`/`player.release` na ponte, afastamento com posse do vice e regra E1, com os testes 32–36 do ADR 0009.
  - **Futuro:** pular a pena inteira com a simulação avançando pelo tempo da pena. Precisa de um avanço rápido da simulação, ainda sem desenho.
- **Fases 4–5, efeitos visíveis da simulação na cidade (decisão do usuário, 03/12/2026; ADR 0012):** as decisões do governador e as políticas públicas devem aparecer **diretamente na cidade**, por exemplo o aumento da população aumentando o trânsito. O usuário pediu exemplos de efeitos e reações do mundo e **que não vire um monstro**: o MVP tem no máximo 6 efeitos.
  - **MVP (6 efeitos):** trânsito e pedestres (população e emprego); polícia e criminalidade de rua (gasto em segurança, crime, saúde); lojas abertas ou fechadas (comércio e impostos); obras (gasto em infraestrutura); protesto físico com cartazes num ponto fixo (aprovação baixa); limpeza e lixo (gasto estadual em infraestrutura; municípios não têm tesouro no MVP, então subir imposto não limpa a cidade).
  - **Toda política do ADR 0011 tem efeito visível**, com atraso em dias virtuais e suavização para não oscilar. Exemplo: imposto de consumo sobe → comércio cai → lojas fecham em 14 dias → menos pedestres no comércio → protesto 3 dias depois de uma pesquisa semanal de aprovação abaixo de −20.
  - **Mão única:** o efeito físico só apresenta; nunca muda o estado da simulação. O teto de NPCs físicos do F3-08 manda sobre qualquer multiplicador, e o comando `world.ambient` (contrato v0.6, depois da v0.5 do ADR 0011) leva só agregados por região, nunca nome ou posição de cidadão.
  - **Crime só na rua (escolha consciente do MVP):** o jogador verá traficantes em cenário que a simulação não tem; é só apresentação, até existir crime macro.
  - **Tarefas:**
    - **VIS-01 (motor):** `AmbientPresenter` com indicadores de apresentação, atraso, suavização e histerese por região e 3 faixas horárias (`night`, `peak`, `day`); pedido (`size_desired`, determinístico) separado do enviado (`size_sent`, operacional); tabelas `ambient_*`; seed das referências e do catálogo de pontos; `world.ambient` com portão `< 0.6`; testes AMB-01..10 do ADR 0012. Depende do F5-01/F5-02 (ADR 0011) para os indicadores fiscais e a pesquisa; sem eles, só população, emprego e comércio.
    - **VIS-02a (contrato e ponte):** `world.ambient` v0.6 em `docs/CONTRACT.md`; `lw_bridge` aplica densidade pelo export `qbx_density:SetDensity`, cenários, viaturas paradas trancadas e props de obra e de lixo, **sem ped criado pela ponte** e sem tocar no F3-08; restaura o padrão no stop e no desligamento; testes busted AMB-B1..B4 e B6..B8.
    - **VIS-02b (ponte), depois de um spike de portas:** catálogo de lojas com porta conferida no jogo e sem as portas do `ox_doorlock` (ou só pelo export dele); nunca tranca com jogador perto ou dentro; figurantes do protesto e operários com state bag `lw_ambient` reaplicado pelo dono OneSync; testes AMB-B5, B9 e B10.
    - **VIS-03 (motor, junto com o VIS-02b):** primeira implementação da `PhysicalAmbient` do F3-08 com figurantes (`occupant_id` texto sem cast para uuid, fora do `withActiveMovement`, release que reduz o `size_sent` sem `npc.dematerialize`, menor prioridade, vagas reservadas); teste AMB-11.
    - **VIS-04 (calibração):** 8 semanas simuladas com o seed antes de ligar `LW_AMBIENT_ENABLED`; teste manual em jogo dos 6 efeitos.

- **Fase 5, vida do governador em ondas (decisão do usuário, 03/12/2026):** além do cargo, o jogador vive a vida pessoal de um governador. Para o projeto não virar um monstro, a entrega vai em ondas, e cada onda reaproveita o que já existe: relações e carma (ADR 0010), economia e ledger (ADR 0008), percepção (ADR 0004) e governo (ADR 0011, em revisão no #73; estas ondas dependem dele entrar no `main`).
  - **Onda 1, rotina de governo:**
    - **Equipe pessoal:** motorista, seguranças e secretários NPC, com lealdade e temperamento. Motorista e seguranças são cargos do estado, pagos por transferência do tesouro. Secretários pessoais são contratados pelo próprio jogador, pela folha do C5. Nenhum desses pagamentos cria dinheiro. Um secretário maltratado pode vazar informação para a imprensa, por percepção e com fonte.
    - **Agenda de reuniões por conversa:** deputados, prefeitos, sindicatos e empresários, usando o turno do agente e o lobby do ADR 0011.
    - **Agenda pública:** inaugurar obra, visitar bairro e enfrentar protesto ao vivo. Esses eventos se ligam aos efeitos visíveis das políticas (F5-18, ADR futuro, ainda sem número).
  - **Onda 2, vida pessoal e dinheiro:**
    - **Família:** cônjuge e filhos NPC, com relacionamento conjugal (par do ADR 0010) e a possibilidade de caso extraconjugal. O caso tem risco de descoberta, com efeito no casamento, na imprensa e na aprovação. O conteúdo é só relacional, sem cenas explícitas.
    - **Finanças pessoais do jogador:** patrimônio separado do tesouro do estado. De onde vem cada fluxo:
      - o salário de governador é uma transferência do tesouro;
      - o retorno de investimento (empresas, imóveis e aplicações) vem só de contrapartes da economia simulada, por regras, e pode haver perda;
      - o desvio é uma transferência do tesouro com marca ilícita;
      - nenhum desses fluxos cria dinheiro, e qualquer família de emissão nova exige ADR próprio (ADR 0008 §2.1).

      Pendência do ADR da Onda 2: hoje o dinheiro do jogador vive no Qbox e só aparece no ledger como `ext:qbox`. É preciso decidir se o patrimônio ganha uma conta do jogador no ledger ou continua só como espelho do Qbox.
    - **Corrupção ligada às finanças pessoais:** desvio, propina e lavagem deixam rastro no ledger (`caused_by`). O sistema nunca abre caso sozinho lendo o ledger. A investigação só nasce quando alguém percebe e denuncia (um secretário, o cônjuge, a imprensa, um auditor), ou quando uma investigação já aberta encontra o rastro, conforme o ADR 0009 §3.2 e a percepção do ADR 0004, e o processo pode chegar à pena curta da Emenda 1. A elegibilidade nunca é bloqueada (E1).
  - **Depois:** campanha completa (comícios, debate, alianças), crises com prazo e atentados.

- **Fases 4–5, agressão autônoma de NPC e imersão (decisão do usuário, 03/12/2026; ADR 0013):** o usuário é o único jogador, e todo o resto é NPC. Diretriz: **manter simples no MVP**.
  - **Imersão:** os NPCs nunca sabem que são NPCs nem que estão numa simulação. Prompts e personas falam do mundo como real, e todo texto que sai da IA para o mundo passa pelo `ImmersionGuard`, um filtro determinístico de meta-referências (NPC, jogo, simulação, servidor, IA). Se reprovar, entra o template.
  - **Agressão:** o NPC pode partir para a violência pela raiva, pelo rancor e pelo temperamento do ADR 0010. Quem decide são regras determinísticas (`AggressionRules`): relação, temperamento, testemunhas, polícia por perto, arma disponível e medo da punição, numa escada de um degrau por vez (ameaça verbal, empurrão, briga, arma branca, arma de fogo). A IA só dá a fala e classifica o insulto (#68). A ponte executa com natives de combate pelo contrato v0.7.
  - **Limites:** desligado por padrão; cooldown por NPC e por par; teto de 2 cenas com contato por dia virtual (1 contra o jogador); uma cena ativa por vez; carência depois de login, soltura e hospital; intervalo mínimo de 20 min reais entre cenas com contato contra o jogador; um sorteio por degrau e por cena; briga com freio em HP absoluto (para com a vida ≤ queda + 30), e só 3% sem freio, com teto de uma cena letal por semana virtual. O NPC só agride a pé, nunca dirigindo nem durante uma carona com o jogador.
  - **Consequências:** sem contato físico não há crime. Com contato, a cena vira incidente do ADR 0009, com testemunhas por linha de visão, denúncia, flagrante ou mandado, prisão e custódia com visita. Há efeitos no par, no carma e na reputação conhecida (ADR 0010).
  - **Morte do jogador:** usa o fluxo do Qbox (last stand, hospital, respawn) só escutando eventos e state bags. A queda é um episódio (de `ALIVE` ao próximo `ALIVE`), e a gravidade vem da conduta do agressor: briga sem freio ou arma que derrubou é tentativa de homicídio; o resto é agressão. O hospital avisa a polícia sem identificar o autor. O jogador mantém a vida e o cargo, sem morte permanente. A conta do hospital é uma só, a taxa que o `qbx_ambulancejob` já cobra. O motor não cobra de novo e paga a indenização do agressor condenado pelo ledger, da conta do domicílio dele, limitada ao saldo, sem dinheiro novo.
  - **Decisão pendente do usuário:** o `qbx_ambulancejob` apaga o inventário no respawn (`wipeInvOnRespawn = true`). Mudar isso é editar um recurso de terceiros (ADR 0013 §13).
  - **Tarefas:**
    - **AGR-01 (motor), imersão:** `ImmersionGuard` e léxico, 5ª checagem do `ReplyGuard`, prompts e personas do mundo, resposta a pergunta meta; testes IMM-01..08. Sem dependência.
    - **AGR-02 (motor), regra da briga:** `AggressionRules`, gatilhos, job `agr_eval`, tarefa `CONFRONT`, limites, degraus D1–D3 contra o jogador, novos `kind` no CHECK de `activity_jobs`; testes AGR-T01..T09, T15..T18, T21 e T22. Migração: próxima livre na hora. Pode vir antes da 0026, com `Pol` só de policial cidadão e `Rec = 0`.
    - **AGR-03 (contrato e ponte):** v0.7 (`npc.confront`, `npc.combat`, `player.health_state`), state bag `lw:combat`, escuta do `qbx_medical`; testes AGR-TB1..TB8. A v0.7 implementa a v0.3 a v0.6, então vem depois das partes de ponte do ADR 0009, do governo (v0.5) e do VIS-02a (v0.6).
    - **AGR-04 (motor), prisão do agressor e morte do jogador:** episódio de queda, incidente, percepções, denúncia do jogador e do hospital, efeitos no par e no carma, indenização pelo domicílio; testes AGR-T10..T14, T19 e T20. Depende da 0026 e da etapa 1 do ADR 0009 (em desenvolvimento) e das etapas 2 e 3; a visita do AGR-T10 depende da etapa 4.
    - **Pendência:** agressão do jogador a NPC fora de cena (evento `npc.damaged` e incidente com o jogador como autor), pelo princípio 6.
    - **AGR-05 (calibração):** 8 semanas simuladas e teste em jogo antes de `LW_AGR_ENABLED=true`.
    - **Depois:** AGR-06 arma branca; AGR-07 ataque a policial e desarme só pela regra `R-AGR-DISARM`, com chance de 3%; AGR-08 arma de fogo; AGR-09 NPC contra NPC fora de cena.

## Pendências registradas

- **Consequências da morte de NPC (F3-03, revisão do #45; documento §6.2):** hoje a morte só muda o status e o livro demográfico, encerra os contratos (`death`) e cancela as cobranças ainda não entregues. Ficam pendentes:
  - **Herança:** contas, saldo e veículo do falecido.
  - ~~**Vaga de emprego** e **saída do domicílio**~~: feitos na parte 1 (migração 0024: `job_vacancies`, `business_successions`, `household_members.left_reason`). Falta preencher a vaga (hoje fica `open`) e resolver a sucessão (`pending`) junto com a herança.
  - **Sucessão de cargo** (Fase 5): quando houver mandatos.
  - ~~**Entrada no domicílio em hora virtual (`joined_virtual_at`, follow-up do F4-01; revisão do #66):**~~ **Feito na 0032** (feat/F4-01-entrada-virtual): entrada e saída virtuais na filiação da economia, com teste de troca de domicílio no meio da recuperação. Texto original: a 0030 trouxe `household_members.left_virtual_at`, mas a entrada (`joined_at`) segue em hora real. Sem a entrada virtual, a filiação ao domicílio numa semana W (folha semanal do #58) só fica certa pela metade: conta quem saiu depois de W, mas não exclui quem entrou depois. Saídas antigas sem hora virtual (`left_at IS NOT NULL AND left_virtual_at IS NULL`: migração interna anterior à 0030, morto fora do livro) contam como "saiu, hora desconhecida".

- **Relações (F4-05, revisão do #71):**
  - **Efeito de dívida no par + REL-30:** a dívida do ADR 0008 (0023) é com fornecedor abstrato e não grava no par. Quando houver credor cidadão (ou o par devedor → credor fizer sentido), gravar `debt_paid`/`defaulted` no par com a chave `ledger:<causa>:rel:<s>:<o>` já usada pelo `pay`, e destravar o REL-30 (hoje `it.skip`).
  - **Meta de 5 ms do p95 (REL-14) não verificada:** no Docker Desktop do Windows a diferença medida foi 7,95 ms (~1,5 ms por ida e volta ao Postgres). Ações: (1) medir `LW_PERF_ASSERT=1 npx vitest run test/relations-perf.test.ts` num host Linux com o Postgres local; (2) reduzir as consultas por ato (juntar trava e leitura do par, janela de repetição e teto numa consulta só).
- **Economia em `activity_jobs` (F4-01, revisão do #58):** a passada da economia roda num worker próprio (`EconomyWorker`, só com `LW_ECON_ENABLED`), com pré-checagem sem trava antes de travar os membros. Levar para `activity_jobs` (ADR 0007) pede um job por domicílio, o que muda o CHECK de tipos e o despacho por cidadão da 0022. Fazer junto com a calibração, antes de ligar a economia no servidor.
- **Calibração da economia (F4-01, #58):** antes de ligar `LW_ECON_ENABLED`, calibrar salários abstratos, preços e a faixa da E5 (no ECO-12, a maioria das dívidas fica aberta e a faixa precisou ser alargada) e decidir uma renda mínima.
- **Custo do tick rápido da viagem abstrata (PR #30, revisão):** hoje cada PICKUP em viagem grava uma linha em `citizen_position_log` por tick rápido (re-ancora a origem) numa transação que segura tarefa e cidadão; ~13 ms por tarefa. Otimizar quando houver muitos NPCs em viagem: calcular o ponto por interpolação sem gravar e só escrever na aproximação/chegada; carregar tarefas, cidadãos e últimas posições em lote.
- **Emenda do ADR 0006 §7.3 (PR #44):** a re-promoção só tenta a célula atual do cidadão e a célula em que ele foi agregado; não tenta as vizinhas (mesma região, faixa e sexo), que exigiriam ajustar a ocupação com um evento `status_change` no mesmo COMMIT. Se as duas estiverem vazias, a promoção falha com `no_cohort_member` e alerta `population.promotion_failed` (acompanhar). Implementar as vizinhas quando o alerta aparecer na prática e atualizar o §7.3.
- ~~**Titulares de cargo não podem ser rebaixados (Fase 5, PR #44):**~~ **Feito no F5-01 parte 1** (migração 0033): `recomputeOfficeLock` grava e limpa a trava `office:` (nunca sobrescreve `custody:` nem `slice_protagonist`), e o rebaixamento recusa quem tem mandato `pending`, `active` ou `on_leave` lendo `mandates` (trava `office_mandate`), mesmo com a coluna nula. Texto original: quando a Fase 5 criar mandatos (F5), o serviço de cargos grava `demotion_locked_reason` (ex.: `office:<mandate_id>`) no titular na posse e limpa no fim do mandato. Sem isso, um titular sem memória recente vira candidato ao rebaixamento do tick 30 dias depois da posse.
- **Governo jogável, partes seguintes do ADR 0011 (F5-01/F5-02):** a parte 1 (feat/F5-01-governo-p1, migração 0033) entregou o núcleo do estado: partidos, cargos, mandatos, câmaras agregadas, seed da eleição fictícia (jogador como governador eleito, vinculado no primeiro `player.loaded`; assembleia 5 × 5 × 5 por D'Hondt; aprovação inicial positiva), `fiscal_params`, o job `gov_treasury` (`gov:cohort_tax:` e `gov:spend:`), E1 e E5 ampliadas e a E6, e `recomputeOfficeLock`, tudo atrás de `LW_GOV_ENABLED=false`. Falta:
  - **Projetos de lei, votação e lobby (§4):** `bills`, `bill_events`, `bill_votes`; a função `S` em inteiros (SQL e TypeScript); sessão, sanção, veto e sanção tácita; os 2 projetos da oposição do seed (`seed:gov:bill:<n>`); os fatos `bill()`/`office()` do ADR 0010, o `verifyVote` real, o prazo do `appoint` contado do fechamento da votação e a causa nova de `cancelled`; decreto (`budget.decree`, limite contra a última lei vigente). Testes GOV-05 (governador NPC sanciona/veta), GOV-07..10, GOV-21 (decreto) e GOV-22.
  - **Painel e contrato v0.5 (§5):** `/governo` no `lw_bridge`, `gov.action`/`gov.panel`, `gov_actions`, portão de versão, `citizenid` do servidor e limites de taxa. Testes GOV-02 (painel `not_governor`), GOV-06, GOV-11, GOV-12, GOV-19.
  - **Nomeações e sucessão (§3.3, §3.4, §4.4):** `office.appoint`/`office.dismiss`, posse adiada (`gov_appointment`, `deferrals`), licença e suplência pela `party_lists` (apto, custódia pulada, devolução ao topo), presidência que passa adiante, linha de sucessão do estado e prefeito interino. Testes GOV-04 e GOV-05 completos, GOV-20 (suplente em custódia), GOV-22.
  - **Retenção dos impostos no domicílio (§6.3):** `gov:tax:income:` logo depois de cada `econ:wage:` e `gov:tax:consumption:` por fora no fechamento semanal (ADR 0008), com a semana de origem na chave; a E6 ganha os dois verificadores contra `econ:wage:`/`econ:expense:` (hoje qualquer linha `gov:tax:` faz a E6 falhar com `tax_unsupported`) e o reabrir da E6 pelo salário em atraso. A E5 já tem o termo dos impostos. Testes GOV-13 e o resto do GOV-14.
  - **Opinião semanal (§7):** o job da pesquisa por município × faixa (a parte 1 grava só a semana 0 do seed; as funções `opinionFiscalMilli`/`approvalOf` já existem) e o termo `O` do voto; o resultado da eleição como fato `public:` das coortes; `districts`.
  - **ADR 0009:** a soltura da custódia chama `recomputeOfficeLock` depois de limpar `custody:` (a função já existe e não sobrescreve `custody:`).
  - **Eleições (F5-03, §8):** voto por coorte, regra E1 (GOV-18).
  - **Gasto em semana sem receita (decisão do guardião na revisão do #80):** a regra da parte 1 "semana sem receita não lança `gov:spend:`" vale só para a semana inicial do tesouro. Se uma lei zerar as alíquotas, o gasto continua o fixado por lei e o tesouro pode ficar negativo (dívida pública). A parte 2 ajusta isso junto com as leis: `spendFor` no `closeTreasuryWeek` e na E6 deixa de zerar o gasto fora da semana inicial.
  - **Notas da implementação da parte 1:** (1), (2) e (4) foram aceitos pelo guardião e estão na Emenda 1 do ADR 0011, com o seed condicionado à flag e o início do tesouro na semana seguinte ao seed. (1) o job do tesouro roda num worker próprio (`GovTreasuryWorker`, como o `EconomyWorker`, só com `LW_GOV_ENABLED` e `LW_ECON_ENABLED`), não como job enfileirado pelo tick lento, e a causa dos lançamentos é `tick:gov:<semana>` em vez de `tick:slow:<N>` (determinística na recuperação, como `tick:econ:<semana>`); (2) a E6 grava em `gov_treasury_checks (week, seq)` (permite rodar de novo a E6 de uma semana) e alerta `gov.treasury_check_failed`, em vez de `economy_checks`; (3) o termo de impostos da E5 soma os impostos de todas as contas de NPC: o emitido e o absorvido já somam as congeladas, e a parte congelada cancela com o Δcongelado (com só as ativas, a E5 não fecharia quando uma conta congela); (4) prefeitos eleitos pela maioria simples do voto executivo do município (a tabela do governador), câmaras por D'Hondt sobre o legislativo; (5) Paleto Bay nasce com 150 pessoas nas coortes (`PALETO_BAY_POPULATION`), fora da meta de 1.000 do MVP, com 15 residências, ponto de chegada, aluguel próprio na tabela de preços (mais barato que Los Santos), entrada em `REGIONS` (admin da população, rebaixamento, gerador) e teto de densidade próprio ao norte de y = 5500 (`regionOfFor`, só quando a região existe em `regions`); (6) chapas derrotadas e voto legislativo têm `candidate_ref = party:<code>`; (7) o ocupante de cargo ganha uma ocupação com o título do cargo e salário 0 (o tesouro ainda não paga servidores) e mantém o emprego da coorte.
- **Imersão: expressões que ainda caem como meta (AGR-01, revisão do #81):** "você é um personagem, cara" (elogio) segue reprovado no `ImmersionGuard` e vira deflect na entrada; é falso positivo aceito no MVP (custa um template). Se incomodar, exigir contexto (ex.: só com "?") ou tirar `personagem` do padrão `you_are_entity`. O mesmo vale para `isso é um jogo` dito como figura de linguagem. Os padrões são revisáveis por PR, com teste (ADR 0013 §3.3).
