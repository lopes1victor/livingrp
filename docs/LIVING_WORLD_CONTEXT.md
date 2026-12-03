# LIVING WORLD — Contexto Mestre do Projeto

> **Documento de visão, escopo funcional e arquitetura conceitual**  
> Projeto: sociedade virtual autônoma com IA dentro de GTA V / FiveM  
> Base existente: **FiveM com vRP / Creative Network**  
> Data da consolidação: **02/12/2026**  
> Estado: **ideação e planejamento; não há alegação de que os sistemas de IA descritos já estejam implementados**

---

## 1. Resumo executivo

**Living World** é o nome de trabalho para um projeto que transforma uma cidade pronta de GTA V/FiveM em uma **segunda realidade persistente**, com elementos de *The Sims*, GTA RP, simulação econômica, política, social e agentes de inteligência artificial.

A ideia não é criar NPCs que apenas respondem perguntas em um chat. É criar **cidadãos simulados que vivem**, com identidade, casa, família, profissão, renda, patrimônio, memórias, relações, necessidades, objetivos e capacidade de agir autonomamente no mundo.

O jogador pode escolher como viver: cidadão comum, trabalhador, empresário, político, policial, jornalista, advogado, criminoso etc. Pode contratar funcionários, ligar para eles, dirigir, governar, abrir empresas, enriquecer, se corromper, ser investigado, sofrer impeachment, perder o cargo, sofrer ameaças ou ataques e reconstruir sua vida. Não haverá garantia de sucesso ou imunidade por ser jogador.

**Princípio central:** o mundo não existe em função do jogador. A sociedade continua evoluindo, inclusive na ausência de jogadores online. Toda interação relevante produz consequências persistentes.

### Formulação curta da proposta

> Um GTA V com uma sociedade artificial viva: 10% dos habitantes individualizados e autônomos, 90% representados demograficamente, todos afetando uma economia, política e história compartilhadas.

---

## 2. Origem e decisões tomadas na conversa

### Confirmado pelo idealizador

1. **Já existe uma base de cidade pronta em FiveM.**
2. A base utiliza **vRP / Creative Network**.
3. O objetivo vai além do roleplay tradicional: busca uma **simulação de vida profundamente expandida por IA**.
4. NPCs devem ter **vida própria** e poder afetar o jogador sem eventos roteirizados.
5. O jogador deve poder **contratar motorista e funcionários**, comunicar-se por telefone, pedir serviços e acompanhar sua execução física.
6. A vida **política** é central: prefeitos regionais, deputados, governador, eleições, oposição, corrupção, propina, investigações e impeachment.
7. A vida **financeira** deve ser ativa: emprego, salário, contas, negócios, patrimônio, contratos, compra de bens, ganhos e perdas.
8. O mundo deve contemplar **criminalidade, risco, reconhecimento do jogador por NPCs, tentativas de sequestro ou homicídio**, investigação e consequências — sempre como mecânicas ficcionais do jogo.
9. A sociedade completa em alta fidelidade foi considerada grande demais; a direção escolhida é **aproximadamente 10% da população individualizada e ativa**, com o restante simulado de forma agregada.
10. A população precisa evoluir por **natalidade, mortalidade e migração**, inclusive deslocamentos entre regiões.

### Propostas apresentadas, ainda sujeitas a validação

- Nome de trabalho **Living World**.
- Implementar o cérebro da sociedade **fora do FiveM**, integrado por uma ponte Lua.
- Usar Node.js/TypeScript, PostgreSQL, Redis/filas e serviços de IA.
- Começar por um **bairro e um fluxo completo de vida** antes da política em grande escala.
- Simular **1.000 habitantes no MVP**, dos quais 100 individualizados, e manter poucos NPCs físicos simultaneamente.
- Adotar níveis dinâmicos de processamento para que NPCs possam ser detalhados quando relevantes e resumidos quando distantes.
- Usar calendários virtuais configuráveis, possivelmente acelerados durante testes.

As propostas acima **não são requisitos irrevogáveis**. A arquitetura final depende de inspeção dos recursos, scripts, banco de dados e licença da base Creative instalada.

---

## 3. Visão de experiência: uma vida realmente simulada

O jogador deve ter liberdade para agir dentro de um mundo com pessoas que também agem.

### 3.1 Exemplo: a vida de um governador

- O personagem acorda em sua residência, onde existem familiares, empregados, compromissos e despesas.
- Um motorista particular pode estar esperando, mas também pode estar atrasado, ocupado, doente, com problemas pessoais ou ter pedido demissão.
- O chefe de segurança informa possíveis protestos contra o governo.
- O jogador pode ir ao trabalho com escolta, sair sozinho, mudar planos ou circular incógnito.
- Um cidadão que conheça sua aparência por notícias ou experiências anteriores **pode reconhecê-lo**.
- Esse cidadão pode pedir uma foto, insultá-lo, filmar, comentar com conhecidos, ajudar ou, dependendo das circunstâncias e das regras de simulação, participar de uma situação criminosa.
- Se ocorrer um crime, testemunhas podem reagir, polícia pode investigar, imprensa pode noticiar, aliados podem se afastar e a situação política pode mudar.
- Nada disso deve acontecer automaticamente apenas porque o personagem deixou de usar escolta.

