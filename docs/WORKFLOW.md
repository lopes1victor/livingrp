# Fluxo de trabalho

## Papéis

| Papel | Faz | Não faz |
|---|---|---|
| **Dev** | Implementa uma tarefa do BACKLOG numa branch/worktree própria, com testes, e abre PR | Mergear; mexer em arquivos fora do escopo da tarefa sem dizer no PR |
| **Revisor** | Revisão independente do diff: roda os testes, checa correção, segurança e idempotência; comenta veredito no PR | Corrigir o código do autor |
| **Guardiã do plano** | Mantém PLAN/BACKLOG/CONTRACT; faz o check de produto; mergeia; atualiza a planilha do roadmap | Mergear PR sem aprovação da revisão |

## Branches e worktrees

- `main` é sempre executável: o `D:\LivingWorld\server-data` é um clone do `main` e o FXServer roda dele.
- Uma branch por tarefa: `feat/<ID>-<slug>` (ex.: `feat/F1-05-engine-skeleton`), `fix/...`, `docs/...`.
- Cada dev trabalha numa worktree própria:
  ```bash
  git -C D:/LivingWorld/livingrp fetch origin
  git -C D:/LivingWorld/livingrp worktree add D:/LivingWorld/wt/F1-05-engine-skeleton -b feat/F1-05-engine-skeleton origin/main
  ```
- Revisão usa worktree própria: `D:/LivingWorld/wt/review-<n>` (`git worktree add ... origin/<branch>` em modo detached).
- Nunca trabalhar direto em `D:\LivingWorld\livingrp` (é o clone base) nem em `D:\LivingWorld\server-data`.

## Pull request

- Título: `[F1-05] Esqueleto do motor` (IDs do BACKLOG/planilha).
- PRs pequenos (idealmente < 800 linhas de código fora de lockfiles).
- Corpo segue `.github/pull_request_template.md`: tarefas, o que muda, **decisões técnicas** (com motivo), como testar, evidência dos testes, riscos.
- Commits em pt-BR, imperativo curto.

## Portões até o merge

1. **Testes verdes** localmente (`npm test` no `engine/` com o docker-compose; `busted` da ponte via Docker) e no CI quando existir.
2. **Revisão**: o revisor comenta no PR uma linha começando com `REVISÃO: APROVADO` ou `REVISÃO: MUDANÇAS NECESSÁRIAS`, seguida dos achados. (O GitHub não permite aprovar PR do próprio dono; por isso o veredito é um comentário.)
3. **Check de produto** pela guardiã contra `PLAN.md §5` e o documento: comentário `CHECK DE PRODUTO: OK` ou `CHECK DE PRODUTO: AJUSTAR`.
4. **Merge**: só a guardiã, `gh pr merge --squash --delete-branch`, depois remove a worktree.

## Regras invioláveis

- Nenhum segredo no repo (licença Cfx.re, senhas, tokens, `server.cfg`, `.env`, `D:\LivingWorld\segredos`). Use `*.example`.
- Nada da base Fluxo/Creative nem nada crackeado ou ofuscado.
- Não editar recursos de terceiros (`[qbx]`, `[ox]`, `[npwd]`, `[standalone]`...). Integração por exports/eventos.
- IA propõe, regras validam: nenhuma saída de LLM escreve no banco, move dinheiro ou envia comando físico sem passar pelo validador.
- Testes de dinheiro e eventos devem provar idempotência (reenvio não duplica).
