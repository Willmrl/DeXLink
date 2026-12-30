@echo off
title DeXLink
cd /d "%~dp0"
if not exist "src-tauri\target\release\dexlink.exe" (
  echo DeXLink Rust surumu ilk kez derleniyor...
  call npm run build
)
start "" "src-tauri\target\release\dexlink.exe"