### 3.2 Exemplo: o motorista Carlos

1. Carlos é um cidadão persistente: tem casa, renda, família, histórico e necessidades.
2. O jogador liga de dentro do jogo: “Carlos, terminei a reunião; vem me buscar na prefeitura.”
3. Carlos pode atender ou não, conforme seu contexto; a IA compreende a solicitação.
4. Se aceitar, ele recebe a tarefa, vai até seu veículo e dirige até o local.
5. Próximo ao jogador, Carlos é representado por um ped visível, dirigindo um veículo real no GTA.
6. Ao chegar, pode ligar ou mandar mensagem, aguardar, receber novas instruções e conduzir o jogador.
7. O jogador pode pedir: “Vamos para casa e avisa minha esposa que estou chegando.”
8. A segunda ação é encadeada: seguir rota, contatar outro NPC, atualizar compromissos e registrar a interação.
9. Depois do expediente, Carlos volta para sua vida pessoal. Se for demitido, perde salário, busca emprego e altera sua economia familiar.

**Requisito-chave:** Carlos não pode ser um “serviço” que nasce na garagem quando solicitado. É um indivíduo que, quando disponível, presta um serviço.

### 3.3 Exemplo: um acontecimento emergente

- Uma empresa fecha e demite funcionários.
- Um trabalhador perde renda e enfrenta dívidas.
- Ele conversa sobre o desemprego com amigos e familiares.
- Parte dos cidadãos culpa o prefeito, organiza uma manifestação ou muda de voto.
- Um candidato oportunista explora o assunto; a imprensa repercute.
- O governo responde com políticas que afetam emprego, orçamento e popularidade.

O sistema deve gerar encadeamentos plausíveis, sem atribuir toda mudança a um prompt isolado.

---

## 4. Princípios de design

1. **Persistência:** pessoas, relações, eventos, contas e propriedades permanecem entre sessões.
2. **Autonomia:** NPCs podem definir ou mudar objetivos próprios dentro de restrições.
3. **Causalidade:** decisões alteram estados verificáveis; a IA não inventa resultados já concretizados.
4. **Conhecimento limitado:** ninguém sabe automaticamente tudo. NPCs percebem, lembram, ouvem rumores e podem estar errados.
5. **Consequências:** decisões têm custos, riscos, oportunidades e repercussões.
6. **Mesmas regras fundamentais:** jogadores e NPCs convivem na mesma economia, política e sistema jurídico, sem necessariamente terem interfaces idênticas.
7. **Mundo contínuo:** o servidor de simulação avança mesmo quando o jogador está offline.
8. **Escala sustentável:** simulação estatística e lógica determinística para tarefas rotineiras; IA generativa sob demanda.
9. **Separação de responsabilidades:** GTA/FiveM representa o mundo físico; o motor próprio mantém sua realidade social.
10. **Não roteirização rígida:** criar condições e regras, não scripts específicos para cada história.
11. **Auditabilidade:** transações e mudanças importantes devem ser reproduzíveis, rastreáveis e testáveis.
12. **Segurança e governança:** conteúdo, crime e corrupção são simulações ficcionais sujeitas a regras, limites e moderação do servidor.

---

## 5. Modelo populacional: 10% ativos, 90% estatísticos

### 5.1 Definição

**População total** = cidadãos individualizados + população agregada.

- **10% individualizados (ativos):** possuem `citizen_id`, identidade estável, residência, profissão, família, vínculos sociais, patrimônio, memórias, decisões e histórico.
- **90% agregados:** representados por coortes demográficas e econômicas — região, idade, renda, escolaridade, emprego, composição familiar e outras variáveis relevantes. Afetam demanda, produção, voto e estatísticas, sem exigir um agente generativo individual para cada pessoa.
- **Ativo não significa renderizado:** um NPC pode viver no servidor de simulação sem estar fisicamente criado no GTA.

### 5.2 Exemplo de escala

| Cenário | População total | Individualizados (10%) | Estatísticos (90%) |
|---|---:|---:|---:|
| MVP inicial | 1.000 | 100 | 900 |
| Exemplo intermediário | 10.000 | 1.000 | 9.000 |

**Nota:** 10% é uma meta de projeto, não um limite rígido por minuto ou uma promessa de capacidade validada.

### 5.3 Camadas de atividade dentro dos 10%

Mesmo os individualizados não precisam gastar a mesma capacidade computacional a todo momento.

- **Camada A — Simulação de baixo custo:** rotina, sono, despesas, trabalho, deslocamentos abstratos e estados familiares via regras/agenda.
- **Camada B — Planejamento periódico:** decisões mais complexas com modelos de IA e contexto persistente; tarefas com janelas de minutos ou horas virtuais.
- **Camada C — Interação ativa:** linguagem natural, voz, percepção e atuação física quando próximos ou relevantes para jogadores/eventos.

NPCs são **promovidos ou rebaixados dinamicamente** entre camadas de processamento; não perdem identidade e memória com isso.

### 5.4 Promoção de população estatística a cidadão individual

Um cidadão genérico pode ser individualizado ao interagir de forma importante com o jogador, se tornar personagem político, familiar, funcionário, criminoso relevante, testemunha ou protagonista de acontecimento.

