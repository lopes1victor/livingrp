# livingrp — Living World

Sociedade virtual persistente com IA sobre FiveM + Qbox.

- A raiz deste repositório é o `server-data` do FXServer (Qbox, recursos em `resources/`).
- `engine/` — motor Living World (Node + TypeScript, PostgreSQL, Redis).
- `resources/[livingworld]/lw_bridge` — ponte Lua entre o jogo e o motor.

Comece por [PLAN.md](PLAN.md), [docs/BACKLOG.md](docs/BACKLOG.md), [docs/CONTRACT.md](docs/CONTRACT.md) e [docs/WORKFLOW.md](docs/WORKFLOW.md).
Configuração do servidor: copie `server.cfg.example` para `server.cfg` (não versionado) e preencha licença e banco.
