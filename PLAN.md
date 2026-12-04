# Living World — Plano mestre

> Guardiã do plano: este arquivo é a fonte de verdade sobre **o que** construir, **em que ordem** e **como o trabalho entra no `main`**.
> Visão completa do produto: [`docs/LIVING_WORLD_CONTEXT.md`](docs/LIVING_WORLD_CONTEXT.md) (o "documento").
> Backlog priorizado: [`docs/BACKLOG.md`](docs/BACKLOG.md). Contrato motor ↔ ponte: [`docs/CONTRACT.md`](docs/CONTRACT.md).
> Fluxo de trabalho (branches, PR, revisão, merge): [`docs/WORKFLOW.md`](docs/WORKFLOW.md).
> Reserva de números de migração: [`docs/MIGRATIONS.md`](docs/MIGRATIONS.md).

## 1. Objetivo atual

Entregar o **vertical slice do motorista Carlos** (documento §3.2 e §16):

1. Carlos existe como cidadão persistente (casa, carro, família, emprego, salário, agenda).
2. O jogador o contrata como motorista.
3. O jogador manda mensagem (texto no npwd; voz fica para depois) pedindo para ser buscado.
4. Carlos decide (aceita/recusa/negocia) conforme seu estado; a IA só **propõe** a intenção.
5. O motor de regras valida e cria a tarefa `PICKUP_PLAYER`; recusa não cria tarefa.
6. Carlos sai de onde realmente está (posição lógica), materializa-se perto do jogador sem teleporte visível, estaciona, avisa, leva ao destino.
7. Salário, tempo, posição, agenda e memória são atualizados no motor; dinheiro passa pelo ledger de dupla entrada.
8. Fora de cena, Carlos mantém sua rotina. Demitido, perde a renda.
9. Reiniciar servidor e motor: estado coerente.

Fases seguintes (3 a 6) só começam quando o slice passar nos testes de aceitação da §5.

## 2. Base real (difere do documento)

O documento fala em vRP/Creative. A auditoria (Fase 0) descartou a base Fluxo/Creative (núcleo ofuscado e scripts crackeados). **A base é Qbox (GPL-3.0)**, instalada em `D:\LivingWorld\server-data` (FXServer build 38435, MariaDB 12 banco `livingworld`). Recursos relevantes: `qbx_core`, `ox_lib`, `oxmysql`, `ox_inventory`, `Renewed-Banking`, `npwd` + `qbx_npwd`, `qbx_vehicles`, `qbx_vehiclekeys`, `pma-voice`.

Regras invioláveis:
- **Nada da base Fluxo (D:\Backup FLUXO V5) entra no repositório.** Ela é só referência de ideias.
- **Não editar recursos do Qbox/ox/npwd.** Integração só por exports, eventos e callbacks públicos.
- **Nunca commitar segredos**: nada de `server.cfg`, `D:\LivingWorld\segredos`, `.env`, tokens, licença Cfx.re, senhas de banco.

## 3. Arquitetura (monorepo)

```
livingrp/                 (a raiz também é o server-data do FXServer: resources/, sql/, *.cfg)
  engine/                 Living World Engine — Node 24 + TypeScript (ESM)
    src/                  domínio, API HTTP, workers
    migrations/           SQL versionado (PostgreSQL 16)
    test/                 vitest (unit + integração contra Postgres/Redis do docker-compose)
  resources/[livingworld]/lw_bridge/  recurso FiveM em Lua 5.4 (ox_lib), integra Qbox ↔ engine
    tests/                testes busted da lógica pura (rodam em Docker)
  docker-compose.yml      postgres:16 + redis:7 (+ engine) para dev e testes
  docs/                   documento, backlog, contrato, fluxo, ADRs (docs/adr/NNNN-*.md)
```

Princípios técnicos (derivados do documento §4 e §13):