Essa operação deve preservar coerência dos agregados: ao criar um cidadão individual, ele é subtraído da respectiva coorte estatística; ao agregá-lo novamente, seu histórico importante continua guardado.

**Não apagar personagens com histórias relevantes para forçar a proporção de 10%.**

### 5.5 População física simultânea

No MVP, a sugestão é **10–20 NPCs físicos ativos** dentro das áreas relevantes para jogadores, sujeita a testes de desempenho. É possível que a cidade apresente pedestres de ambientação não individualizados pela base normal do jogo; não devem ser confundidos com cidadãos persistentes.

---

## 6. Demografia: nascimentos, mortes, envelhecimento e migrações

O **Population Engine** deve fazer a sociedade evoluir ao longo do tempo.

### 6.1 Natalidade

- Famílias e indivíduos podem decidir ter filhos conforme regras e probabilidades condicionadas a circunstâncias e preferências simuladas.
- Nascimento cria novo cidadão ou aumenta a coorte etária correspondente, sem duplicar contagens.
- Crianças são vinculadas a responsáveis, família, endereço, necessidades e serviços públicos.
- Envelhecimento acompanha calendário virtual; etapas escolares, entrada no mercado de trabalho e vida adulta são modeladas.

### 6.2 Mortalidade

- Mortalidade natural por faixa etária/condições da simulação.
- Mortes por eventos físicos, como acidentes ou crimes, podem produzir registros civis e jurídicos.
- Mudanças decorrentes: herança, vagas de emprego, mudanças familiares, sucessão de negócios ou cargos públicos.
- Evitar eventos extremos arbitrários e inconsistentes com o perfil populacional.

### 6.3 Migração

- **Imigração:** moradores de fora chegam por emprego, segurança, relações ou oportunidades.
- **Emigração:** cidadãos podem deixar a cidade por custos, desemprego, violência ou preferências.
- **Migração interna:** Sandy Shores → Los Santos, Los Santos → Paleto Bay etc.
- Mudanças afetam moradia, trabalho, consumo, impostos, serviços e eleitorado.
- Individualizados migrantes transportam vínculos, bens e histórico, de acordo com as regras do jogo.

### 6.4 Fórmula de evolução

```text
População_final = População_inicial
               + Nascimentos
               + Imigração
               - Óbitos
               - Emigração
```

Migração **entre** regiões altera os totais locais, mas não a população geral do estado.

### 6.5 Exemplo puramente ilustrativo

- População inicial: 10.000
- Nascimentos: +140
- Imigrantes: +210
- Óbitos: -85
- Emigrantes: -115
- População final: **10.150** (+1,5%)

Esses números demonstram a mecânica; **não** representam projeções realistas ou taxas calibradas.

### 6.6 Tempo virtual

- Relógio e calendário virtuais, com velocidade configurável.
- Proposta discutida: em testes, **1 ano virtual a cada 30 dias reais** como possibilidade, não decisão fechada.
- A velocidade precisa compatibilizar gravidez, infância, mandatos, carreira, finanças e permanência dos jogadores.
- O sistema precisa lidar com reconexões, períodos sem jogadores e eventuais pausas/manutenções.

---

## 7. NPCs como indivíduos

### 7.1 Identidade

- Identificação persistente e nome.
- Idade, residência, trabalho, atributos, traços de personalidade, preferências, valores e objetivos.
- Estado social, familiar, econômico, político e jurídico.
- Rotina, agenda e localização física/abstrata.

### 7.2 Necessidades, motivações e autonomia

- Alimentação, descanso, moradia, renda, saúde, proteção, relacionamentos e aspirações.
- Capacidade de aceitar/recusar pedidos, negociar, mudar de profissão, pedir demissão e iniciar atividades.
- Decisões condicionadas por habilidades, recursos, oportunidades, riscos, leis e ambiente.
- Evitar NPCs onipotentes ou capazes de agir em locais sem acesso/meios.

### 7.3 Relações sociais

- Família, casamento, filhos, amizades, conflitos, reputação e alianças.
- Rede social estruturada (`relacionamento`, `intensidade`, `confiança`, `histórico`).
- Informações circulam por relações, notícias, telefone e observação, não por acesso universal ao banco.

### 7.4 Memória

- Memórias episódicas: eventos e conversas relevantes.
- Conhecimento factual: o que sabe, a fonte, quando soube e a confiabilidade.
- Compromissos e objetivos pendentes.
- Resumos de longo prazo, sem perder eventos críticos.
- Lembranças podem influenciar decisões futuras, como votar em alguém, aceitar um emprego ou desconfiar de um político.

### 7.5 Percepção e reconhecimento

- NPCs podem reconhecer jogadores/personagens apenas quando possuem informação plausível (contato anterior, foto, televisão/noticiário, relato de terceiros etc.).
- Informação pode ser incompleta, desatualizada ou falsa.
- O sistema não deve usar a identidade interna do jogador para simular conhecimento que o NPC não teria.

---

## 8. Sistema de comunicação e smartphone

O telefone é uma **ferramenta operacional da sociedade**, não só uma interface estética.

### Aplicativos imaginados

