@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
cd /d "%~dp0"

set "TARGET="
set "DEBUG_FLAG=0"
set "JAVA_OVERRIDE="
set "RUN_TYPECHECK=0"
set "FORCE_INSTALL=0"
set "SHOW_HELP=0"
set "SHOULD_PAUSE=0"
set "PAUSE_OVERRIDE="
set "EXIT_CODE=0"
set "BUILD_DESC="
set "APK_OUT_1="
set "APK_OUT_2="
set "SCRIPT_ARGS_1="
set "SCRIPT_ARGS_2="

call :detect_explorer_launch

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="arm64" goto :arg_arm64
if /i "%~1"=="--arm64" goto :arg_arm64
if /i "%~1"=="universal" goto :arg_universal
if /i "%~1"=="--universal" goto :arg_universal
if /i "%~1"=="all" goto :arg_all
if /i "%~1"=="--all" goto :arg_all
if /i "%~1"=="debug" goto :arg_debug
if /i "%~1"=="--debug" goto :arg_debug
if /i "%~1"=="--java" goto :arg_java
if /i "%~1"=="--typecheck" goto :arg_typecheck
if /i "%~1"=="--install" goto :arg_install
if /i "%~1"=="--pause" goto :arg_pause
if /i "%~1"=="--no-pause" goto :arg_no_pause
if /i "%~1"=="--help" goto :arg_help
if /i "%~1"=="-h" goto :arg_help
if "%~1"=="/?" goto :arg_help
echo [错误] 未知参数: %~1
echo.
call :print_usage
set "EXIT_CODE=1"
goto :fail

:arg_arm64
set "TARGET=arm64"
shift
goto :parse_args

:arg_universal
set "TARGET=universal"
shift
goto :parse_args

:arg_all
set "TARGET=all"
shift
goto :parse_args

:arg_debug
set "DEBUG_FLAG=1"
shift
goto :parse_args

:arg_java
if "%~2"=="" goto :arg_java_missing
set "JAVA_OVERRIDE=%~2"
shift
shift
goto :parse_args

:arg_java_missing
echo [错误] --java 需要提供 JDK 21 目录路径。
echo.
call :print_usage
set "EXIT_CODE=1"
goto :fail

:arg_typecheck
set "RUN_TYPECHECK=1"
shift
goto :parse_args

:arg_install
set "FORCE_INSTALL=1"
shift
goto :parse_args

:arg_pause
set "PAUSE_OVERRIDE=1"
shift
goto :parse_args

:arg_no_pause
set "PAUSE_OVERRIDE=0"
shift
goto :parse_args

:arg_help
set "SHOW_HELP=1"
shift
goto :parse_args

:args_done
if defined PAUSE_OVERRIDE set "SHOULD_PAUSE=%PAUSE_OVERRIDE%"

if "%SHOW_HELP%"=="1" (
  call :print_usage
  set "EXIT_CODE=0"
  goto :done
)

call :resolve_build_plan

echo ============================================================
echo  Superagent Android APK 构建脚本
echo ============================================================
echo 目标模式: %BUILD_DESC%
echo.

REM [1/4] 检查工具链与 Android 环境
echo [1/4] 检查工具链与 Android 环境...
call :require_tool node "请先安装 Node.js >= 22 并确保已加入 PATH。"
if errorlevel 1 goto :fail
call :require_tool pnpm "请先安装 pnpm 并确保已加入 PATH。"
if errorlevel 1 goto :fail

if not defined JAVA_OVERRIDE goto :check_sdk
if not exist "%JAVA_OVERRIDE%\bin\java.exe" (
  echo [错误] 指定的 JDK 路径无效（未找到 bin\java.exe）: %JAVA_OVERRIDE%
  set "EXIT_CODE=1"
  goto :fail
)
set "ANDROID_JAVA_HOME=%JAVA_OVERRIDE%"
echo 已指定 ANDROID_JAVA_HOME: %ANDROID_JAVA_HOME%

