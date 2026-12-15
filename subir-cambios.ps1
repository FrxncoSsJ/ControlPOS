param(
  [string]$Mensaje = "Actualizacion ControlPOS $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
)

Set-Location $PSScriptRoot

Write-Host "Preparando cambios para GitHub Pages (FrxncoSsJ/ControlPOS)..." -ForegroundColor Cyan
git add .

$status = git status --porcelain
if (-not $status) {
  Write-Host "No hay cambios nuevos para subir." -ForegroundColor Yellow
  exit 0
}

git commit -m $Mensaje
git push -u origin main

if ($LASTEXITCODE -eq 0) {
  Write-Host "Listo! En ~30-60 segundos se actualizara https://frxncossj.github.io/ControlPOS/" -ForegroundColor Green
} else {
  Write-Host "No se pudo subir automaticamente. Si es la primera vez sincronizando con un repo ya creado en GitHub, ejecuta: git push -u origin main --force" -ForegroundColor Yellow
}
