# ADR 0016: Imprensa: matérias do mundo e app de Notícias (F5-09)

- **Status:** proposto
- **Data:** 2026-12-05
- **Relaciona:** ADR 0009 (justiça), ADR 0010 §7.2 e §7.3 (fato público e notícia), ADR 0011 §7 (`fatos_publicos` na pesquisa), ADR 0015 (diretor político), #111 (a repórter que pede declaração)

## 1. Contexto

Hoje a imprensa só pede declaração: a repórter Lívia Prado, do Diário de San Andreas, manda SMS ao governador depois de um fato do governo (#111). Ninguém publica nada. O ADR 0011 §7 deixou o termo `fatos_publicos` da pesquisa em 0 "até o ADR de imprensa". O ADR 0010 §7.3 diz que sem testemunha ou rastro público não há notícia.

Este ADR cria a primeira fatia do jornalismo:
- matérias geradas de fatos que já estão gravados;
- um feed lido pela ponte;
- uma tela de Notícias no jogo;
- o termo `fatos_publicos` da pesquisa, só para fato público.

## 2. Decisão

### 2.1 Nada é inventado

- **Fonte obrigatória.** Toda matéria nasce de uma linha que já existe no banco e a cita:
  - `source_kind`: o tipo da fonte;
  - `source_ref`: o id da linha (projeto e status, evento do decreto, contingenciamento, nota de crédito, título, conta a pagar, caso ou prisão);
  - `fact_key = <source_kind>:<source_ref>`: único por veículo.
- **Sem fonte, sem matéria.**
- **Texto por template**, sem LLM nesta fatia. Só usa campos públicos da fonte:
  - número e título do projeto;
  - áreas e percentuais;
  - nota de crédito e perspectiva;
  - valor do título e da conta atrasada;
  - crime e região;
  - nome só de figura pública (titular de mandato ativo).
- **Proibido:** número inventado, opinião atribuída a pessoa real, citação. O autor de uma ocorrência é a verdade privada do motor (ADR 0009 §3) e nunca aparece. O caso aberto diz o crime e a região, sem suspeito. A prisão diz quem foi preso só se for figura pública; senão, "um suspeito".

### 2.2 Fontes desta fatia, e por que cada uma é pública

| `source_kind` | Fonte | Por que é pública |
|---|---|---|
| `bill` | `bill_events` com `passed`, `enacted` ou `vetoed` (fora do seed) | votação e sanção são atos públicos |
| `decree` | `fiscal_params` com `caused_by = decree:<evento>` | decreto sai no diário oficial |
| `freeze` | `gov_budget_freezes` (só os que mudam alguma área) | decreto de contingenciamento |
| `crisis` | `gov_fiscal_crisis` (o estado quebrou), `gov_credit_ratings` (nota nova), `gov_bonds` (título emitido) e `gov_payables` de folha vencida há 8 dias ou mais e ainda aberta | nota, título e atraso de salário são públicos |
| `case` | `legal_cases` aberto | a polícia registrou (rastro público, ADR 0010 §7.3) |
| `arrest` | `custody_arrests` | prisão registrada na delegacia |

- **Mais tarde:** vazamento (`POL_LEAK`) e segredo da traição entram quando a DIR-02/03 chegarem à main, com a linha do ato (`political_acts`) como fonte.
- **Fora desta fatia:** ocorrência sem caso. Ela é a verdade privada e não tem rastro.

### 2.3 Veículos e linha editorial

Três veículos fixos no código, com a mesma lista no CHECK:

| Código | Nome | Linha | Cobre |
|---|---|---|---|
| `diario` | Diário de San Andreas | `neutral` (factual) | tudo |
| `mirante` | O Mirante de Los Santos | `governista` | governo (`bill`, `decree`, `freeze`, `crisis`) |
| `voz` | Voz de Blaine | `oposicao` | governo (`bill`, `decree`, `freeze`, `crisis`) |

- **O tom vem da linha.** Cada template tem manchete e abertura por linha:
  - a governista enquadra o ato do governo a favor ("responsabilidade fiscal");
  - a oposição enquadra contra ("corte na Saúde");
  - a neutra só relata.
- **O corpo é o mesmo nas três:** os fatos da fonte.
- **`tone`** é gravado na matéria (`favorable`, `neutral` ou `critical`) e sai das duas coisas juntas: a linha e o sentido do fato. Por exemplo, a governista noticia o rebaixamento da nota com tom `neutral`, não `favorable`.

### 2.4 Ritmo e teto

- **Tick rápido** (`press:feed`), com a advisory `press:feed`. A cada passada, publica no máximo uma matéria: o fato mais antigo e o primeiro veículo que ainda não o publicou.
- **Janela:** só fatos das últimas `PRESS_WINDOW_H` = 48 horas virtuais. Ligar a imprensa não noticia o passado. Um fato que sai da janela sem ser publicado fica sem matéria.
- **Teto:** no máximo `LW_PRESS_MAX_PER_HOUR` matérias (padrão 6) por hora **real**, somando os três veículos. A conta usa `published_at`, a hora real da gravação.
- **Idempotente:** `UNIQUE (outlet, fact_key)` com `ON CONFLICT DO NOTHING`. Rodar de novo não duplica.

### 2.5 Efeito na aprovação: só fato público, e sem contar duas vezes

- **Público por construção.** Toda fonte do §2.2 já é pública; matéria de coisa escondida não existe. A matéria só leva efeito quando o fato já estava público na hora em que foi publicada.
- **Só o que a pesquisa ainda não conta.** A fórmula do ADR 0011 §7 já conta:
  - imposto e gasto (termo fiscal);
  - contingenciamento (`crisis_freeze`);
  - folha atrasada (`crisis_penalty`).

  Uma matéria sobre esses fatos tem `approval_pts = 0`, porque contar de novo seria dobrar o efeito.
- **Nesta fatia, só um fato leva efeito: a prisão do governador.** É uma prisão (`arrest`) cujo preso é o titular do mandato de governador na hora da matéria:
  - crime grave (`graveCrimes` da justiça): −5 pontos;
  - qualquer outro crime: −3 pontos;
  - em todas as regiões e faixas.

  Esta é a regra do `fatos_publicos` para a figura pública do ADR 0010 §7.2, em pontos da pesquisa e não em `moral_weight × LW_REP_MEMORY_SCALE`. A escala do ADR 0010 daria dezenas de pontos por crime, e a pesquisa vai de −100 a 100.
- **Efeito por fato, não por veículo.** Só a primeira matéria do fato leva `approval_pts`; as outras gravam 0.
- **`opinion_week`** é a semana ISO da hora virtual da publicação.
- **Na pesquisa:** o fechamento semanal (hoje `approvalPenalty`, o único escritor semanal de `opinion_snapshots`) soma às células o `fatos_publicos` das matérias com `from_week < opinion_week ≤ semana` e grava `public_facts` em `inputs`.
- **Fora da crise** não há pesquisa semanal. O termo fica guardado nas matérias e entra na próxima pesquisa que rodar, sem perder nada. Uma pesquisa semanal fora da crise é outra fatia.

### 2.6 Feed e tela

- **Motor:** `GET /v1/bridge/news?limit=&before=` (token da ponte). Devolve as matérias mais novas primeiro:
  - `id`, veículo e nome do veículo, linha, `tone`, manchete, corpo, tipo, região;
  - hora virtual da publicação;
  - a fonte (`source_kind`, `source_ref`).
- **Paginação:** `before` é o `id` da última matéria recebida. A ordem é `(published_virtual, seq)` decrescente (`seq` é a ordem de publicação), e `limit` vai até 30.
- **Ponte:**
  - `/noticias` (tecla configurável) pede o feed ao servidor;
  - o servidor busca no motor e manda ao cliente uma lista saneada (`modules/news/feed.lua`, lógica pura);
  - o cliente desenha na NUI do próprio `lw_bridge`, num `news.js` separado do painel do governo, com outra raiz e outras mensagens (`lw_news:*`);
  - não usa o npwd, que é de terceiros.
- **Portão:**
  - no motor, `LW_PRESS_FEED_ENABLED=false` por padrão e a capacidade `press_feed` em `LW_BRIDGE_CAPABILITIES`;
  - sem a flag, nem o gerador nem a rota existem;
  - com a flag e sem a capacidade, o gerador roda (as matérias e o efeito são do mundo), mas a rota não existe e o boot grava `press.feed_unsupported`;
  - a flag exige `LW_GOV_ENABLED`;
  - na ponte, `setr lw_press_feed_enabled 1`.

### 2.7 Banco (migração 0063)

- **`press_articles`**, só acréscimo (`lw_gov_append_only`, da 0033):
  - `outlet`, `source_kind`, `source_ref` e `fact_key`, com `UNIQUE (outlet, fact_key)`;
  - `headline` (≤ 140), `body` (≤ 700), `tone`, `region_code` (nulo = o estado);
  - `event_virtual`, `published_virtual` e `published_at` (real);
  - `approval_pts` (−10..10; diferente de 0 só com `opinion_week`), `opinion_week`, `caused_by`.
- **Índices:**
  - `(published_virtual DESC, seq DESC)` para o feed;
  - `published_at` para o teto;
  - `opinion_week` parcial (onde `approval_pts <> 0`) para a pesquisa.
- Não mexe em CHECK de ninguém e não insere NPC.

## 3. Consequências

- O mundo passa a ter memória pública legível: o jogador vê no jogo o que o motor fez.
- O efeito na aprovação nasce estreito: só a prisão do governador. Outras figuras e o vazamento ganham efeito quando houver fonte para eles, cada um com a sua regra de não contar duas vezes.
- O LLM pode reescrever o texto depois (outra fatia). O template continua sendo a reserva e a fonte da verdade dos números.

## 4. Testes (resumo)

- **Unitários de template:**
  - cada tipo e cada linha;
  - nenhum texto sai sem fonte;
  - nenhum nome de quem não é figura pública.
- **Integração no banco:**
  - um fato vira uma matéria por veículo, na ordem;
  - o teto por hora real;
  - a janela de 48 h;
  - idempotência;
  - a prisão do governador leva o efeito uma vez, as outras matérias levam 0;
  - a pesquisa da crise soma `public_facts` uma vez só.
- **Rota:**
  - sem a flag ou sem a capacidade, 404;
  - com as duas, o feed paginado;
  - sem o token, 401.
- **Ponte (busted):** o saneamento do feed (texto seguro, limites, campos faltando) e o modelo da tela.