:check_sdk
if defined ANDROID_HOME goto :sdk_ok
if defined ANDROID_SDK_ROOT goto :use_sdk_root
if exist "%LOCALAPPDATA%\Android\Sdk" goto :use_local_sdk
echo [错误] 未检测到 Android SDK。
echo        请安装 Android SDK（含 platforms;android-35 与 build-tools;35.0.0），并设置 ANDROID_HOME。
set "EXIT_CODE=1"
goto :fail

:use_sdk_root
set "ANDROID_HOME=%ANDROID_SDK_ROOT%"
goto :sdk_ok

:use_local_sdk
set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
echo 已自动探测 ANDROID_HOME: %ANDROID_HOME%
goto :sdk_ok

:sdk_ok
echo Android SDK: %ANDROID_HOME%

if exist "packages\mobile-app\android\gradle\wrapper\gradle-wrapper.jar" goto :gradle_ok
where gradle >nul 2>&1
if not errorlevel 1 goto :gradle_ok
echo [错误] 未找到 gradle-wrapper.jar，也未在 PATH 中找到 gradle 命令。
echo        请安装 Gradle 8.9 并加入 PATH，或在 Android Studio 中打开 packages\mobile-app\android 生成 Wrapper。
set "EXIT_CODE=1"
goto :fail

:gradle_ok
REM [2/4] 检查项目依赖
echo.
echo [2/4] 检查项目依赖...
if "%FORCE_INSTALL%"=="1" goto :do_install
if not exist "node_modules" goto :do_install
echo 跳过依赖安装（已存在 node_modules；如需强制重装请加 --install）。
goto :step3

:do_install
echo 正在执行 pnpm install --frozen-lockfile ...
call pnpm install --frozen-lockfile
if errorlevel 1 (
  echo [错误] 依赖安装失败。
  set "EXIT_CODE=1"
  goto :fail
)

REM [3/4] 可选类型检查
:step3
echo.
echo [3/4] 类型检查...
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

REM [4/4] 执行 APK 构建（委托 scripts\build-apk.mjs）
echo.
echo [4/4] 执行 Android APK 构建...
if not exist "scripts\build-apk.mjs" (
  echo [错误] 缺少构建脚本: scripts\build-apk.mjs
  set "EXIT_CODE=1"
  goto :fail
)

echo 正在执行: node scripts\build-apk.mjs %SCRIPT_ARGS_1%
node "scripts\build-apk.mjs" %SCRIPT_ARGS_1%
if errorlevel 1 (
  set "EXIT_CODE=%ERRORLEVEL%"
  if "%EXIT_CODE%"=="0" set "EXIT_CODE=1"
  goto :fail
)
if not exist "artifacts\%APK_OUT_1%" (
  echo [错误] 未找到生成的 APK 产物: artifacts\%APK_OUT_1%
  set "EXIT_CODE=1"
  goto :fail
)

if not defined SCRIPT_ARGS_2 goto :build_success
echo.
echo 正在执行: node scripts\build-apk.mjs %SCRIPT_ARGS_2%
node "scripts\build-apk.mjs" %SCRIPT_ARGS_2%
if errorlevel 1 (
  set "EXIT_CODE=%ERRORLEVEL%"
  if "%EXIT_CODE%"=="0" set "EXIT_CODE=1"
  goto :fail
)
if not exist "artifacts\%APK_OUT_2%" (
  echo [错误] 未找到生成的 APK 产物: artifacts\%APK_OUT_2%
  set "EXIT_CODE=1"
  goto :fail
)

:build_success
echo.
echo ============================================================
echo  APK 构建完成
echo ============================================================
echo 输出文件: %CD%\artifacts\%APK_OUT_1%
if defined APK_OUT_2 echo 输出文件: %CD%\artifacts\%APK_OUT_2%
if defined SUPERAGENT_KEYSTORE_PATH (
  echo 签名方式: 已配置 SUPERAGENT_KEYSTORE_PATH（正式签名）
) else (
  echo 签名方式: 未配置 SUPERAGENT_KEYSTORE_PATH，release 包已自动回退 debug 签名以便直接安装
)
echo.
set "EXIT_CODE=0"
goto :done