- **Ligações:** voz com jogadores e NPCs.
- **Mensagens:** conversas, pedidos, avisos e negociações.
- **Contatos:** números conhecidos; acesso condicionado a relação ou descoberta.
- **Localização/mapa:** endereços, compartilhamento de localização e rotas.
- **Banco:** saldo, transações, pagamentos e transferências.
- **Agenda:** compromissos pessoais e profissionais.
- **Notícias:** acontecimentos e cobertura da imprensa.
- **Empresas:** contratos, funcionários e operações.
- **Câmera:** registros e provas fictícias de acontecimentos.

### Fluxo: ligação para motorista

```text
Jogador liga
  → serviço verifica número, situação e disponibilidade de Carlos
  → NPC recebe a chamada, decide atender
  → reconhecimento de fala transcreve áudio do jogador
  → agente interpreta pedido e contexto
  → motor de tarefas valida condições e disponibilidade
  → NPC aceita/recusa/negocia
  → tarefa persistida: BUSCAR_JOGADOR
  → motor físico executa deslocamento quando necessário
  → mensagens/ligação informam andamento
  → jogador entra no veículo; rota é executada
  → conclusão altera agenda, recursos e histórico
```

### Requisitos

- O NPC pode **ligar espontaneamente** para jogador ou outros NPCs.
- Chamadas perdidas, ocupado, sem resposta e reagendamento.
- Voz natural é desejável; texto pode servir de fallback e facilitar MVP.
- Transcrição, IA, voz sintetizada e controle do FiveM devem ser componentes separados.
- Evitar assumir que sistema de telefone da Creative já expõe APIs: inspecionar os scripts instalados.

---

## 9. Vida econômica e financeira

A economia deve ter **contabilidade e causalidade**, não números inventados por diálogos de IA.

### Pessoa física

- Salário, emprego, despesas, impostos, consumo, dívidas, empréstimos, investimentos e patrimônio.
- Contas bancárias, aluguel, financiamento, compra/venda de bens.
- Capacidade de desemprego, endividamento, mudança de moradia e falência pessoal conforme regras.

### Empresas

- Abertura, capital, sócios, empregados, folha, fornecedores, estoque, faturamento, impostos, custos e lucro/prejuízo.
- Contratos privados, contratos com o governo, licitações, obras e prestação de serviços.
- Mercado de trabalho com vagas, salário, contratação, demissão e escassez de mão de obra.
- Empresa pode prosperar, fechar, gerar desemprego ou ampliar migração.

### Governo e economia

- Arrecadação, orçamento, gastos, serviços públicos, dívida, subsídios e infraestrutura.
- Políticas tributárias e investimentos alteram indicadores e incentivos econômicos.
- A relação entre política e economia deve ser modelada por regras/parâmetros e incerteza, não por resultados fixos.

### Integridade financeira

- **Livro-razão transacional** com débito/crédito, origem, destino e justificativa.
- Nenhuma LLM executa crédito/debito diretamente; ela propõe uma ação que passa por validação.
- Considerar o vRP como autoridade sobre a economia existente dos jogadores, integrando com o livro-razão dos NPCs de forma reconciliável.
- Transações idempotentes, locks, auditoria e prevenção de duplicação.

---

## 10. Política: democracia simulada com consequências

### 10.1 Estrutura institucional fictícia proposta

**Estado de San Andreas** (exemplo ficcional):

- Governador, vice, secretários e governo estadual.
- Assembleia Legislativa e deputados.
- Municípios/regiões: **Los Santos, Sandy Shores, Paleto Bay**, com prefeito e vereadores.
- Judiciário, Ministério Público, polícia, imprensa e sociedade civil modelados como instituições separadas.

A estrutura é uma **adaptação de dinâmica política ao universo GTA**; regras constitucionais e jurisdicionais precisariam ser definidas especificamente para o servidor.

### 10.2 Carreira política

- Jogadores e NPCs podem fundar/participar de partidos, se candidatar, negociar apoio, fazer campanhas e disputar eleições.
- Votos e popularidade dependem das condições de vida, reputação, informação disponível, propostas e grupos sociais.
- Mandatos, coalizões, oposição, projetos de lei, votações e decisões administrativas.
- Políticas geram impactos demográficos, econômicos e sociais.

### 10.3 Corrupção e favorecimento

- Um governador/prefeito pode, dentro das regras ficcionais, favorecer negócios em contratos ou licitações.
- Empresários NPCs ou jogadores podem oferecer propina como **mecânica narrativa do jogo**.
- O jogador pode recusar, aceitar, denunciar, negociar ou se afastar.
- Uma vantagem ilícita pode gerar efeitos patrimoniais, riscos legais e exposição política.
- Auditorias, jornalistas, testemunhas e opositores podem levantar indícios; investigação não é automática nem arbitrária.
- O objetivo é simular **incentivos, risco, responsabilização e consequências**, não ensinar corrupção no mundo real.

### 10.4 Impeachment, cassação e perda de poder

- Parlamentares podem iniciar pedidos se as regras e fatos do universo justificarem.
- Processo com apresentação de evidências, direito de defesa, quórum, etapas e votação.
- Deputados NPCs consideram valores, informações, interesses políticos e seus eleitores, respeitando restrições institucionais.
- Possíveis consequências: perda do cargo, sucessão pelo vice, processos judiciais e mudança de alianças.
- A influência pessoal, as relações e o patrimônio do ex-governante podem persistir após o mandato.

