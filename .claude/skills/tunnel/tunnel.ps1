# Ouvre, retrouve ou ferme un tunnel public HTTPS (Cloudflare, sans compte) vers le serveur Optymo local.
# powershell -NoProfile -ExecutionPolicy Bypass -File tunnel.ps1 [status|start|stop|install] [port]
param(
  [ValidateSet("status", "start", "stop", "install")][string]$Action = "status",
  [ValidateRange(1, 65535)][int]$Port = 8000
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$data = Join-Path (Resolve-Path "$PSScriptRoot\..\..\..").Path "data"
$exe = Join-Path $data "cloudflared.exe"
$log = Join-Path $data "tunnel.log"
$source = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"

# Le journal est dans la ligne de commande : un tunnel lancé depuis un autre worktree est retrouvé avec son adresse.
function Get-Tunnel {
  Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" |
    Where-Object { $_.CommandLine -match '--url http://127\.0\.0\.1:(\d+) --logfile "([^"]+)"' } |
    ForEach-Object {
      $p = [int]$Matches[1]
      $text = [string](Get-Content $Matches[2] -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) # vide juste après le lancement
      [pscustomobject]@{
        Id = $_.ProcessId
        Port = $p
        # api.trycloudflare.com est le service de Cloudflare, cité dans ses messages d'erreur.
        Url = [regex]::Match($text, 'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com').Value
        Ready = $text -match 'Registered tunnel connection'
        Depuis = $_.CreationDate.ToString('dd/MM HH:mm')
      }
    }
}

function Show-Tunnel($t) {
  $url = if ($t.Url) { $t.Url } else { "adresse inconnue" }
  $state = if ($t.Ready) { "" } else { ", pas encore relié à Cloudflare" }
  "$url -> http://localhost:$($t.Port), PID $($t.Id), depuis $($t.Depuis)$state"
}

function Test-Optymo([int]$p) {
  try { (Invoke-WebRequest "http://127.0.0.1:$p/api/bus" -UseBasicParsing -TimeoutSec 10).StatusCode -eq 200 } catch { $false }
}

function Start-Tunnel([int]$p) {
  $installed = Get-Command cloudflared -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $bin = if (Test-Path $exe) { $exe } elseif ($installed) { $installed.Source } else { throw "cloudflared est absent : lancer d'abord install." }
  # Ne jamais publier par erreur un autre service de ce PC.
  if (-not (Test-Optymo $p)) { throw "Aucun serveur Optymo ne répond sur le port $p : l'allumer d'abord (/server start)." }
  if (Test-Path $log) { Remove-Item $log -Force }
  # Win32_Process.Create : le tunnel survit à la fin de la commande et de la session.
  $r = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{
    CommandLine = "`"$bin`" tunnel --no-autoupdate --url http://127.0.0.1:$p --logfile `"$log`""
    CurrentDirectory = $data
    ProcessStartupInformation = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  }
  if ($r.ReturnValue) { throw "Lancement impossible (code $($r.ReturnValue))." }
  $limit = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $limit) {
    Start-Sleep -Milliseconds 500
    $t = Get-Tunnel | Where-Object Id -eq $r.ProcessId
    if (-not $t) { break }
    if ($t.Url -and $t.Ready) { return "Ouvert : $(Show-Tunnel $t). Journal : $log" }
  }
  # Un tunnel qui n'a pas abouti ne doit pas s'ouvrir plus tard, sans que personne le sache.
  Stop-Process -Id $r.ProcessId -Force -ErrorAction SilentlyContinue
  if (Test-Path $log) { Get-Content $log -Tail 10 -Encoding UTF8 }
  throw "Le tunnel ne s'est pas ouvert. Journal : $log"
}

try {
  $tunnels = @(Get-Tunnel)
  switch ($Action) {
    "status" {
      if ($tunnels) { $tunnels | ForEach-Object { Show-Tunnel $_ } } else { "Aucun tunnel ouvert." }
    }
    "start" {
      if ($tunnels) {
        "Déjà ouvert, rien lancé :"
        $tunnels | ForEach-Object { Show-Tunnel $_ }
      } else { Start-Tunnel $Port }
    }
    "stop" {
      # Tous : aucun site ne doit rester public par oubli.
      if (-not $tunnels) { "Aucun tunnel à fermer." }
      foreach ($t in $tunnels) {
        $p = Get-Process -Id $t.Id
        Stop-Process -InputObject $p -Force
        if (-not $p.WaitForExit(10000)) { throw "Le PID $($t.Id) ne s'arrête pas : le site est encore public." }
        "Fermé : $(Show-Tunnel $t)"
      }
    }
    "install" {
      if (Test-Path $exe) { "Déjà présent : $exe"; break }
      New-Item -ItemType Directory -Force $data | Out-Null
      & curl.exe -fsSL --max-time 300 -o "$exe.part" $source
      if ($LASTEXITCODE) { Remove-Item "$exe.part" -ErrorAction SilentlyContinue; throw "Téléchargement impossible (curl : code $LASTEXITCODE)." }
      Move-Item "$exe.part" $exe
      "Installé : $exe ($(& $exe --version))"
    }
  }
} catch {
  "ERREUR : $($_.Exception.Message)"
  exit 1
}
