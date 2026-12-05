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
| Deputado | Projetos em votação, posição do próprio partido e do governador, os próprios votos, acordos de voto abertos, faixa da aprovação do governo |
| Secretário, vice | Caixa (faixa), déficit, atrasos de salário e fornecedores (faixa de dias), nota de crédito, verba da própria área (acima, abaixo ou na média), decreto recente que mexeu na área, faixa da aprovação, projetos em votação |
| Equipe pessoal do governador | A agenda dele (buscas e trajetos em andamento ou do dia), a comitiva em movimento, incidente de segurança recente contra ele (o que houve e quando, **nunca quem fez**) |
| Cidadão comum | Manchetes (leis aprovadas, rejeitadas, sancionadas ou vetadas e decretos dos últimos 7 dias), a própria opinião sobre o governo (da coorte dele na pesquisa) |
| Todos | O vínculo com quem fala (afeto, confiança, raiva, mágoa em palavras) e os compromissos abertos entre os dois |

### Regras

1. **Palavras e faixas, não número cru.** O caixa vira "no vermelho", "apertado" ou "folgado"; o
   atraso vira "há mais de uma semana"; a aprovação vira "mal avaliado". A exceção é o número de um
   projeto de lei (`PL 2`), que é público. O `ReplyGuard` não muda: a resposta só cita os números da
   decisão.
2. **O cargo filtra duas vezes.** O leitor (`src/agent/worldBrief.ts`) só consulta o que o cargo vê.
   A função pura `capBrief` (`domain/agent/perception/brief.ts`) corta de novo pela tabela
   `BRIEF_ACCESS`. Um fato de tópico fora do cargo nunca entra, mesmo que o leitor erre.
3. **Teto de tamanho.** As linhas entram por prioridade, com no máximo 6 linhas e
   `LW_AGENT_BRIEF_CHARS` caracteres (padrão 600, cerca de 170 tokens). Cada linha tem no máximo 180
   caracteres. Com 0 o resumo é desligado.
4. **ARC-01.** O leitor fica em `src/agent/`, fora do módulo do LLM. Ele só lê o banco e devolve texto.
   O módulo do LLM recebe as linhas prontas e nunca chega ao banco.
5. **Texto como dado.** As linhas passam por `neutralize` (sem `<`/`>`). Os títulos de projeto vêm de
   tabela própria, mas o prompt os trata como dado.
6. **Só com o governo ligado** (`LW_GOV_ENABLED`): sem governo, o cargo não é lido e não há resumo.

## Consequências

- O parse ganha até cerca de 170 tokens no contexto (o teto) e de 3 a 8 consultas indexadas por turno,
  sem chamada nova ao LLM.
- A resposta pode citar o momento do mundo ("com o caixa no vermelho, não tenho como...") sem que o
  personagem saiba mais do que o cargo daria.
- Novos fatos entram como novos tópicos em `BRIEF_TOPICS`, com acesso declarado em `BRIEF_ACCESS` e
  teste de privacidade.
