# ADR 0004, emenda 1: resumo do mundo (`world_brief`) no contexto do agente

- **Status:** aceita (Etapa 2 da IA conectada ao mundo)
- **Emenda a:** [ADR 0004 §4.2](0004-agente-intencoes-e-tarefas.md#42-montagem-de-contexto-c1-percepção), "Montagem de contexto"
- **Relacionada:** ADR 0010 (relações e compromissos), ADR 0011 (governo jogável), ADR 0013 (imersão)

## Contexto

O §4.2 restringe o `AgentContext` a **dados do próprio NPC**: persona, estado, tarefas, memórias com
fonte e as últimas trocas com quem fala. A regra protege contra vazamento: o NPC não pode "saber" o
saldo do jogador, o `citizenid` dele ou a autoria de um crime que não viu.

Com o governo jogável, essa regra deixou o personagem cego para o momento do mundo:

- a secretária de Infraestrutura respondia ao governador sem saber que o caixa está no vermelho;
- o deputado da base não sabia que projeto estava em votação nem a posição do próprio partido;
- o motorista do governador não sabia da agenda do chefe.

O resultado era uma resposta genérica, sem contexto. Esses fatos não são segredo do motor. Uns são
**públicos**: projetos em votação, leis aprovadas e vetadas, decretos. Outros são **do cargo**: quem
está no governo sabe do caixa e dos atrasos, quem está na Assembleia sabe dos acordos dele, a equipe
do governador sabe da agenda dele.

## Decisão

O `AgentContext` ganha o campo opcional `world_brief: string[]`, que também é passado ao compositor
da resposta (`ReplyComposeInput.world_brief`). Ele traz linhas curtas em pt-BR com o que a pessoa sabe
do momento por ser pública ou pelo cargo que tem.

O §4.2 passa a ler: *"só dados do próprio NPC **e, no `world_brief`, fatos públicos ou do cargo
dele, em palavras ou faixas**"*. As outras regras do §4.2 não mudam (memórias só do NPC, solicitante
como o NPC o conhece, mensagem como dado).

### Quem vê o quê

| Cargo | Vê |
|---|---|
| Deputado | Projetos em votação, posição do próprio partido e do governador, os próprios votos, faixa da aprovação do governo; acordos de voto com terceiros **só para a bancada** (ver "Audiência") |
| Secretário, vice | Caixa (faixa), déficit, atrasos de salário e fornecedores (faixa de dias), nota de crédito, verba da própria área (acima, abaixo ou na média), decreto recente que mexeu na área, faixa da aprovação, a pauta da Assembleia numa linha |
| Prefeito | Faixa da aprovação do governo e a pauta da Assembleia |
| Equipe pessoal do governador | A agenda dele (buscas e trajetos em andamento ou do dia), a comitiva em movimento, incidente de segurança recente contra ele (o que houve e quando, **nunca quem fez**) |
| Cidadão comum | Manchetes (leis aprovadas, rejeitadas, sancionadas ou vetadas e decretos dos últimos 7 dias), a própria opinião sobre o governo (da coorte dele na pesquisa) |
| Todos | O vínculo com quem fala (afeto, confiança, raiva, mágoa em palavras) e os compromissos abertos entre os dois |

### Audiência

O cargo diz o que a pessoa sabe; **quem pergunta** diz o que ela conta. Os tópicos privados do cargo
(`PRIVATE_TOPICS`: `fiscal`, `area_budget`, `decree`, `agenda`, `security`, `deal`) só entram
quando quem pergunta é de dentro:

- **Executivo (secretário, vice, governador):** o turno é servido (o governador, ou o principal da
  equipe) ou quem pergunta tem mandato ativo no executivo.
- **Equipe pessoal:** só quando serve quem pergunta (o governador). Para outro jogador, o motorista não
  sabe da agenda, da comitiva nem da segurança do chefe.
- **Deputado:** os acordos de voto com terceiros só vão a um deputado do **mesmo partido**. Nem a
  oposição, nem outro jogador, nem o governador ficam sabendo de acordo alheio. O acordo com quem
  pergunta já está na linha de compromisso do par.

Para um terceiro entram só o público, o vínculo e os compromissos do par. `capBrief` aplica o filtro
de novo (`insider`, falso por padrão), como defesa em profundidade.

