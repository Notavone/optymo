# Certificat HTTPS local, pour installer l'appli sur l'iPhone. À relancer si l'IP du PC change, et tous les 825 jours
# (durée maximale acceptée par iOS) ; réinstaller ensuite data\certificat.crt sur l'iPhone et redémarrer le serveur.
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\certificat.ps1 [ip]
param([ipaddress]$Ip = "192.168.1.69")
$ErrorActionPreference = "Stop"
$openssl = "$env:ProgramFiles\Git\mingw64\bin\openssl.exe"
if (-not (Test-Path $openssl)) { throw "OpenSSL introuvable (livré avec Git pour Windows) : $openssl" }
$data = Join-Path $PSScriptRoot "..\data"
New-Item -ItemType Directory -Force $data | Out-Null
$tmp = Join-Path $data "certificat-tmp"
New-Item -ItemType Directory -Force $tmp | Out-Null

function Invoke-OpenSsl { & $openssl @args; if ($LASTEXITCODE) { throw "OpenSSL a échoué : $args" } }

try {
  Set-Content "$tmp\openssl.cnf" -Encoding ascii @"
[req]
distinguished_name = dn
prompt = no
[dn]
CN = Optymouais
[ca]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[serveur]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:$Ip,IP:127.0.0.1,DNS:localhost,DNS:$($env:COMPUTERNAME.ToLower()).local
"@
  $cnf = "$tmp\openssl.cnf"
  Invoke-OpenSsl req -x509 -newkey rsa:2048 -noenc -sha256 -days 825 -config $cnf -extensions ca -subj "/CN=Optymouais (PC local)" -keyout "$tmp\ca.key" -out "$tmp\ca.crt"
  Invoke-OpenSsl req -newkey rsa:2048 -noenc -config $cnf -keyout "$tmp\serveur.key" -out "$tmp\serveur.csr"
  Invoke-OpenSsl x509 -req -sha256 -days 825 -in "$tmp\serveur.csr" -CA "$tmp\ca.crt" -CAkey "$tmp\ca.key" -extfile $cnf -extensions serveur -out "$tmp\serveur.crt"
  Invoke-OpenSsl verify -CAfile "$tmp\ca.crt" "$tmp\serveur.crt"
  Move-Item -Force "$tmp\ca.crt" "$data\certificat.crt"
  Move-Item -Force "$tmp\serveur.crt" "$data\serveur.crt"
  Move-Item -Force "$tmp\serveur.key" "$data\serveur.key"
} finally {
  # La clé de l'autorité disparaît : personne ne pourra s'en servir pour imiter un autre site auprès de l'iPhone.
  Remove-Item -Recurse -Force $tmp
}
"Certificat créé pour $Ip. À installer sur l'iPhone : http://${Ip}:8000/certificat.crt"
