#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
directory="$1"

if [ "$(uname -s)" = Linux ]; then
    packages=("$directory"/*.deb)
    test "${#packages[@]}" = 1
    sudo apt-get install -y "$(realpath "${packages[0]}")" xvfb xauth dbus-x11
    export XDG_CONFIG_HOME="$RUNNER_TEMP/anhe-config"
    export XDG_DATA_HOME="$RUNNER_TEMP/anhe-data"
    export GDK_BACKEND=x11
    log="$XDG_CONFIG_HOME/AnhePlayer/logs/playback.log"
    # 无需显示服务器或 UI 测试框架；仅等待安装版 WebView 完成应用初始化。
    dbus-run-session -- xvfb-run -a anhe-player >"$RUNNER_TEMP/anhe-preview.log" 2>&1 &
    launch_pid=$!
    trap 'kill "$launch_pid" 2>/dev/null || true; pkill -x anhe-player || true' EXIT
else
    packages=("$directory"/*.dmg)
    test "${#packages[@]}" = 1
    mount="$RUNNER_TEMP/anhe-smoke-dmg"
    mkdir "$mount"
    hdiutil attach -readonly -nobrowse -mountpoint "$mount" "${packages[0]}"
    trap 'hdiutil detach "$mount"' EXIT
    app="$RUNNER_TEMP/AnhePlayer.app"
    ditto "$mount/AnhePlayer.app" "$app"
    binary="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
    log="$HOME/Library/Application Support/AnhePlayer/logs/playback.log"
    "$app/Contents/MacOS/$binary" >"$RUNNER_TEMP/anhe-preview.log" 2>&1 &
    launch_pid=$!
    trap 'kill "$launch_pid" 2>/dev/null || true; hdiutil detach "$mount"' EXIT
fi

for attempt in {1..60}; do
    if [ -f "$log" ] && grep -Fq 'desktop-ready' "$log"; then
        echo '安装版已完成原生启动和 WebView 初始化'
        exit 0
    fi
    kill -0 "$launch_pid" 2>/dev/null || break
    sleep 1
done

cat "$RUNNER_TEMP/anhe-preview.log"
if [ -f "$log" ]; then tail -n 15 "$log"; fi
exit 1
