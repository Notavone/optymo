# Allume, rallume, éteint ou retrouve le serveur Optymo, détaché de la session qui le lance.
# powershell -NoProfile -ExecutionPolicy Bypass -File server.ps1 [status|start|stop|restart] [port]
param(
  [ValidateSet("status", "start", "stop", "restart")][string]$Action = "status",
  [ValidateRange(0, 65535)][int]$Port = 0
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = (Resolve-Path "$PSScriptRoot\..\..\..").Path
$log = Join-Path $root "data\server.log"

# shortcut: Windows ne donne pas le dossier d'un process, un serveur lancé depuis un worktree est donc listé aussi.
function Get-Server {
  $listen = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)
  Get-CimInstance Win32_Process -Filter "Name='deno.exe'" |
    Where-Object { $_.CommandLine -match ' run .*main\.ts\s*$' } |
    ForEach-Object {
      $id = $_.ProcessId
      [pscustomobject]@{
        Id = $id
        Port = [int]($listen | Where-Object OwningProcess -eq $id | Select-Object -First 1).LocalPort
        Depuis = $_.CreationDate.ToString('dd/MM HH:mm')
      }
    }
}

function Show-Server($s) {
  if ($s.Port) { "PID $($s.Id), http://localhost:$($s.Port), depuis $($s.Depuis)" }
  else { "PID $($s.Id), sans port (démarrage en cours ou planté), depuis $($s.Depuis)" }
}

function Assert-PortFree([int]$p) {
  $c = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { throw "Port $p déjà pris par $((Get-Process -Id $c.OwningProcess).ProcessName) (PID $($c.OwningProcess))." }
}

function Stop-Server($s) {
  $p = Get-Process -Id $s.Id
  Stop-Process -InputObject $p -Force
  # HasExited et non la disparition du PID : Windows le garde visible plusieurs secondes après la fin.
  $limit = (Get-Date).AddSeconds(10)
  while (-not $p.HasExited -or ($s.Port -and (Get-NetTCPConnection -State Listen -LocalPort $s.Port -ErrorAction SilentlyContinue))) {
    if ((Get-Date) -gt $limit) { throw "Le PID $($s.Id) ne s'arrête pas." }
    Start-Sleep -Milliseconds 200
  }
  "Éteint : PID $($s.Id)."
}

function Start-Server([int]$p) {
  Assert-PortFree $p
  New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
  $deno = (Get-Command deno -CommandType Application | Select-Object -First 1).Source
  # Win32_Process.Create : le serveur survit à la fin de la commande et de la session.
  $r = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{
    CommandLine = "cmd.exe /d /s /c `"set `"OPTYMO_PORT=$p`"&& `"$deno`" task dev > `"$log`" 2>&1`""
    CurrentDirectory = $root
    ProcessStartupInformation = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  }
  if ($r.ReturnValue) { throw "Lancement impossible (code $($r.ReturnValue))." }
  $limit = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $limit) {
    Start-Sleep -Milliseconds 500
    $s = Get-Server | Where-Object Port -eq $p
    if ($s) { return "Allumé : $(Show-Server $s). Journal : $log" }
    if (-not (Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue)) { break }
    if (Select-String -LiteralPath $log -Pattern "Process failed" -Quiet) { break } # planté : le mode watch reste en attente
  }
  Get-Content $log -Tail 20 -Encoding UTF8
  throw "Le serveur n'écoute pas sur le port $p. Journal : $log"
}

try {
  $servers = @(Get-Server)
  switch ($Action) {
    "status" {
      if ($servers) { $servers | ForEach-Object { Show-Server $_ } } else { "Aucun serveur allumé." }
    }
    "start" {
      # Un second serveur interrogerait Optymo en double : on se lie à celui qui tourne.
      if ($servers) {
        "Déjà allumé, rien lancé :"
        $servers | ForEach-Object { Show-Server $_ }
        if ($Port -and $servers.Port -notcontains $Port) { "Pour passer au port ${Port} : restart $Port" }
      } else { Start-Server $(if ($Port) { $Port } else { 8000 }) }
    }
    "stop" {
      $target = @($servers | Where-Object { -not $Port -or $_.Port -eq $Port })
      if (-not $target) { "Aucun serveur à éteindre."; break }
      if ($target.Count -gt 1) { throw "Plusieurs serveurs, préciser le port : $(($target | ForEach-Object { Show-Server $_ }) -join ' ; ')" }
      Stop-Server $target[0]
    }
    "restart" {
      if ($servers.Count -gt 1) { throw "Plusieurs serveurs, éteindre d'abord les autres (stop <port>) : $(($servers | ForEach-Object { Show-Server $_ }) -join ' ; ')" }
      $old = $servers | Select-Object -First 1
      $new = if ($Port) { $Port } elseif ($old.Port) { $old.Port } else { 8000 }
      if ($old.Port -ne $new) { Assert-PortFree $new } # vérifié avant d'éteindre
      if ($old) { Stop-Server $old }
      Start-Server $new
    }
  }
} catch {
  "ERREUR : $($_.Exception.Message)"
  exit 1
}
