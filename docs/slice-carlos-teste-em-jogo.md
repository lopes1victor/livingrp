# Teste em jogo do slice do Carlos (passo a passo)

Este roteiro é para você testar, no seu PC, a primeira história completa do Living World: contratar o Carlos como motorista pelo celular, pedir que ele te busque, andar com ele e conferir que o mundo guardou tudo.

Não precisa saber programar. Você vai copiar comandos para o **PowerShell** e editar dois arquivos de texto no **Bloco de Notas**. Em cada passo há:

- ✅ **o que deve acontecer**;
- 📝 **o que anotar se der errado**: quais logs copiar para mandar ao time.

> **Passos marcados com "depende de #N"** só funcionam depois que o PR #N entrar no `main`. Antes disso, pule esses passos ou anote o que aconteceu. A guardiã do plano avisa quando eles entrarem.
> Já estão no `main`: a rotina do Carlos fora de cena (**#19**), o painel admin (**#20**), contratar e salário pelo celular (**#22**) e o encadeamento dos comandos físicos (**#35**). Ainda em revisão: **#30** (o Carlos sai de onde está e aparece perto de você); só o passo 6.3 depende dele.
>
> Cada passo termina com **↩️ Para desfazer**, caso você queira parar no meio. A seção 9 desfaz tudo de uma vez.

---

## 0. Antes de começar

Você precisa de:

| Item | Como conferir |
|---|---|
| **Docker Desktop** aberto, com a baleia verde | Ícone na bandeja do Windows |
| **Node.js 24** | No PowerShell: `node -v` deve mostrar `v24.x` |
| **Git** | `git --version` |
| FXServer instalado em `D:\LivingWorld\server` e o servidor em `D:\LivingWorld\server-data` | Já está, foi instalado pelo time |
| Seu personagem no servidor, com o **celular** (item `phone`) no inventário | Entre no jogo e abra o celular (tecla padrão do npwd) |

Como abrir o PowerShell: tecla **Windows**, digite `PowerShell` e Enter.

Três janelas de log são usadas neste teste:

- **Log do motor:** arquivo `D:\LivingWorld\server-data\engine\logs\engine.log`. Para acompanhar ao vivo, abra outro PowerShell e rode:
  ```powershell
  Get-Content D:\LivingWorld\server-data\engine\logs\engine.log -Wait -Tail 30
  ```
- **Console do FXServer:** a janela preta que abre com `iniciar-servidor.bat`.
- **F8 no jogo:** o console do cliente FiveM.

📝 **Sempre que algo falhar, anote:**
1. o passo e a hora;
2. as últimas linhas do log do motor (e de `engine.err.log`);
3. as linhas do console do FXServer que começam com `[lw_bridge]`;
4. erros em vermelho no F8.

**Nunca** copie o token para mensagens ou prints.

---

## 1. Atualizar o servidor com o código novo

O `D:\LivingWorld\server-data` é uma cópia do repositório. O seu `server.cfg` real fica lá, mas **não** faz parte do git, então esta atualização não mexe nele.

```powershell
cd D:\LivingWorld\server-data
git pull
```

✅ O comando termina sem erro, e aparece a pasta `D:\LivingWorld\server-data\resources\[livingworld]\lw_bridge`.
📝 Se der erro de "local changes", **não force nada**: copie a mensagem e pare aqui.
↩️ **Para desfazer:** não é preciso. O `git pull` só traz arquivos do repositório; o seu `server.cfg` não é versionado e não muda. Sem as linhas do passo 4, a ponte nem é carregada.

---

## 2. Configurar o motor (`.env` e token)

1. Copie o arquivo de exemplo:
   ```powershell
   cd D:\LivingWorld\server-data\engine
   Copy-Item .env.example .env
   ```
2. Gere um **token** (uma senha longa que o motor e a ponte vão compartilhar):
   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```
   Aparece uma sequência de 64 letras e números. **Copie** (selecione e Enter, ou clique com o botão direito).
3. Abra o `.env` no Bloco de Notas:
   ```powershell
   notepad .env
   ```
   Troque a linha `LW_BRIDGE_TOKEN=troque-por-...` por `LW_BRIDGE_TOKEN=<o token que você copiou>`, salve e feche.
4. (Opcional, para o painel admin do passo 7.1) Rode o comando do item 2 **de novo** para gerar um **segundo** token, diferente do primeiro. No `.env`, preencha a linha `LW_ADMIN_TOKEN=` com ele. Guarde esse token: é a senha do painel. Sem ele, o painel fica desligado e o resto funciona igual.

✅ O arquivo `D:\LivingWorld\server-data\engine\.env` existe e tem o seu token. Ele **não** vai para o git.
📝 Não há log neste passo. Se o passo 3 reclamar do token, refaça este.
↩️ **Para desfazer:** `Remove-Item D:\LivingWorld\server-data\engine\.env`.

---

## 3. Subir o motor

```powershell
powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1
```

O script faz, nesta ordem:
- sobe o banco (Postgres) e o Redis no Docker;
- instala as dependências do motor na primeira vez;
- aplica as migrações;
- cria o Carlos e a família Ramos (`seed`; pode rodar de novo sem problema);
- compila o motor e o inicia em segundo plano.

✅ No fim aparece, em verde: `Motor no ar: http://127.0.0.1:4100/v1/health`. Abrindo esse endereço no navegador, você vê algo como `{"ok":true,"version":"...","virtual_time":"..."}`.
📝 Se falhar: copie tudo o que o script mostrou (ele já imprime as últimas linhas do log de erro) e o conteúdo de `engine\logs\engine.err.log`.

📝 Se o script disser **"A porta 4100 já está em uso"**, outro programa (um motor antigo ou o mock do motor) está ocupando a porta. Feche-o ou reinicie o PC e rode de novo; anote o nome do programa que o script mostrou.
↩️ **Para desfazer:** pare o motor com `powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1 -Stop` (o banco continua com os dados) e, se quiser desligar também o banco e o Redis, `cd D:\LivingWorld\server-data` e `docker compose stop`. O `-Stop` só encerra o processo se tiver certeza de que é o motor desta pasta; se não for, ele só apaga o `engine.pid` e não mexe em nada.

---

## 4. Ligar a ponte no servidor (`lw_secrets.cfg` e `server.cfg`)

1. **Guarde uma cópia do seu `server.cfg` atual** (é com ela que se faz o rollback):
   ```powershell
   cd D:\LivingWorld\server-data
   Copy-Item server.cfg server.cfg.antes-do-slice
   ```
2. Crie o arquivo de segredos da ponte a partir do exemplo:
   ```powershell
   Copy-Item lw_secrets.cfg.example lw_secrets.cfg
   notepad lw_secrets.cfg
   ```
   Na linha `set lw_engine_token "CHANGE_ME_TOKEN_DO_MOTOR"`, troque `CHANGE_ME_TOKEN_DO_MOTOR` pelo **mesmo token** do passo 2, mantendo as aspas. Se quiser ver mais detalhes no console do FXServer, descomente `# set lw_debug 0` e troque para `set lw_debug 1`. Salve e feche.
3. Abra o seu `server.cfg` (**você mesmo edita**; ele não está no repositório):
   ```powershell
   notepad server.cfg
   ```
   Procure a linha `ensure lw_bootfix`. Logo **abaixo** dela:
   - se existirem as linhas `# exec lw_secrets.cfg` e `# ensure lw_bridge`, apague o `# ` do começo de cada uma;
   - se **não** existirem (o seu `server.cfg` é anterior a elas), escreva as duas:
     ```cfg
     # LivingWorld: ponte com o motor
     exec lw_secrets.cfg
     ensure lw_bridge
     ```
   Salve e feche. A ordem importa: as duas linhas ficam **depois** de `ensure [ox]`, `ensure [qbx]` e `ensure lw_bootfix`.

✅ Você tem `server.cfg.antes-do-slice` (a cópia), `lw_secrets.cfg` com o token e o `server.cfg` com as duas linhas.
📝 Nada para anotar aqui; os erros aparecem no próximo passo.
↩️ **Para desfazer:** com o FXServer fechado, `Copy-Item server.cfg.antes-do-slice server.cfg -Force` e `Remove-Item lw_secrets.cfg` (na pasta `D:\LivingWorld\server-data`).

---

## 5. Iniciar o FXServer e entrar no jogo

1. Dê dois cliques em `D:\LivingWorld\iniciar-servidor.bat`.
2. No console do FXServer, espere aparecer:
   - `[lw_bridge] [info] iniciando: motor=http://127.0.0.1:4100 token=definido ...` (o token **nunca** aparece, só a palavra "definido");
   - `[lw_bridge] [info] motor ok (versão ...)` e `motor conectado em http://127.0.0.1:4100`.
3. Abra o FiveM, conecte em `localhost:30120` e escolha o seu personagem.

✅ O motor recebeu a sua entrada. O log do motor nem sempre mostra cada evento, então confira pelo banco (como abrir o banco: passo 7.2):
```sql
SELECT type, payload->>'citizenid' AS citizenid, occurred_at
  FROM world_events ORDER BY received_at DESC LIMIT 5;
```
Deve aparecer `player.loaded` com o seu `citizenid` e, depois, `player.position` a cada 5 segundos.
📝 Problemas comuns:
- **`token=AUSENTE` ou `HTTP 401`:** o token do `lw_secrets.cfg` está diferente do `.env`. Refaça os passos 2 e 4.
- **`motor indisponível`:** o motor não está rodando. Refaça o passo 3.
- Qualquer `SCRIPT ERROR` com `lw_bridge` no console ou no F8: copie as linhas.
↩️ **Para desfazer:** feche o FXServer (digite `quit` no console) e siga o "para desfazer" do passo 4.

---

## 6. O slice do Carlos

Use o **celular** dentro do jogo (app Mensagens). Depois de cada mensagem, espere alguns segundos pela resposta.

### 6.1 Salvar o número do Carlos

No app Contatos, adicione **Carlos**, número **`5550100001`**.

✅ O contato fica salvo. O Carlos é um NPC do Living World, e o número dele não pertence a nenhum jogador.
📝 Se o celular não abrir, confira se o item `phone` está no inventário.

### 6.2 Contratar o Carlos

Mande para o Carlos: **`quer trabalhar de motorista pra mim por $200 por dia?`**

✅ Ele responde aceitando ou negociando. Se ele aceitar ou fizer uma contraproposta que você aceite, responda **`fechado`**, e ele confirma a contratação.
📝 Anote a resposta exata dele, e também se não houve resposta. No log do motor, procure `phone.message.inbound` (a mensagem chegou) e `phone.send_message` (a resposta saiu).


### 6.3 "Vem me buscar na prefeitura" (depende de #30)

Vá a pé até perto da **Prefeitura (City Services)** e mande: **`vem me buscar na prefeitura`**.

✅ Esperado:
1. o Carlos responde que está a caminho, com um tempo estimado;
2. depois de um tempo, um carro com o Carlos aparece **fora da sua vista** (nunca "do nada" na sua frente) e vem até você;
3. ao chegar, ele **encosta** e liga o **pisca-alerta**.

📝 Anote:
- **Quanto tempo levou** e **de onde** o carro veio.
- Se o carro **surgiu na sua frente**: isso não deveria acontecer.
- Se o Carlos respondeu mas **nenhum carro apareceu**: copie do console do FXServer as linhas `[lw_bridge]` e rode a consulta de comandos do passo 7.4. Antes do #30, o Carlos pode demorar a aparecer ou surgir perto de onde estava, e não perto de você; anote.
- Se o carro travou no caminho: anote onde, e se apareceram mensagens `stuck` no log do motor.

### 6.4 Entrar como passageiro

Chegue perto do carro do Carlos, mire nele (ox_target, tecla padrão **Alt**) e escolha **"Entrar como passageiro"**.

✅ Você senta atrás e o carro não fica trancado. No log do motor aparece `player_entered_vehicle`.
📝 Se a opção não aparecer, tente entrar com **F** pela porta de trás e anote. Se o carro estiver trancado, anote também.

### 6.5 "Me leva para casa e avisa minha esposa"

Dentro do carro, mande: **`me leva pra casa e avisa minha esposa que estou chegando`**.

✅ Esperado **hoje**: o Carlos ainda não sabe onde fica a sua casa nem quem é a sua esposa (isso exige que ele tenha aprendido antes, com fonte). Então ele **pergunta**. Responda:
- **Destino:** o nome de um lugar público conhecido, por exemplo **`Hospital Pillbox`** ou **`aeroporto`**.
- **Esposa:** o **número de celular** dela.
  - Se houver outro jogador no servidor fazendo o papel de esposa, use o número dele: a mensagem chega no celular dele.
  - Sozinho, use o número da **Marta**, também NPC: **`5550100002`**. O aviso fica registrado no motor e não aparece em nenhum celular.

Depois disso: o carro segue até o destino, você recebe a confirmação, o aviso para a "esposa" sai quando faltarem uns 5 minutos para chegar, e na chegada ele estaciona.
📝 Anote as perguntas e respostas do Carlos, se o carro andou e se o aviso chegou. No log do motor, procure `npc.drive_to` e `phone.send_message`. Se você sair do carro no meio, deve aparecer `player_left_vehicle`; anote.

### 6.6 Rotina do Carlos depois do trabalho

Depois que ele te deixar, afaste-se mais de 400 m.

✅ O carro some fora da sua vista e o Carlos volta para a rotina dele (casa ou trabalho), sem aparecer de novo do nada.
📝 Anote se o carro sumiu na sua frente ou se ficou parado para sempre.

---

↩️ **Para desfazer o slice:** não há o que desfazer no jogo. Contrato, memórias e tarefas ficam só no banco do motor (Docker). Para recomeçar do zero, peça ao time um banco novo; **não** use `docker compose down -v`.

---

## 7. Conferir o que o mundo guardou

### 7.1 Pelo painel admin

Precisa do `LW_ADMIN_TOKEN` no `.env` (passo 2, item 4). Se você acabou de colocá-lo, reinicie o motor (`dev-up.ps1 -Stop` e depois `dev-up.ps1`).

1. No navegador do mesmo PC, abra **http://127.0.0.1:4100/admin**.
2. Em **Token**, cole o token do painel (o `LW_ADMIN_TOKEN`, **não** o da ponte). Em **Operador**, escreva seu apelido em minúsculas (ex.: `ana`). Clique em **Entrar**.
3. Aba **Cidadãos**: procure `Carlos` e clique nele. Aparecem a posição e o motivo, o emprego, o carro, o domicílio e as contas.
4. Aba **Pedidos de dinheiro**: a contratação e o salário (passo 6.2). Os marcados `uncertain` são os que a ponte não soube dizer se o dinheiro se moveu.
5. Aba **Eventos · Tarefas · Comandos**: escolha `tarefas` ou `comandos da ponte` e clique em **Listar**.

✅ Você vê o mesmo que as consultas do 7.3 e do 7.4, sem abrir o banco.
📝 Por privacidade, o painel **mascara** o seu nome e o seu telefone de jogador e o texto das mensagens (aparece `[oculto: N caracteres]`). Isso é esperado. Só marque **revelar** se o time pedir: o painel pede um motivo e registra a consulta.
📝 Se a página disser **"Token recusado"**, confira se usou o `LW_ADMIN_TOKEN`. Depois de muitas tentativas erradas, o painel mostra `rate_limited` por até 1 minuto: espere e tente de novo com o token certo.
↩️ **Para desfazer:** apague o valor da linha `LW_ADMIN_TOKEN=` no `.env` e reinicie o motor; o painel desliga.

Se preferir, ou se o painel não abrir, use as consultas abaixo.

### 7.2 Abrindo o banco

As consultas rodam no banco do motor, que fica dentro do Docker. Abra um PowerShell e entre no banco:

```powershell
docker exec -it livingworld-postgres-1 psql -U livingworld -d livingworld
```

Cole uma consulta por vez e dê Enter. Para sair, digite `\q`.

### 7.3 Consultas simples

**Onde o Carlos está e por quê:**
```sql
SELECT first_name, logical_position, position_caused_by, position_updated_at
  FROM citizens WHERE phone_number = '5550100001';
```
✅ `logical_position` mostra o lugar ou a posição atual, e `position_caused_by` diz o motivo (por exemplo, a tarefa da corrida).

**O que o Carlos lembra** (memórias mais recentes):
```sql
SELECT virtual_time, source, content FROM memories
 WHERE citizen_id = (SELECT id FROM citizens WHERE phone_number = '5550100001')
 ORDER BY virtual_time DESC LIMIT 10;
```
✅ Aparecem lembranças das conversas e da corrida, cada uma com a sua fonte.

**Tarefas do Carlos** (buscar, levar, avisar):
```sql
SELECT type, status, failure_reason, created_at FROM tasks
 WHERE assignee_citizen_id = (SELECT id FROM citizens WHERE phone_number = '5550100001')
 ORDER BY created_at DESC LIMIT 10;
```
✅ `PICKUP_PLAYER` e `DRIVE_TO` terminam `completed`, e `NOTIFY_CONTACT` também.

**Salário e dinheiro:**
```sql
SELECT kind, amount_cents / 100 AS valor, status, created_at FROM money_requests
 ORDER BY created_at DESC LIMIT 10;
```
✅ Aparecem a contratação e o pagamento do salário (com `status` `confirmed`). O seu saldo no banco do jogo muda de acordo.

### 7.4 Para diagnóstico (mande junto quando algo falhar)

```sql
SELECT seq, type, status, result->>'detail' AS detalhe, issued_at
  FROM bridge_commands ORDER BY seq DESC LIMIT 15;
```
Mostra os últimos pedidos do motor para a ponte (aparecer, dirigir, mandar mensagem) e o que a ponte respondeu. `detalhe` traz códigos como `invalid_state`, `no_hidden_spawn` ou `player_offline`.

---

## 8. Teste de reinício

Com o jogo aberto e depois de pelo menos o passo 6.2:

1. Pare o motor:
   ```powershell
   powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1 -Stop
   ```
   ✅ No console do FXServer aparece **um** aviso `[lw_bridge] [warn] motor indisponível`. O jogo continua normal.
2. Espere 30 segundos e suba de novo:
   ```powershell
   powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1
   ```
   ✅ O console mostra `motor conectado` de novo. As consultas do passo 7.3 mostram **o mesmo** estado de antes: o Carlos continua contratado, as mesmas memórias e tarefas, e nada duplicado.
3. Mande uma mensagem simples para o Carlos (`oi`).
   ✅ Ele responde normalmente e lembra de você.

📝 Anote qualquer diferença antes e depois: contrato perdido, memória sumida, tarefas repetidas, mensagem respondida duas vezes.
↩️ **Para desfazer:** não é preciso: parar e subir o motor não muda dados.

---

## 9. Rollback: voltar tudo ao estado de antes

Faça nesta ordem:

1. **Feche o FXServer:** digite `quit` no console ou feche a janela.
2. **Volte o `server.cfg` original:**
   ```powershell
   cd D:\LivingWorld\server-data
   Copy-Item server.cfg.antes-do-slice server.cfg -Force
   ```
   Sem a cópia, abra o `server.cfg` e apague (ou comente com `# `) as linhas `exec lw_secrets.cfg` e `ensure lw_bridge`.
3. **Pare o motor:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1 -Stop
   ```
4. **Pare o banco e o Redis, sem apagar dados:**
   ```powershell
   cd D:\LivingWorld\server-data
   docker compose stop
   ```
   **Nunca** use `docker compose down -v`: ele apaga o banco do motor (o Carlos, as memórias e tudo mais).
5. O `lw_secrets.cfg` e o `engine\.env` podem ficar onde estão (não vão para o git). Se quiser removê-los: `Remove-Item lw_secrets.cfg` e `Remove-Item engine\.env`.

✅ O servidor sobe como antes do teste (sem `[lw_bridge]` no console), e nada do seu personagem ou do Qbox mudou. O motor só mexe no banco dele, no Docker, e não no MariaDB do servidor.