| Princípio | Como se aplica no código |
|---|---|
| **IA propõe, regras validam** | LLM devolve só uma `Intent` (JSON validado por zod). Um `Validator` determinístico decide; só ele cria `tasks` e lançamentos. LLM nunca escreve no banco nem envia comandos ao jogo. |
| **Causalidade** | Todo efeito nasce de um evento ou comando registrado (`world_events`, `bridge_commands`) com causa (`caused_by`). Recusa = zero tarefas, zero comandos físicos. |
| **Persistência** | Estado em PostgreSQL; Redis só para filas/cache reconstruível. Reiniciar o motor não perde nada. |
| **Idempotência** | Eventos e comandos têm UUID; reprocessar o mesmo ID não muda estado (constraint única + `ON CONFLICT DO NOTHING`). |
| **Ledger** | Dupla entrada em centavos inteiros (`bigint`); cada transação soma zero; chave de idempotência única; saldo derivado dos lançamentos. Qbox é autoridade do dinheiro do jogador; o motor é autoridade do dinheiro dos NPCs; a fronteira passa por uma conta de compensação `ext:qbox`. |
| **Tempo virtual** | Relógio configurável (`LW_TIME_SCALE`), persistido, retomável após reinício; ticks rápidos/médios/lentos. |
| **Um lugar por vez** | Um cidadão tem uma única posição lógica e no máximo uma tarefa ativa de deslocamento. |
| **Conhecimento limitado** | Memórias têm fonte; o agente só recebe no prompt o que o NPC sabe. |
| **Lei → decisão → indicador** | Nenhuma lei, decreto ou evento escreve direto num indicador (crime, emprego, consumo, aprovação, trânsito, migração). A lei só muda alavancas versionadas (preço, renda, punição, fiscalização, oferta de serviço, norma de conduta). Cada NPC individual e cada célula de coorte decide por uma função de decisão determinística, em inteiros e com semente (a mesma função para os dois), e o indicador é a soma dessas decisões. A IA nunca decide (ADR 0014 §2). |
| **Custo de IA limitado** | Parser por regras como padrão e nos testes; adaptador LLM (Claude, chave via env) opcional, com orçamento de tokens. |

## 4. Prioridade (resumo; detalhes no BACKLOG)

**Lote A (em paralelo agora)**
- A1 engine: esqueleto + Postgres/migrações + docker-compose de testes (F1-04/05/06)
- A2 lw_bridge: esqueleto do recurso, config, cliente HTTP do contrato, adaptadores Qbox de identidade/dinheiro (F1-12/13 parte 1)

**Lote B** (depende de A1)
- B1 eventos idempotentes + Redis + relógio virtual (F1-07/08/09)
- B2 modelo de cidadão + Carlos semeado (F1-10, F2-01)
- B3 ledger + conciliação Qbox (F1-11)
- B4 lw_bridge: npwd (mensagem de/para contato NPC) + orquestrador físico materializar/dirigir (F1-13 parte 2, F2-06, F2-08)

**Lote C** — memória, agente (intent), motor de tarefas `PICKUP_PLAYER`/`DRIVE_TO`, rotina fora de cena, contratar/demitir/salário (F2-02..F2-05, F2-10, F2-11)

**Lote D** — testes do slice ponta a ponta, observabilidade, painel admin mínimo, limites de custo (F2-12, F2-13, F1-14, F1-15)

Depois: Fase 3 (população híbrida), 4 (economia/social), 5 (política/justiça/imprensa; o governador condenado cumpre pena curta na cela e nunca fica inelegível, ADR 0009 §7; a vida pessoal do governador entra em ondas: equipe e agenda, depois família, finanças pessoais e corrupção, conforme o BACKLOG), 6 (expansão).
- Fase 5, agressão autônoma e imersão (ADR 0013): NPCs nunca falam como NPC; a violência é decidida por regras em degraus, com tetos e consequência pela justiça do ADR 0009, e a morte do jogador segue o fluxo do Qbox, sem morte permanente. Fatias AGR-01..05 no BACKLOG.
- Fase 5, catálogo de leis e simulação de comportamento (ADR 0014): leis por área, em levas. A Leva 1 só mexe em parâmetros que já existem (penas, preventiva, prazos, policiais, despejo, imigração; o porte de armas vem depois da AGR-08); a Leva 2a traz impostos detalhados e transferências pagas pelo tesouro; a Leva 2b traz as funções de decisão, as normas de conduta (toque de recolher como referência) e a primeira função de crime (furto); a Leva 3+ traz os sistemas grandes. Itens F5-30..F5-40 no BACKLOG.

## 5. Critérios de aceitação do slice (check de produto)

Cada PR é avaliado contra estes critérios no que lhe couber:

1. **Causalidade:** pedido recusado ou inválido não gera tarefa nem comando físico (teste automatizado).
2. **Consistência:** cidadão não está em dois lugares; uma tarefa de deslocamento ativa por vez.
3. **Economia:** toda transação soma zero; reenviar a mesma chave não duplica dinheiro; saldo nunca vira dinheiro "inventado".
4. **Persistência:** após reiniciar o motor, relógio, tarefas, ledger e memórias continuam coerentes (teste com restart).
5. **Percepção:** o contexto do agente contém só memórias/fatos com fonte do próprio NPC.
6. **Física:** carro destruído, rota travada, jogador desconectado e NPC indisponível viram falhas registradas, não estados zumbis.
7. **Separação:** IA não chama banco nem ponte diretamente; Lua não decide regras de negócio, só executa e reporta.
8. **Segurança:** nenhum segredo, nada crackeado, nenhum `load`/execução de código vindo do motor na ponte; API do motor exige token.