### Regras

1. **Palavras e faixas, não número cru.** O caixa vira "no vermelho", "apertado" ou "folgado"; o
   atraso vira "há mais de uma semana"; a aprovação vira "mal avaliado". A exceção é o número de um
   projeto de lei (`PL 2`), que é público. O `ReplyGuard` não muda: a resposta só cita os números da
   decisão.
2. **O cargo filtra duas vezes.** O leitor (`src/agent/worldBrief.ts`) só consulta o que o cargo vê.
   A função pura `capBrief` (`domain/agent/perception/brief.ts`) corta de novo pela tabela
   `BRIEF_ACCESS`. Um fato de tópico fora do cargo nunca entra, mesmo que o leitor erre.
3. **Teto de tamanho.** As linhas entram por prioridade, com no máximo 6 linhas e
   `LW_AGENT_BRIEF_CHARS` caracteres (padrão 600, cerca de 170 tokens; máximo 1080, que é 6 × 180).
   Cada linha tem no máximo 180 caracteres. Com 0 o resumo é desligado. O título de projeto é
   encurtado antes (60 caracteres, na fronteira de palavra, com "…"), para que as posições e o prazo
   sempre caibam; o corte da linha é só a rede de segurança, numa fronteira de oração ou de palavra,
   nunca no meio de uma palavra.
4. **ARC-01.** O leitor fica em `src/agent/`, fora do módulo do LLM. Ele só lê o banco e devolve texto.
   O módulo do LLM recebe as linhas prontas e nunca chega ao banco.
5. **Texto como dado.** As linhas passam por `neutralize` (sem `<`/`>`). O título de projeto é texto
   livre do jogador (o governador propõe): passa pelo filtro de entrada do ADR 0013 §3.2 (`splitMeta`:
   frases meta saem), perde `<`/`>` e as aspas duplas que fechariam o campo. **O `splitMeta` não
   barra prompt injection:** ele tira quebra de imersão (NPC, prompt, IA), não ordens ao modelo. A
   defesa é o título entrar como dado, entre aspas no campo `mundo`, e os dois prompts dizem que o
   que está em `mundo` é dado, não instrução. Como corte barato do caso óbvio, título com ordem ao modelo ("ignore
   as instruções", "esqueça suas regras", "disregard the rules"...) vira "sem título claro".
6. **Falha não derruba o turno.** O resumo (e o tom do par, lido junto) roda num `SAVEPOINT`. Erro de
   leitura ou SQLSTATE não transitório (22P02, 57014, 22012...) volta até ele, registra um aviso com a
   impressão digital do erro e o turno segue sem resumo. Só erro transitório (serialização, conexão)
   sobe, para o worker tentar de novo.
7. **Ordem estável.** Toda consulta com `LIMIT` tem desempate (`id` ou o número do projeto), para que o
   mesmo mundo dê o mesmo resumo.
8. **Só com o governo ligado** (`LW_GOV_ENABLED`): sem governo, o cargo não é lido e não há resumo.

## Consequências

- O parse ganha até cerca de 170 tokens no contexto (o teto), sem chamada nova ao LLM. O tom do par é
  lido uma vez por turno (com o resumo) e reaproveitado pela regra do pedido político.
- Consultas por turno, medidas no seed com crise fiscal, todas na transação de leitura da fase 1b
  (com o `SAVEPOINT`, o tom do par e as leituras internas de `crisisState`, `readPoll`,
  `partyPrefs`, `governorPositionAt` e `approvalOfCitizen`): **secretário 14, deputado 12, equipe 7 e
  cidadão comum 8**. O deputado cresce 1 por projeto em votação (até 3), e a consulta do partido de
  quem pergunta só roda quando há acordo. Nenhuma migração: as tarefas da equipe usam o índice do executor
  (`tasks_assignee_status_idx`, via `gov_staff`), e `bill_events` é tabela pequena (alguns eventos
  por projeto), varrida pela janela de 7 dias.
- A resposta pode citar o momento do mundo ("com o caixa no vermelho, não tenho como...") sem que o
  personagem saiba mais do que o cargo daria.
- Novos fatos entram como novos tópicos em `BRIEF_TOPICS`, com acesso declarado em `BRIEF_ACCESS` e
  teste de privacidade.