:resolve_build_plan
if not defined TARGET (
  if "%DEBUG_FLAG%"=="1" (
    set "BUILD_DESC=debug (arm64-v8a Debug 包)"
    set "SCRIPT_ARGS_1=debug"
    set "APK_OUT_1=superagent-mobile-debug.apk"
    exit /b 0
  )
  set "TARGET=arm64"
)
if /i "%TARGET%"=="arm64" (
  if "%DEBUG_FLAG%"=="1" (
    set "BUILD_DESC=arm64 --debug (arm64-v8a Debug 包)"
    set "SCRIPT_ARGS_1=arm64 --debug"
    set "APK_OUT_1=superagent-mobile-arm64-debug.apk"
  ) else (
    set "BUILD_DESC=arm64 (arm64-v8a Release 包)"
    set "SCRIPT_ARGS_1=arm64"
    set "APK_OUT_1=superagent-mobile-arm64.apk"
  )
  exit /b 0
)
if /i "%TARGET%"=="universal" (
  if "%DEBUG_FLAG%"=="1" (
    set "BUILD_DESC=universal --debug (全架构 Debug 包)"
    set "SCRIPT_ARGS_1=universal --debug"
    set "APK_OUT_1=superagent-mobile-universal-debug.apk"
  ) else (
    set "BUILD_DESC=universal (全架构 Release 包)"
    set "SCRIPT_ARGS_1=universal"
    set "APK_OUT_1=superagent-mobile-universal.apk"
  )
  exit /b 0
)
if /i "%TARGET%"=="all" (
  if "%DEBUG_FLAG%"=="1" (
    set "BUILD_DESC=all --debug (依次构建 arm64 与 universal Debug 包)"
    set "SCRIPT_ARGS_1=arm64 --debug"
    set "APK_OUT_1=superagent-mobile-arm64-debug.apk"
    set "SCRIPT_ARGS_2=universal --debug"
    set "APK_OUT_2=superagent-mobile-universal-debug.apk"
  ) else (
    set "BUILD_DESC=all (依次构建 arm64 与 universal Release 包)"
    set "SCRIPT_ARGS_1=arm64"
    set "APK_OUT_1=superagent-mobile-arm64.apk"
    set "SCRIPT_ARGS_2=universal"
    set "APK_OUT_2=superagent-mobile-universal.apk"
  )
  exit /b 0
)
exit /b 0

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
echo 用法: build-apk.bat [目标] [选项]
echo.
echo 目标（默认 arm64）:
echo   arm64, --arm64          构建 arm64-v8a APK（推荐，体积更小）
echo   universal, --universal  构建全架构通用 APK
echo   debug, --debug          单独使用产出 debug 包；与 arm64/universal/all 组合则透传 --debug
echo   all, --all              依次构建 arm64 与 universal APK
echo.
echo 选项:
echo   --java ^<JDK21目录^>      仅对本次运行指定 ANDROID_JAVA_HOME（不改全局 JAVA_HOME）
echo   --typecheck             在构建前执行 pnpm typecheck
echo   --install               强制重新执行 pnpm install --frozen-lockfile
echo   --pause                 执行结束后等待按键
echo   --no-pause              执行结束后不等待按键（覆盖双击默认行为）
echo   --help, -h, /?          显示本帮助信息
echo.
echo 示例:
echo   build-apk.bat
echo   build-apk.bat debug
echo   build-apk.bat all --typecheck
echo   build-apk.bat arm64 --java "C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot"
exit /b 0

:fail
echo.
echo APK 构建未完成（退出码 %EXIT_CODE%）。
if "%SHOULD_PAUSE%"=="1" pause
exit /b %EXIT_CODE%

:done
if "%SHOULD_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
