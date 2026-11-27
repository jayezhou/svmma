@echo off
rem h3ctl shim: locates node itself, so it works even when node is not on PATH.
setlocal enabledelayedexpansion
set "NODE_EXE="

if defined H3CTL_NODE set "NODE_EXE=%H3CTL_NODE%"

if not defined NODE_EXE (
  set "PRIMARY=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  if exist "!PRIMARY!" set "NODE_EXE=!PRIMARY!"
)

if not defined NODE_EXE (
  for /d %%d in ("%USERPROFILE%\.dsh\dsh-runtimes\*") do (
    if exist "%%d\dependencies\node\bin\node.exe" set "NODE_EXE=%%d\dependencies\node\bin\node.exe"
  )
)

if not defined NODE_EXE (
  for %%n in (node.exe) do if not "%%~$PATH:n"=="" set "NODE_EXE=%%~$PATH:n"
)

if not defined NODE_EXE (
  echo h3ctl: node not found. Install Node 20+ or set H3CTL_NODE to node.exe 1>&2
  exit /b 1
)

"%NODE_EXE%" "%~dp0h3ctl.mjs" %*
exit /b %ERRORLEVEL%
