@echo off
cd /d "%~dp0"
if not exist ".dev.vars" (
  echo Set up the local Supabase database and accounts using README.md.
  pause
  exit /b 1
)
call npm.cmd run dev