### 10.5 Exemplo de cadeia causal

```text
Governador reduz impostos
  → orçamento público muda
  → empresas e moradores reavaliam decisões
  → contratações/despesas/serviços podem mudar
  → opinião pública e imprensa reagem
  → apoio parlamentar muda
  → próximo ciclo eleitoral é afetado
```

Resultados variam com economia, distribuição regional, confiança, informação e política em vigor.

---

## 11. Criminalidade, justiça e segurança

### Eventos possíveis dentro da simulação ficcional

- Furtos, roubos, disputas, golpes do universo do jogo, ameaças, sequestro, tentativa de homicídio e homicídio.
- Reconhecimento de autoridade ou figura pública pode influenciar o risco, **sem disparar crime automaticamente**.
- Contratação de seguranças, escolta, motoristas e proteção pessoal.
- População pode testemunhar, socorrer, filmar, denunciar, fugir ou ignorar.

### Motor de justiça

- Ocorrência → testemunhas → evidências → registro → investigação → eventual acusação → defesa → decisão/consequência.
- Policiais, advogados, jornalistas, promotores e magistrados podem ser jogadores ou NPCs, conforme design.
- Crimes devem ocorrer por **ações físicas válidas**, não por uma IA declarando que cometeu algo.
- Limites de moderação, proteção contra griefing e regras claras para violência e consequências de morte/lesão.

---

## 12. Camada física no GTA V

GTA/FiveM deve mostrar **apenas as partes do mundo que precisam existir fisicamente naquele momento**.

### Responsabilidades

- Spawn e despawn coerentes de peds e veículos.
- Presença em casas, escritórios, lojas, ruas e locais de eventos.
- Locomoção, entrar/sair do veículo, dirigir, estacionar, conversar, esperar, fugir, reagir.
- Execução de tarefas e verificação de conclusão ou falha.
- Gestão de entidades próximas aos jogadores e sincronização de rede.
- Tradução de acontecimentos físicos em eventos persistidos.

### Exemplo de mudança de representação

```text
Carlos longe do jogador:
  Posição lógica + agenda + tarefa em andamento (sem ped no GTA)

Carlos se aproxima da região relevante:
  Materializar ped + veículo em local coerente
  → retomar estado de deslocamento

Carlos sai do raio de relevância:
  Atualizar estado persistente
  → desmaterializar entidade se for seguro
  → continuar deslocamento abstrato
```

### Riscos e limites técnicos

- Navegação de veículos/NPCs, trânsito, colisões e recuperação de stuck são difíceis.
- O FiveM/OneSync tem restrições de escopo e sincronização; **10% ativo não significa 10% fisicamente spawnado**.
- Não teleportar NPCs de modo visível ou ignorar tempo de deslocamento para satisfazer uma solicitação.
- Criar sistema de fallback para pathfinding quebrado, veículos destruídos, interrupções e desconexões.

---

## 13. Arquitetura de alto nível proposta

### 13.1 Diagrama

```mermaid
flowchart TB
    P[Jogadores no GTA V / FiveM]
    F[Base existente vRP / Creative\nmapas, economia, imóveis, empregos, telefone]
    B[Living World Bridge\nResource Lua no FiveM]
    O[Living World Engine\nNode.js / TypeScript]

    POP[Population Engine\ndemografia, famílias, migração]
    SOC[Social & Memory Engine\nrelações, conhecimento, objetivos]
    AI[AI Agent Engine\nconversa, planejamento, decisões]
    ECO[Economy Engine\nfinanças, empresas, empregos]
    POL[Political Engine\neleições, governo, mandatos]
    JUS[Justice Engine\ncrimes, evidências, processos]
    PHY[Physical Orchestrator\ntarefas, deslocamentos, entidades]
    COM[Communications\ntelefone, mensagens, notícias]

    DB[(PostgreSQL\nestado persistente e livro-razão)]
    Q[(Redis / filas\ntarefas e eventos)]
    LLM[LLM + STT + TTS\nserviços de IA/voz]

    P <--> F
    F <--> B
    B <--> O
    O --> POP
    O --> SOC
    O --> AI
    O --> ECO
    O --> POL
    O --> JUS
    O --> PHY
    O --> COM
    O <--> DB
    O <--> Q
    AI <--> LLM
    PHY --> B
    COM --> B
```

### 13.2 Integração conservadora com vRP / Creative

- Criar recurso próprio, por exemplo `lw_bridge`, em vez de reescrever a base.
- Criar adaptadores para identidade, conta bancária, inventário, veículos, propriedades, empregos e telefone **somente após verificar interfaces disponíveis na versão específica**.
- Encaminhar eventos da base para o engine e enviar comandos físicos validados de volta ao FiveM.
- Definir autoridade de cada dado para evitar conflitos entre bancos do vRP e engine.
- Garantir que scripts da Creative permitam integração e alterações pretendidas; verificar licenças e dependências.

### 13.3 Serviços sugeridos

