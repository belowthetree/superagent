@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

set "EXTRACT_ZIP=1"
set "RUN_TYPECHECK=0"
set "FORCE_INSTALL=0"
set "SHOW_HELP=0"
set "SHOULD_PAUSE=0"
set "EXIT_CODE=0"
set "PAUSE_OVERRIDE="
set "BUNDLE_NAME="

call :detect_explorer_launch

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--extract" (
  set "EXTRACT_ZIP=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--no-extract" (
  set "EXTRACT_ZIP=0"
  shift
  goto :parse_args
)
if /i "%~1"=="--typecheck" (
  set "RUN_TYPECHECK=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--install" (
  set "FORCE_INSTALL=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--pause" (
  set "PAUSE_OVERRIDE=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--no-pause" (
  set "PAUSE_OVERRIDE=0"
  shift
  goto :parse_args
)
if /i "%~1"=="--help" (
  set "SHOW_HELP=1"
  shift
  goto :parse_args
)
if /i "%~1"=="-h" (
  set "SHOW_HELP=1"
  shift
  goto :parse_args
)
if "%~1"=="/?" (
  set "SHOW_HELP=1"
  shift
  goto :parse_args
)
echo [错误] 未知参数: %~1
echo.
call :print_usage
set "EXIT_CODE=1"
goto :fail

:args_done
if defined PAUSE_OVERRIDE set "SHOULD_PAUSE=%PAUSE_OVERRIDE%"

if "%SHOW_HELP%"=="1" (
  call :print_usage
  set "EXIT_CODE=0"
  goto :done
)

echo ============================================================
echo  Superagent Windows 便携包构建脚本
echo ============================================================
echo.

REM 检查必要工具链
call :require_tool node "请先安装 Node.js >= 22 并确保已加入 PATH。"
if errorlevel 1 goto :fail
call :require_tool pnpm "请先安装 pnpm 并确保已加入 PATH。"
if errorlevel 1 goto :fail
call :require_tool tar "未找到 Windows 内置 tar 命令，无法打包便携包。"
if errorlevel 1 goto :fail

node "scripts\build-native-hook.mjs" --check-compiler
node "scripts\build-native-core.mjs" --check-compiler

REM 检查是否有正在运行的实例占用原生二进制文件
for %%P in (superagent.exe superagent-runtime.exe sa-key-hook.exe sa-native-core.exe) do (
  tasklist /FI "IMAGENAME eq %%P" /NH 2>nul | find /i "%%P" >nul
  if not errorlevel 1 (
    echo [警告] 检测到 %%P 正在运行，建议先退出运行中的实例以免文件被占用（sa-native-core.exe 请一并检查残留 --watch 守卫进程）。
  )
)

REM [1/5] 安装依赖
echo.
echo [1/5] 检查项目依赖...
if "%FORCE_INSTALL%"=="1" goto :do_install
if not exist "node_modules" goto :do_install
echo 跳过依赖安装（已存在 node_modules；如需强制重装请加 --install）。
goto :step2

:do_install
echo 正在执行 pnpm install --frozen-lockfile ...
call pnpm install --frozen-lockfile
if errorlevel 1 (
  echo [错误] 依赖安装失败。
  set "EXIT_CODE=1"
  goto :fail
)

REM [2/5] 检查 Electron 运行时
:step2
echo.
echo [2/5] 检查 Electron 运行时...
if exist "node_modules\electron\dist\electron.exe" (
  echo Electron 运行时已就绪。
  goto :step3
)
echo 未检测到 Electron 二进制，正在下载...
node "node_modules\electron\install.js"
if errorlevel 1 (
  echo [错误] Electron 运行时下载失败。
  set "EXIT_CODE=1"
  goto :fail
)

REM [3/5] 可选类型检查
:step3
echo.
echo [3/5] 类型检查...
if "%RUN_TYPECHECK%"=="1" (
  echo 正在执行 pnpm typecheck ...
  call pnpm typecheck
  if errorlevel 1 (
    echo [错误] 类型检查未通过。
    set "EXIT_CODE=1"
    goto :fail
  )
) else (
  echo 跳过类型检查（如需启用请加 --typecheck）。
)

REM [4/5] 生产构建
echo.
echo [4/5] 执行生产构建（pnpm build）...
call pnpm build
if errorlevel 1 (
  echo [错误] 生产构建失败。
  set "EXIT_CODE=1"
  goto :fail
)

if not exist "out\main\bootstrap.js" (
  echo [错误] 缺少构建产物: out\main\bootstrap.js
  set "EXIT_CODE=1"
  goto :fail
)
if not exist "out\native\sa-win-launcher.exe" (
  echo [警告] 未生成原生启动器: out\native\sa-win-launcher.exe（将回退使用 Electron 运行时直接作为 superagent.exe）。
)
if not exist "out\native\sa-key-hook.exe" (
  echo [警告] 未生成全局键盘钩子: out\native\sa-key-hook.exe（需安装 MinGW-w64 gcc 或 MSVC 后重新构建以启用全局钩子）。
)
if not exist "out\native\sa-native-core.exe" (
  echo [警告] 未生成 Rust 原生底座: out\native\sa-native-core.exe（需安装 Rust MSVC 工具链后重新构建以启用 SUPERAGENT_NATIVE_BACKEND=rust）。
)
if not exist "out\native\sa-inproc-shim.node" (
  echo [警告] 未生成同进程垫片: out\native\sa-inproc-shim.node（需安装 Rust MSVC 工具链后重新构建以启用同进程 DWM 缩略图与桌面置底夹紧）。
)

REM [5/5] 打包便携包
echo.
echo [5/5] 打包便携包（node scripts\package-release.mjs --no-version）...
node "scripts\package-release.mjs" --no-version
if errorlevel 1 (
  echo [错误] 便携包打包失败。
  set "EXIT_CODE=1"
  goto :fail
)

for /f "usebackq delims=" %%I in (`node -p "'superagent-win-'+process.arch"`) do set "BUNDLE_NAME=%%I"
if not defined BUNDLE_NAME (
  echo [错误] 无法解析便携包名称。
  set "EXIT_CODE=1"
  goto :fail
)
if not exist "dist\%BUNDLE_NAME%.zip" (
  echo [错误] 未找到生成的压缩包: dist\%BUNDLE_NAME%.zip
  set "EXIT_CODE=1"
  goto :fail
)

if "%EXTRACT_ZIP%"=="1" (
  echo.
  echo 正在解压便携包到 dist\%BUNDLE_NAME%\ ...
  if exist "dist\%BUNDLE_NAME%" rmdir /s /q "dist\%BUNDLE_NAME%"
  if exist "dist\%BUNDLE_NAME%" (
    echo [错误] 无法清理旧解压目录 dist\%BUNDLE_NAME%，可能有进程正在占用其中文件（例如 .asar 或 .exe）。
    set "EXIT_CODE=1"
    goto :fail
  )
  tar -xf "dist\%BUNDLE_NAME%.zip" -C "dist"
  if errorlevel 1 (
    echo [错误] 解压便携包失败。
    set "EXIT_CODE=1"
    goto :fail
  )
  if not exist "dist\%BUNDLE_NAME%\superagent.exe" (
    echo [错误] 解压后未找到: dist\%BUNDLE_NAME%\superagent.exe
    set "EXIT_CODE=1"
    goto :fail
  )
)

echo.
echo ============================================================
echo  构建完成
echo ============================================================
echo 便携包文件: %CD%\dist\%BUNDLE_NAME%.zip
if "%EXTRACT_ZIP%"=="1" echo 已解压目录: %CD%\dist\%BUNDLE_NAME%\superagent.exe
echo 正式数据目录: %APPDATA%\superagent\userdata
echo.
set "EXIT_CODE=0"
goto :done

:require_tool
where %~1 >nul 2>&1
if errorlevel 1 (
  echo [错误] 未找到命令 "%~1"。%~2
  set "EXIT_CODE=1"
  exit /b 1
)
exit /b 0

:detect_explorer_launch
setlocal EnableDelayedExpansion
set "_PAUSE=0"
if defined CMDCMDLINE (
  set "_RAW=!CMDCMDLINE:"=#!"
  if not "!_RAW!"=="!_RAW:/c ##=!" set "_PAUSE=1"
)
endlocal & set "SHOULD_PAUSE=%_PAUSE%"
exit /b 0

:print_usage
echo 用法: build.bat [选项]
echo.
echo 选项:
echo   --extract       打包完成后解压到 dist\superagent-win-^<arch^>\ 目录（默认开启）
echo   --no-extract    仅生成压缩包，不自动解压
echo   --typecheck     在构建前执行 pnpm typecheck
echo   --install       强制重新执行 pnpm install --frozen-lockfile
echo   --pause         执行结束后等待按键
echo   --no-pause      执行结束后不等待按键（覆盖双击默认行为）
echo   --help, -h, /?  显示本帮助信息
exit /b 0

:fail
echo.
echo 构建未完成（退出码 %EXIT_CODE%）。
if "%SHOULD_PAUSE%"=="1" pause
exit /b %EXIT_CODE%

:done
if "%SHOULD_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
