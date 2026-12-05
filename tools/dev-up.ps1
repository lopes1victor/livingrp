<#
.SYNOPSIS
  Sobe o motor do Living World para teste local: Postgres/Redis (docker compose), migrações,
  seed (Carlos e família Ramos) e o motor em segundo plano, com log em arquivo.

.DESCRIPTION
  Compatível com Windows PowerShell 5.1. Rode a partir de qualquer pasta:
      powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1
  Para parar só o motor (o banco continua de pé, com os dados):
      powershell -ExecutionPolicy Bypass -File D:\LivingWorld\server-data\tools\dev-up.ps1 -Stop

  Segurança:
  - NUNCA imprime o token (LW_BRIDGE_TOKEN): só diz se ele parece configurado.
  - NUNCA roda "docker compose down -v" (isso apagaria o banco). Para desligar o banco sem
    perder dados use "docker compose stop" (veja o roteiro, seção Rollback).
  - Só encerra um processo se tiver CERTEZA de que é o motor deste repositório: node.exe, linha
    de comando com o dist\main.js desta pasta e o mesmo horário de início gravado no engine.pid.
    PID velho ou de outro processo: apaga o engine.pid e não mata nada.

  Arquivos gerados (fora do git): engine\logs\engine.log, engine\logs\engine.err.log e
  engine\logs\engine.pid (PID e horário de início do processo).

  Voz no jogo: com LW_VOICE_ENABLED=true, LW_WHISPER_EXE e LW_WHISPER_MODEL no engine\.env, sobe
  também o whisper-server (microfone -> texto) na porta de LW_VOICE_WHISPER_URL (padrão 4200), com
  log em engine\logs\whisper.log e PID em engine\logs\whisper.pid. O -Stop para os dois.
#>
param(
    [switch]$Stop,
    # Pula "npm ci" quando node_modules já existe (padrão). Use -Install para forçar.
    [switch]$Install,
    # Segundos esperando o motor responder em /v1/health.
    [int]$HealthTimeoutS = 60
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$engine = Join-Path $root 'engine'
$logs = Join-Path $engine 'logs'
$pidFile = Join-Path $logs 'engine.pid'
$mainJs = Join-Path $engine 'dist\main.js'
$port = 4100
$whisperPidFile = Join-Path $logs 'whisper.pid'

function Write-Step([string]$msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Fail([string]$msg) { Write-Host "ERRO: $msg" -ForegroundColor Red; exit 1 }

# Comando externo (docker, npm, node): no PowerShell 5.1, com ErrorActionPreference=Stop, texto em
# stderr vira exceção mesmo com código de saída 0. Aqui o que vale é o $LASTEXITCODE.
function Invoke-Native([scriptblock]$block) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $block } catch { } finally { $ErrorActionPreference = $old }
}

# Caminho completo em nome longo (resolve 8.3 como C:\Users\VICTOR~1\...); $null se não existir.
function Get-LongPath([string]$path) {
    if (-not ('LwPath' -as [type])) {
        Add-Type -Namespace '' -Name 'LwPath' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint GetLongPathName(string shortPath, System.Text.StringBuilder longPath, uint bufferSize);
'@
    }
    try { $full = [IO.Path]::GetFullPath($path) } catch { return $null }
    if (-not (Test-Path -LiteralPath $full)) { return $null }
    $sb = New-Object System.Text.StringBuilder 1024
    $n = [LwPath]::GetLongPathName($full, $sb, [uint32]$sb.Capacity)
    if ($n -eq 0 -or $n -gt $sb.Capacity) { return $full }
    return $sb.ToString()
}

