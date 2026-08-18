@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "ADAPTER=%SCRIPT_DIR%codex-taskboard-mcp.mjs"
set "MCP_ARGS=%*"

if defined CODEX_TASKBOARD_NODE (
  call :run "%CODEX_TASKBOARD_NODE%"
  exit /b %errorlevel%
)

call :try "%LOCALAPPDATA%\Programs\Codex Taskboard\node.exe"
if not errorlevel 1 exit /b 0
call :try "%LOCALAPPDATA%\Codex Taskboard\node.exe"
if not errorlevel 1 exit /b 0

where node.exe >nul 2>nul
if not errorlevel 1 (
  for /f "delims=" %%N in ('where node.exe') do (
    call :try "%%N"
    if not errorlevel 1 exit /b 0
  )
)

echo Codex Taskboard MCP requires the signed Desktop bundled Node or Node.js 22.5+. Run "taskboard doctor" for the absolute signed-helper fallback. 1>&2
exit /b 78

:try
if not exist "%~1" exit /b 1
"%~1" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a^>22^|^|(a===22^&^&b^>=5)?0:1)" >nul 2>nul
if errorlevel 1 exit /b 1
"%~1" "%ADAPTER%" %MCP_ARGS%
exit /b %errorlevel%

:run
if not exist "%~1" (
  echo CODEX_TASKBOARD_NODE must point to Node.js 22.5 or newer. 1>&2
  exit /b 78
)
"%~1" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a^>22^|^|(a===22^&^&b^>=5)?0:1)" >nul 2>nul
if errorlevel 1 (
  echo CODEX_TASKBOARD_NODE must point to Node.js 22.5 or newer. 1>&2
  exit /b 78
)
"%~1" "%ADAPTER%" %MCP_ARGS%
exit /b %errorlevel%
