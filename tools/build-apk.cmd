@echo off
setlocal enabledelayedexpansion
rem =====================================================================
rem  一条龙：插件打进 rootfs → 换掉 Flutter 工程里的 runtime 资产 → 打 APK
rem
rem  用法（先设三个环境变量，或者在下面直接改默认值）：
rem    MVM_APK_IN    官方 DSH Go APK，没预装插件的原版
rem    MVM_SRC       DSH Go 源码仓库根（里面要有 app/ 和 runtime/）
rem    MVM_OUT       产物目录
rem
rem  JDK / Android SDK / Flutter 在哪，按自己机器改下面的 set。
rem =====================================================================

if "%MVM_APK_IN%"=="" set MVM_APK_IN=%~dp0..\dsh-go-arm64.apk
if "%MVM_SRC%"==""    set MVM_SRC=%~dp0..\dsh-go-src
if "%MVM_OUT%"==""    set MVM_OUT=%~dp0..\dist
set REPO=%~dp0..
set LOG=%MVM_OUT%\build.log

if not exist "%MVM_OUT%" mkdir "%MVM_OUT%"

rem ---- 工具链（改成你自己机器上的路径）----
set JAVA_HOME=%JAVA_HOME%
if "%JAVA_HOME%"=="" set JAVA_HOME=C:\Program Files\Java\jdk-17
set ANDROID_HOME=%ANDROID_HOME%
if "%ANDROID_HOME%"=="" set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
set ANDROID_SDK_ROOT=%ANDROID_HOME%
set PATH=%JAVA_HOME%\bin;%ANDROID_HOME%\platform-tools;%PATH%
rem Flutter 要在 PATH 里（flutter.bat）

set REPACK_APK_IN=%MVM_APK_IN%
set MVM_OUT_DIR=%MVM_OUT%

echo [1/4] repack rootfs with plugin
py -3 "%REPO%\tools\repack-apk.py" > "%LOG%" 2>&1
if errorlevel 1 goto fail

echo [2/4] swap runtime assets
copy /Y "%MVM_OUT%\rootfs-arm64-v8a.tar.xz" "%MVM_SRC%\runtime\out\arm64-v8a\assets\runtime\rootfs-arm64-v8a.tar.xz" >> "%LOG%" 2>&1
if errorlevel 1 goto fail

echo [3/4] flutter build
cd /d "%MVM_SRC%\app"
call flutter build apk --release --flavor arm64 --target-platform android-arm64 >> "%LOG%" 2>&1
if errorlevel 1 goto fail

echo [4/4] stage apk
copy /Y "%MVM_SRC%\app\build\app\outputs\flutter-apk\app-arm64-release.apk" "%MVM_OUT%\dsh-go-marvis-arm64.apk" >> "%LOG%" 2>&1
echo DONE >> "%LOG%"
echo DONE  %MVM_OUT%\dsh-go-marvis-arm64.apk
goto :eof

:fail
echo FAILED >> "%LOG%"
echo FAILED  看 %LOG%
exit /b 1
