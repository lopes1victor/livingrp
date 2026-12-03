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

  Arquivos gerados (fora do git): engine\logs\engine.log, engine\logs\engine.err.log e
  engine\logs\engine.pid.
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

function Write-Step([string]$msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Fail([string]$msg) { Write-Host "ERRO: $msg" -ForegroundColor Red; exit 1 }

function Stop-Engine {
    if (-not (Test-Path $pidFile)) { Write-Host 'Motor não estava rodando (sem engine.pid).'; return }
    $enginePid = Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($enginePid) {
        $proc = Get-Process -Id $enginePid -ErrorAction SilentlyContinue
        if ($proc) {
            Stop-Process -Id $enginePid -Force -Confirm:$false
            Write-Host "Motor parado (PID $enginePid)."
        } else {
            Write-Host 'Motor já não estava rodando.'
        }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

if ($Stop) { Stop-Engine; exit 0 }

# --- 1. Pré-requisitos ------------------------------------------------------------------------
Write-Step 'Conferindo Docker e Node'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail 'Docker não encontrado. Abra o Docker Desktop.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js não encontrado (precisa da versão 24).' }
& docker info *> $null
if ($LASTEXITCODE -ne 0) { Fail 'O Docker não está rodando. Abra o Docker Desktop e espere ele ficar verde.' }
$nodeMajor = [int]((& node -p "process.versions.node.split('.')[0]").Trim())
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
Write-Host 'engine\.env encontrado e LW_BRIDGE_TOKEN configurado (valor não exibido).'

# --- 3. Banco (Postgres) e Redis --------------------------------------------------------------
Write-Step 'Subindo Postgres e Redis (docker compose up -d --wait)'
Push-Location $root
try {
    & docker compose up -d --wait
    if ($LASTEXITCODE -ne 0) { Fail 'docker compose up falhou. Veja a mensagem acima.' }
} finally { Pop-Location }

# --- 4. Dependências, migrações e seed --------------------------------------------------------
Push-Location $engine
try {
    if ($Install -or -not (Test-Path (Join-Path $engine 'node_modules'))) {
        Write-Step 'Instalando dependências do motor (npm ci)'
        & npm ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { Fail 'npm ci falhou.' }
    }
    Write-Step 'Aplicando migrações (npm run migrate)'
    & npm run migrate
    if ($LASTEXITCODE -ne 0) { Fail 'As migrações falharam. Veja a mensagem acima.' }
    Write-Step 'Criando o Carlos e a família Ramos (npm run seed, pode repetir sem problema)'
    & npm run seed
    if ($LASTEXITCODE -ne 0) { Fail 'O seed falhou. Veja a mensagem acima.' }
    Write-Step 'Compilando o motor (npm run build)'
    & npm run build
    if ($LASTEXITCODE -ne 0) { Fail 'A compilação falhou.' }
} finally { Pop-Location }

# --- 5. Motor em segundo plano ----------------------------------------------------------------
if (Test-Path $pidFile) {
    Write-Step 'Parando o motor que já estava rodando'
    Stop-Engine
}
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$out = Join-Path $logs 'engine.log'
$err = Join-Path $logs 'engine.err.log'
Write-Step "Iniciando o motor em segundo plano (log em $out)"
$proc = Start-Process -FilePath 'node' -ArgumentList 'dist/main.js' -WorkingDirectory $engine `
    -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden -PassThru
Set-Content -Path $pidFile -Value $proc.Id -Encoding ascii

# --- 6. Espera o /v1/health -------------------------------------------------------------------
$ok = $false
for ($i = 0; $i -lt $HealthTimeoutS; $i++) {
    Start-Sleep -Seconds 1
    if ($proc.HasExited) { break }
    try {
        $h = Invoke-RestMethod -Uri 'http://127.0.0.1:4100/v1/health' -TimeoutSec 2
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
Write-Host "Motor no ar: http://127.0.0.1:4100/v1/health  (versão $($h.version), hora virtual $($h.virtual_time))" -ForegroundColor Green
Write-Host "PID $($proc.Id). Para parar: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Stop"
