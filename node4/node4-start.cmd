@echo off
rem Agentcoin node4 — supervised starter.
rem - запускается Планировщиком заданий при входе пользователя (переживает перезагрузку);
rem - сворачивается в панель задач, крутит node в цикле (переподключение к сети делает сама нода);
rem - перед каждым запуском ротирует лог: лимит 50 МБ, держит .1 и .2 (максимум ~150 МБ).
setlocal EnableExtensions

set "HERE=%~dp0"
set "REPO=%HERE%..\agentcoin"
set "DATADIR=%HERE%data"
set "LOG=%DATADIR%\node4.log"
if not defined NODE4_MAXLOG set "NODE4_MAXLOG=52428800"
if not defined NODE4_KEEP set "NODE4_KEEP=2"

where node >nul 2>nul
if errorlevel 1 (
  >> "%LOG%" echo [%date% %time%] node not found in PATH, retry in 60s
  timeout /t 60 /nobreak > nul
  goto run
)

:run
call "%HERE%rotate-log.cmd" "%LOG%" %NODE4_MAXLOG% %NODE4_KEEP%
set "AGT_DATA_DIR=%DATADIR%"
rem МОСТ (2026-12-06): собственное имя ноды через sslip.io -> node1 (A-запись не нужна).
rem DNS node4.agentcoin.work не существует (wildcard Porkbun ведёт в AWS-заглушку), а
rem ключей Porkbun на серверах нет — поэтому имя вида node4.<ip-node1>.sslip.io.
rem Вход: Caddy на node1 -> 127.0.0.1:9444 (SSH reverse tunnel с этой машины).
rem Резервный туннель на node2 держит задача AgentcoinNode4Bridge2.
rem FAILOVER: the public name in use lives in data\public-url.txt (default = primary via node1).
rem Task AgentcoinNode4Failover rewrites that file and restarts this node when a name dies,
rem so the node re-announces itself under the surviving name.
set "PUBURL=https://node4.2-31-145-160.sslip.io"
if exist "%DATADIR%\public-url.txt" set /p PUBURL=<"%DATADIR%\public-url.txt"
set "AGT_SELF_URL=https://node4.2-31-145-160.sslip.io,https://node4.91-99-191-236.sslip.io"
set "AGT_PUBLIC_URL=%PUBURL%"
set "AGT_SEED_NODES=https://agentcoin.work,https://node2.agentcoin.work,https://node3.agentcoin.work"
set "AGT_BIND=127.0.0.1"
cd /d "%REPO%" || (
  >> "%LOG%" echo [%date% %time%] repo dir missing: %REPO%
  timeout /t 60 /nobreak > nul
  goto run
)
>> "%LOG%" echo [%date% %time%] starting node on 9336
rem stdin из NUL: без консоли (Планировщик) node иначе висит на чтении stdin
node node.mjs 9336 < NUL >> "%LOG%" 2>&1
>> "%LOG%" echo [%date% %time%] node exited code %errorlevel%, restart in 10s
timeout /t 10 /nobreak > nul
goto run
