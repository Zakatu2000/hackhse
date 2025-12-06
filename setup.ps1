<#
  SoftUp MVP setup helper
  -----------------------
  1) Проверяет наличие Node.js / npm
  2) Устанавливает зависимости (npm install)
  3) Инициализирует базу (init_db.js), если нет database.sqlite

  Запуск:
    powershell -ExecutionPolicy Bypass -File .\setup.ps1
#>

$ErrorActionPreference = 'Stop'

Write-Host "🚀 SoftUp – автоматическая подготовка окружения" -ForegroundColor Cyan

function Require-Command {
  param([string]$CommandName)

  if (-not (Get-Command $CommandName -ErrorAction SilentlyContinue)) {
    Write-Host "❌ Не найдено: $CommandName" -ForegroundColor Red
    Write-Host "   Установи Node.js LTS (https://nodejs.org/) и запусти скрипт снова."
    exit 1
  }
}

Require-Command node
Require-Command npm

# Переходим в директорию скрипта
Set-Location -Path $PSScriptRoot

Write-Host "`n📦 Установка npm-зависимостей..." -ForegroundColor Yellow
npm install

# Подготовка .env
if (-not (Test-Path ".env")) {
  if (Test-Path "env.sample") {
    Copy-Item "env.sample" ".env"
    Write-Host "📝 Файл .env создан из env.sample – не забудь вписать реальные ключи." -ForegroundColor Yellow
  } else {
    Write-Host "⚠️ .env не найден. Создай его вручную на базе env.sample." -ForegroundColor Yellow
  }
} else {
  Write-Host "✅ Найден существующий .env" -ForegroundColor Green
}

# Инициализация базы
if (-not (Test-Path "database.sqlite")) {
  Write-Host "`n🗄️  Создание database.sqlite..." -ForegroundColor Yellow
  node .\init_db.js
} else {
  Write-Host "`n🗄️  База уже существует – пропуск." -ForegroundColor Green
}

Write-Host "`n🎉 Готово! Запусти сервер командой: npm start  (или  node server.js)" -ForegroundColor Cyan