# O processo do PID gravado é MESMO o motor deste repositório?
function Get-OwnEngineProcess {
    if (-not (Test-Path $pidFile)) { return $null }
    $raw = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if (-not $raw) { return $null }
    $parts = $raw -split '\|', 2
    $enginePid = 0
    if (-not [int]::TryParse($parts[0], [ref]$enginePid)) { return $null }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $enginePid" -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    if ($proc.Name -ne 'node.exe') { return $null }
    # O argumento do node tem de ser o dist\main.js DESTA pasta. Os caminhos são normalizados
    # (nome longo, sem 8.3 como VICTOR~1) antes de comparar.
    if (-not $proc.CommandLine) { return $null }
    $m = [regex]::Match($proc.CommandLine, '"([^"]*main\.js)"|(\S*main\.js)')
    if (-not $m.Success) { return $null }
    $arg = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
    $argLong = Get-LongPath $arg
    $ownLong = Get-LongPath $mainJs
    if (-not $argLong -or -not $ownLong) { return $null }
    if (-not [string]::Equals($argLong, $ownLong, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if ($parts.Count -eq 2) {
        $saved = [datetime]::MinValue
        $ok = [datetime]::TryParse($parts[1], [Globalization.CultureInfo]::InvariantCulture,
            [Globalization.DateTimeStyles]::RoundtripKind, [ref]$saved)
        if (-not $ok) { return $null }
        $diff = [math]::Abs(($proc.CreationDate.ToUniversalTime() - $saved.ToUniversalTime()).TotalSeconds)
        if ($diff -gt 2) { return $null } # PID reaproveitado por outro processo
    }
    return $proc
}

function Stop-Engine {
    if (-not (Test-Path $pidFile)) { Write-Host 'Motor não estava rodando (sem engine.pid).'; return }
    $proc = Get-OwnEngineProcess
    if ($proc) {
        Stop-Process -Id $proc.ProcessId -Force -Confirm:$false
        Write-Host "Motor parado (PID $($proc.ProcessId))."
    } else {
        Write-Host 'engine.pid antigo (o processo já não existe ou não é o motor deste repositório); só removi o arquivo.'
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

# Valor de uma chave do engine\.env (sem aspas); $null se não houver. Nunca usar para o token.
function Get-EnvValue([string]$name) {
    $file = Join-Path $engine '.env'
    if (-not (Test-Path $file)) { return $null }
    $line = Select-String -Path $file -Pattern ('^\s*' + [regex]::Escape($name) + '\s*=') | Select-Object -Last 1
    if (-not $line) { return $null }
    $v = ($line.Line -split '=', 2)[1].Trim().Trim('"')
    if ($v -eq '') { return $null }
    return $v
}

# whisper-server deste script: o PID gravado, com o mesmo executável.
function Stop-Whisper {
    if (-not (Test-Path $whisperPidFile)) { return }
    $raw = (Get-Content $whisperPidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    $parts = "$raw" -split '\|', 2
    $wpid = 0
    if ([int]::TryParse($parts[0], [ref]$wpid)) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $wpid" -ErrorAction SilentlyContinue
        if ($proc -and $parts.Count -eq 2 -and $proc.ExecutablePath -and
            [string]::Equals((Get-LongPath $proc.ExecutablePath), (Get-LongPath $parts[1]), [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $wpid -Force -Confirm:$false
            Write-Host "whisper-server parado (PID $wpid)."
        }
    }
    Remove-Item $whisperPidFile -Force -ErrorAction SilentlyContinue
}

if ($Stop) { Stop-Engine; Stop-Whisper; exit 0 }

# --- 1. Pré-requisitos ------------------------------------------------------------------------
Write-Step 'Conferindo Docker e Node'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail 'Docker não encontrado. Instale e abra o Docker Desktop.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js não encontrado (precisa da versão 24).' }
Invoke-Native { docker info *> $null }
if ($LASTEXITCODE -ne 0) { Fail 'O Docker não está rodando. Abra o Docker Desktop e espere a baleia ficar verde.' }
$nodeVersion = $null
Invoke-Native { $script:nodeVersion = (node -p "process.versions.node.split('.')[0]") }
$nodeMajor = 0
[void][int]::TryParse(("$nodeVersion").Trim(), [ref]$nodeMajor)
if ($nodeMajor -lt 24) { Fail "Node $nodeMajor encontrado; o motor precisa do Node 24 ou mais novo." }

# --- 2. engine\.env (sem mostrar o token) -----------------------------------------------------
$envFile = Join-Path $engine '.env'
if (-not (Test-Path $envFile)) {
    Fail "Falta engine\.env. Copie engine\.env.example para engine\.env e troque o LW_BRIDGE_TOKEN (veja o roteiro, passo 2)."
}
$tokenLine = Select-String -Path $envFile -Pattern '^\s*LW_BRIDGE_TOKEN\s*=' | Select-Object -First 1
if (-not $tokenLine) { Fail 'engine\.env não tem a linha LW_BRIDGE_TOKEN=...' }
$tokenValue = ($tokenLine.Line -split '=', 2)[1].Trim().Trim('"')
if ($tokenValue.Length -lt 32 -or $tokenValue -match 'troque|CHANGE_ME|exemplo|example') {
    Fail 'O LW_BRIDGE_TOKEN do engine\.env ainda é o de exemplo ou tem menos de 32 caracteres. Gere um token novo (roteiro, passo 2).'
}
$tokenValue = $null
$tokenLine = $null
Write-Host 'engine\.env encontrado e LW_BRIDGE_TOKEN configurado (valor não exibido).'

# --- 3. Banco (Postgres) e Redis --------------------------------------------------------------
Write-Step 'Subindo Postgres e Redis (docker compose up -d --wait)'
Push-Location $root
try {
    Invoke-Native { docker compose up -d --wait }
    if ($LASTEXITCODE -ne 0) { Fail 'docker compose up falhou. Veja a mensagem acima.' }
} finally { Pop-Location }

# --- 4. Dependências, migrações e seed --------------------------------------------------------
Push-Location $engine
try {
    if ($Install -or -not (Test-Path (Join-Path $engine 'node_modules'))) {
        Write-Step 'Instalando dependências do motor (npm ci)'
        Invoke-Native { npm ci --no-audit --no-fund }
        if ($LASTEXITCODE -ne 0) { Fail 'npm ci falhou.' }
    }
    Write-Step 'Aplicando migrações (npm run migrate)'
    Invoke-Native { npm run migrate }
    if ($LASTEXITCODE -ne 0) { Fail 'As migrações falharam. Veja a mensagem acima.' }
    Write-Step 'Criando o Carlos e a família Ramos (npm run seed, pode repetir sem problema)'
    Invoke-Native { npm run seed }
    if ($LASTEXITCODE -ne 0) { Fail 'O seed falhou. Veja a mensagem acima.' }
    Write-Step 'Compilando o motor (npm run build)'
    Invoke-Native { npm run build }
    if ($LASTEXITCODE -ne 0) { Fail 'A compilação falhou.' }
} finally { Pop-Location }

# --- 4b. whisper-server (voz no jogo, opcional) -----------------------------------------------
$voiceOn = (Get-EnvValue 'LW_VOICE_ENABLED') -in @('true', '1')
$whisperExe = Get-EnvValue 'LW_WHISPER_EXE'
$whisperModel = Get-EnvValue 'LW_WHISPER_MODEL'
if ($voiceOn -and $whisperExe -and $whisperModel) {
    $whisperUrl = Get-EnvValue 'LW_VOICE_WHISPER_URL'
    $whisperPort = 4200
    if ($whisperUrl) { try { $whisperPort = ([Uri]$whisperUrl).Port } catch { } }
    if (-not (Test-Path -LiteralPath $whisperExe)) { Fail "LW_WHISPER_EXE não existe: $whisperExe" }
    if (-not (Test-Path -LiteralPath $whisperModel)) { Fail "LW_WHISPER_MODEL não existe: $whisperModel" }
    $busy = Get-NetTCPConnection -LocalPort $whisperPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($busy) {
        Write-Host "Porta $whisperPort já em uso: o whisper-server já deve estar rodando; não subo outro."
    } else {
        Stop-Whisper
        New-Item -ItemType Directory -Force -Path $logs | Out-Null
        Write-Step "Iniciando o whisper-server na porta $whisperPort (log em engine\logs\whisper.log)"
        $wargs = @('-m', "`"$whisperModel`"", '-l', 'pt', '--host', '127.0.0.1', '--port', "$whisperPort")
        $wp = Start-Process -FilePath $whisperExe -ArgumentList $wargs -WorkingDirectory (Split-Path -Parent $whisperExe) `
            -RedirectStandardOutput (Join-Path $logs 'whisper.log') -RedirectStandardError (Join-Path $logs 'whisper.err.log') `
            -WindowStyle Hidden -PassThru
        Set-Content -Path $whisperPidFile -Value ("{0}|{1}" -f $wp.Id, $whisperExe) -Encoding utf8
    }
} elseif ($voiceOn) {
    Write-Host 'Voz ligada sem LW_WHISPER_EXE/LW_WHISPER_MODEL no engine\.env: microfone sem transcrição (o NPC fala mesmo assim).'
}

# --- 5. Motor em segundo plano ----------------------------------------------------------------
if (Test-Path $pidFile) {
    Write-Step 'Parando o motor que já estava rodando'
    Stop-Engine
}
# Porta ocupada por outro processo (motor antigo sem engine.pid, mock do motor...): não sobe por
# cima, senão o health responderia pelo processo antigo e o novo morreria com EADDRINUSE.
$listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listen) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($listen.OwningProcess)" -ErrorAction SilentlyContinue
    $who = if ($owner) { "$($owner.Name) (PID $($owner.ProcessId))" } else { "PID $($listen.OwningProcess)" }
    Fail "A porta $port já está em uso por $who. Feche esse programa (ex.: um motor antigo ou o mock do motor) e rode de novo."
}
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$out = Join-Path $logs 'engine.log'
$err = Join-Path $logs 'engine.err.log'
Write-Step "Iniciando o motor em segundo plano (log em $out)"
# Caminho absoluto do main.js na linha de comando: é o que o -Stop confere antes de encerrar.
$proc = Start-Process -FilePath 'node' -ArgumentList "`"$mainJs`"" -WorkingDirectory $engine `
    -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden -PassThru
$started = (Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)" -ErrorAction SilentlyContinue).CreationDate
if (-not $started) { $started = $proc.StartTime }
Set-Content -Path $pidFile -Value ("{0}|{1}" -f $proc.Id, $started.ToUniversalTime().ToString('o')) -Encoding ascii

# --- 6. Espera o /v1/health -------------------------------------------------------------------
$ok = $false
$h = $null
for ($i = 0; $i -lt $HealthTimeoutS; $i++) {
    Start-Sleep -Seconds 1
    if ($proc.HasExited) { break }
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/health" -TimeoutSec 2
        if ($h.ok) { $ok = $true; break }
    } catch { }
}
if (-not $ok) {
    Write-Host "O motor não respondeu em $HealthTimeoutS s. Últimas linhas do log de erro:" -ForegroundColor Red
    if (Test-Path $err) { Get-Content $err -Tail 20 }
    if (Test-Path $out) { Get-Content $out -Tail 20 }
    exit 1
}
Write-Host ''
Write-Host "Motor no ar: http://127.0.0.1:$port/v1/health  (versão $($h.version), hora virtual $($h.virtual_time))" -ForegroundColor Green
Write-Host "PID $($proc.Id). Para parar: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Stop"