| Camada | Responsabilidade | Tecnologia candidata |
|---|---|---|
| Game bridge | Interface entre mundo físico e motor | Lua / FiveM Resources |
| Core | Regras, estado, comandos e eventos | Node.js + TypeScript |
| Dados | Identidades, relações, fatos e transações | PostgreSQL |
| Filas | Eventos assíncronos, retries, jobs | Redis + workers |
| IA | Diálogo, planejamento e interpretação | APIs de LLM, configuráveis |
| Voz | Ligação e conversas | STT/TTS + integração de voz |
| Observabilidade | Logs, métricas, replay de eventos | Stack a definir |

### 13.4 Fronteira entre decisão e execução

```text
1. NPC/IA propõe INTENÇÃO (ex.: "buscar o governador")
2. Motor de regras valida capacidade, recursos, agenda e permissões
3. Orquestrador cria TAREFA com identificador e estado
4. Simulação ou GTA executa ações verificáveis
5. Eventos reais confirmam sucesso, falha ou interrupção
6. Finanças, relações, memórias e agendas são atualizadas
```

LLMs **não podem escrever diretamente no banco**, emitir dinheiro, prender personagens ou declarar resultados físicos sem passar pelos serviços de domínio.

### 13.5 Persistência e consistência

- Eventos com IDs únicos e idempotência.
- Snapshots de estado e históricos de ações para auditoria e recuperação.
- Separar informações públicas/privadas e conhecimento de cada NPC.
- Transações financeiras com consistência forte; diálogos/eventos menos críticos podem ser assíncronos.
- Scheduler de tempo virtual consistente e recuperação após reinicialização.
- Evitar duplicidade na migração de coortes estatísticas para cidadãos individuais.

---

## 14. Modelagem de dados sugerida (não definitiva)

| Entidade | Exemplos de campos |
|---|---|
| `citizens` | id, nome, nascimento, status, traços, região, localização lógica |
| `households` | id, endereço, renda, membros, despesas |
| `relationships` | cidadão A, cidadão B, tipo, confiança, histórico |
| `occupations` | empregador, cargo, salário, agenda, vínculo |
| `agents` | objetivos, necessidades, política de decisão, nível de atividade |
| `memories` | autor, fato, data, fonte, importância, acesso, resumo |
| `knowledge` | sujeito, proposição, fonte, confiança, atualização |
| `accounts` / `ledger_entries` | contas, débitos, créditos, moeda, referências |
| `businesses` | sócios, setor, contratos, custos, empregados |
| `properties` | endereço, tipo, titularidade, aluguel, valor |
| `regions` | limites, habitação, emprego, serviços, orçamento |
| `population_cohorts` | região, faixas etárias, renda, emprego, tamanho |
| `demographic_events` | nascimento, óbito, imigração, emigração, migração interna |
| `political_offices` / `mandates` | cargo, mandato, titular, período, partido |
| `elections` / `ballots` | eleições, candidatos, votantes/coortes, resultado |
| `laws` / `budgets` | legislação, tributos, despesas, receitas |
| `incidents` / `evidence` | fatos físicos, registros, envolvidos, provas |
| `cases` | investigação, processo, defesa, decisões |
| `contacts` / `calls` / `messages` | número, comunicação, participantes, estado |
| `tasks` | objetivo, responsável, parâmetros, localização, status |
| `world_events` | tipo, hora virtual, atores, efeitos e dependências |

**Importante:** o modelo não implica que toda informação pessoal dos NPCs seja exposta a qualquer outro NPC. O motor de percepção e conhecimento controla o que cada personagem efetivamente sabe.

---

## 15. Simulação contínua e desempenho

### Modelo de atualização sugerido

- **Eventos imediatos:** ações de jogadores, chamadas, agressões, pagamentos, contratos.
- **Ticks rápidos:** tarefas de NPCs próximos e controle físico.
- **Ticks médios:** agendas, trabalho, decisões, necessidades, movimentação abstrata.
- **Ticks lentos:** salários, aluguéis, empresas, orçamentos, estatísticas regionais.
- **Ticks demográficos:** nascimento, envelhecimento, morte e migração.

Frequências concretas devem ser escolhidas por benchmark; não rodar IA generativa para todas as pessoas por tick.

### Controle de custo e desempenho

- Escalonar por relevância, proximidade, importância e prioridade.
- IA sob demanda e por evento, com memórias compactadas.
- Regras determinísticas para rotinas estáveis e contabilidade.
- Cache de conhecimento não sensível e sumarização histórica.
- Limites de tokens, concorrência, latência, tempo de resposta e orçamento mensal de IA.
- Isolar processamento de NPCs da thread crítica do FiveM.
- Métricas: custo por NPC/dia virtual, tarefas concluídas, chamadas, taxa de stuck, atraso de ticks, consistência populacional, erros do ledger.

---

## 16. Primeiro MVP e experiências de validação

### Objetivo do MVP

Provar que uma pequena população possui vidas consistentes, reage a jogadores e mantém histórico mesmo sem entidades físicas contínuas.

### Escopo ilustrativo

| Item | Meta de exploração |
|---|---|
| População total | 1.000 |
| Individualizados | 100 |
| NPCs físicos ao mesmo tempo | 10–20, se testes permitirem |
| Regiões | Los Santos e Sandy Shores |
| Famílias | Vínculos, casamento, filhos |
| Demografia | Nascimento, óbito e migração |
| Finanças | Salário, consumo, despesas e patrimônio |
| Comunicação | Telefone e mensagens |
| IA | Memória, conversação, decisões pontuais |
| Física | Deslocamentos e atendimento a tarefas básicas |

