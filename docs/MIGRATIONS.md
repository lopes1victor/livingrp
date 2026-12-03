# Reserva de números de migração (engine/migrations)

Vários PRs andam em paralelo. Antes de criar uma migração, reserve o número aqui (por PR ou pedindo à guardiã do plano) para não colidir.
Regra: uma migração já no `main` nunca é editada; mudanças viram migração nova. Enquanto o PR não entrou no `main`, o autor pode editar a própria migração.

| Nº | Conteúdo | PR | Estado |
|---|---|---|---|
| 0001 | Esquema base (cidadãos, ledger, tarefas, eventos, comandos, relógio) | #1 | main |
| 0002 | Eventos, outbox de comandos, relógio e ticks | #10 | em revisão |
| 0003 | Cidadão: lugares, veículos, posição com causa, seed do Carlos | #7 | main |
| 0004 | Ledger: contas de sistema, money_requests, conciliação | #9 | main |
| 0005 | Causa por transação, status com causa, carro preso | #16 | main |
| 0006 | Carimbo de hora virtual (`lw_world_clock_advance`) | #10 | em revisão |
| 0007 | Auditoria do painel admin (`admin_actions`) | #20 | em revisão |
| 0008 | Contratos de emprego e folha (`job_offers`, `contract_pay_periods`) | #22 | em desenvolvimento |
| 0009 | Livre (reservado ao dev de cidadão/rotina) | — | — |
| 0010 | Delta de tarefas e decisões do agente (ADR 0004 §7) | C3 | em desenvolvimento |
| 0011 | Delta de memórias (ADR 0004 §9) | C1 | em desenvolvimento |

Próximo livre: 0012.