### Vertical slice principal: motorista autônomo

1. Criar NPC com nome, endereço, agenda, veículo, família, emprego e salário.
2. Jogador o contrata como motorista.
3. Jogador liga por telefone e pede que venha buscá-lo.
4. NPC avalia disponibilidade e responde em linguagem natural.
5. NPC desloca-se de onde realmente está, materializando-se quando necessário.
6. NPC estaciona, avisa que chegou e leva o jogador a outro local.
7. Trabalho, salário, gastos, tempo, localização e memória são atualizados.
8. NPC mantém sua rotina fora de cena.
9. Jogador pode demiti-lo; NPC procura outra fonte de renda.
10. Reiniciar servidor e confirmar que estados e registros permanecem coerentes.

### Testes essenciais

- **Causalidade:** pedidos recusados não geram tarefas de execução.
- **Consistência:** NPC não pode estar em dois lugares ao mesmo tempo.
- **Economia:** pagamentos preservam balanços e não duplicam dinheiro.
- **Persistência:** estado após reiniciar é consistente.
- **Percepção:** NPC não sabe fatos privados sem fonte.
- **Demografia:** soma das coortes + individualizados fecha com a população total.
- **Física:** tratamento de carro destruído, rota bloqueada, personagem indisponível e jogador desconectado.
- **Custo:** limite operacional mensurável por personagem e por hora.

### Teste de resistência narrativo

Executar a simulação durante um ano virtual e acompanhar uma amostra de famílias para verificar se conseguem trabalhar, gastar, migrar, formar relações e mudar de situação de forma compreensível sem intervenção manual contínua.

---

## 17. Roadmap de desenvolvimento sugerido

### Fase 0 — Auditoria da base existente

- Inventariar recursos FiveM instalados, versão do vRP/Creative, banco, scripts e dependências.
- Identificar APIs/eventos disponíveis para identidade, finanças, veículos, empregos, telefones, imóveis e permissões.
- Verificar licenças e condições de customização.
- Definir o que reutilizar e o que deve permanecer intocado.

### Fase 1 — Fundação do Living World Engine

- Serviço externo, banco, filas, relógio virtual, eventos e observabilidade.
- Modelo básico de cidadãos, residências, emprego, agenda e patrimônio.
- Integração inicial Lua ↔ serviço externo.

### Fase 2 — NPC persistente e motorista

- Criar agente com memória, rotina e tarefas.
- Telefonia básica e interação por texto/voz.
- Ir buscar jogador, conduzir até destino e retomar rotina fora de cena.

### Fase 3 — População híbrida e demografia

- 10% individualizados, 90% agregados.
- Nascimentos, mortes, migração e reconciliação demográfica.
- Promoção dinâmica de NPCs conforme importância.

### Fase 4 — Economia e relações sociais

- Contas, salários, despesas, negócios, contratos e mercado de trabalho.
- Famílias, amizades, conflitos, reputação e informações circulantes.

### Fase 5 — Política, justiça e imprensa

- Prefeituras, deputados, governador, partidos, eleições, orçamento, leis.
- Favorecimento/corrupção ficcionais, investigação, processos e impeachment.
- Notícias, protestos, efeitos sociais e econômicos.

### Fase 6 — Expansão e balanceamento

- Mais regiões, agentes, setores econômicos e modos de vida.
- Ajustar latência, densidade física, custos e coerência emergente.
- Ferramentas administrativas, replay, simulações de carga e testes de longa duração.

---

## 18. Complexidade, investimento e cautelas

Avaliação conceitual anterior: **9,5/10** para o produto completo — principalmente devido à consistência entre decisões de IA, mundo físico, finanças, política e milhares de vidas persistentes.

### Estimativas discutidas anteriormente (não são orçamento aprovado)

| Faixa | Equipe aproximada | Tempo aproximado | Estimativa anterior |
|---|---|---|---|
| Prova de conceito com 10–20 NPCs | 2–3 devs | 2–3 meses | R$ 60 mil–250 mil |
| MVP com 50–100 NPCs e sistemas básicos | 4–6 pessoas | 6–12 meses | R$ 500 mil–1,8 milhão |
| Mundo avançado com milhares de cidadãos simulados | 8–15 pessoas | 2–4 anos | R$ 5 milhões–20 milhões |

**Atenção:** valores ilustrativos de desenvolvimento remunerado, sem levantamento detalhado de recursos reutilizáveis. Ter a cidade pronta pode reduzir escopo do GTA RP tradicional, mas não elimina a maior parte do trabalho do motor social. Um MVP de 100 cidadãos individualizados com 900 estatísticos não equivale a ter 100 agentes conversacionais simultâneos. Infraestrutura, IA e operação recorrente precisam ser cotadas e medidas à parte.

### Principais riscos

1. Incompatibilidade com interfaces da versão instalada do vRP/Creative.
2. Limites de FPS/OneSync, spawn, pathfinding e direção autônoma.
3. Custo de inferência/voz e latência em conversas.
4. Inconsistência entre fatos gerados pela IA e estado real do jogo.
5. Explosão combinatória de eventos e consequências.
6. Qualidade demográfica e econômica pouco realista sem calibração.
7. Conflitos entre dinheiro do vRP e contas da simulação.
8. Abusos de mecânicas de violência/política por jogadores.
9. Licenças e termos de uso da base, mods e distribuição.
10. Escopo ilimitado antes de validar uma experiência central.

---

## 19. Possibilidade de produto próprio

Uma ideia discutida é **não tratar o Living World apenas como um conjunto de scripts de FiveM**.

O ativo mais valioso pode ser um **motor reutilizável de sociedade artificial**, enquanto GTA V seria sua primeira interface visual.

Em princípio, o núcleo de populações, relações, economia e eventos poderia servir a outros jogos, simulações e ambientes 3D, desde que a camada de integração fosse substituível. Essa visão é estratégica e depende de viabilidade técnica, direitos sobre componentes e validação de mercado.

---

## 20. O que ainda não foi definido

- Quantidade real de jogadores simultâneos e população total alvo.
- Versão específica da Creative/vRP e APIs disponíveis.
- Scripts de telefone, imóveis, veículos, empresas, banco e polícia já instalados.
- Hardware do servidor atual e arquitetura de hospedagem.
- Calendário do jogo, velocidade do tempo e duração de mandatos.
- Regras eleitorais, jurisdições, tribunais e relação jogador/NPC nos cargos.
- Regras de morte permanente, hospitalização, prisão e punições.
- Modelo matemático de economia e demografia.
- Capacidade de voz em tempo real, idioma/vozes e custo máximo mensal.
- Escopo do mapa e limites de deslocamento.
- Critérios operacionais para individualizar, ativar ou agregar cidadãos.
- Política de privacidade de gravações de voz e retenção de logs dos jogadores.
- Regras de moderação, anticorrupção administrativa e prevenção de exploração de sistemas.

Essas questões devem ser decididas por etapas, priorizando o vertical slice do motorista.

---

## 21. Critérios de sucesso do conceito

O projeto começa a demonstrar sua proposta quando:

1. Um personagem tem uma rotina que não depende de o jogador estar observando.
2. O jogador pode contatá-lo por telefone e fazer um pedido em linguagem natural.
3. O pedido transforma-se em uma ação física verificável, com falhas possíveis.
4. O personagem lembra da interação e mantém seu estado após desligar o jogo.
5. Suas finanças, relações e emprego mudam de forma consistente.
6. Nascimentos, mortes e migrações alteram a cidade sem contradições contábeis.
7. Decisões políticas afetam a sociedade e seus efeitos retroalimentam o jogo.
8. Eventos inesperados emergem **das regras e histórias dos agentes**, não apenas de missões programadas.

---

## 22. Briefing reutilizável para uma nova conversa ou equipe de desenvolvimento

> Estou desenvolvendo o **Living World**, um motor de sociedade virtual autônoma para uma base existente de **GTA V / FiveM vRP/Creative Network**. Minha visão é um mundo no estilo *The Sims* em escala de cidade, com vida própria de NPCs, política, economia, famílias, empregos, criminalidade, ligações telefônicas e acontecimentos persistentes mesmo sem jogadores online.
>
> **A decisão principal é usar 10% da população como cidadãos individualizados com identidade, memória, rotina, finanças, família e agência; os outros 90% são população estatística.** Dentro dos 10%, poucos NPCs precisam ser fisicamente renderizados no FiveM ao mesmo tempo; o restante continua simulado fora do jogo, com IA sob demanda.
>
> Preciso de um motor externo que integre com a Creative por uma ponte Lua, preservando a base atual e reutilizando o máximo possível de sistemas existentes. Quero começar por uma prova completa: **ligar para meu motorista NPC, pedir que venha me buscar, observá-lo dirigir de onde está, entrar no carro, chegar ao destino, e verificar que seu emprego, sua renda, seus compromissos e sua memória continuam consistentes depois.**
>
> Depois ampliaremos para natalidade, mortalidade, migração, empresas, políticas públicas, prefeitos, deputados, governador, eleições, corrupção ficcional, investigações, impeachment e acontecimentos emergentes. Toda decisão de IA deve ser validada pelos motores de regras; a IA não pode inventar dinheiro ou resultados físicos. Quero uma arquitetura escalável, mensurável e persistente, não uma demonstração de diálogos desconectados.

---

## 23. Síntese final

**A ambição não é criar NPCs inteligentes isolados; é criar uma sociedade que funciona.**

A base Creative já oferece o cenário e parte da infraestrutura do GTA RP. O Living World acrescentaria uma camada persistente de pessoas, instituições, economia, demografia, decisões e causalidade. O jogador pode viver em qualquer papel, interagir com personagens por voz e telefone, sofrer consequências e testemunhar um mundo que se transforma sem depender dele.

A abordagem híbrida **10% individualizados / 90% agregados** é a diretriz de escopo escolhida para tentar conciliar profundidade e escala. A primeira prova de valor é um personagem com vida própria completando uma tarefa física e mantendo memória e consequências. O restante do projeto evolui a partir dessa mesma base.
