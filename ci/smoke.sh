#!/bin/bash
# Plays a short path through Maple on a virtual X display and fails if the game
# crashes, exits with an error, logs an error, does not quit in time, or does
# not save the cleared puzzle. The path is in smoke-steps.txt, which the web
# smoke run (smoke-web.mjs) follows too.
#
# Needs Xvfb, xdotool and ImageMagick (import). Screenshots of each step, the
# game log and the save data go to the output directory.
set -euo pipefail

if [ $# -ne 2 ]; then
    echo "usage: $0 <Maple executable> <output directory>" >&2
    exit 2
fi
game=$(realpath "$1")
out=$(realpath -m "$2")
deploy=$(realpath "$(dirname "$0")/../Deploy")
mkdir -p "$out/data"

error_log='<ERROR>|AddressSanitizer|runtime error:'
# Known error: Deploy/ lacks Asset/Script/Localization-en (Darkttd/bibim#8 phase 6).
known_error='Couldn.t open lua file\. \(Asset/Script/Localization-en\)'

Xvfb -displayfd 3 -screen 0 1024x768x24 -nolisten tcp 3>"$out/display" 2>"$out/xvfb.log" &
xvfb_pid=$!
game_pid=
cleanup() {
    [ -n "$game_pid" ] && kill "$game_pid" 2>/dev/null || true
    kill "$xvfb_pid" 2>/dev/null || true
}
trap cleanup EXIT
for _ in $(seq 50); do
    [ -s "$out/display" ] && break
    sleep 0.1
done
export DISPLAY=:$(cat "$out/display")

(
    cd "$deploy"
    # EGL instead of GLX: SDL 3.4.2 on the CI runner found no matching GLX visual
    # under Xvfb, while EGL works with the same Mesa.
    export SDL_VIDEO_DRIVER=x11 SDL_VIDEO_FORCE_EGL=1 BIBIM_AUDIO_DRIVER=null XDG_DATA_HOME="$out/data"
    exec "$game"
) >"$out/game.log" 2>&1 &
game_pid=$!

check_running() {
    if ! kill -0 "$game_pid" 2>/dev/null; then
        echo "FAIL: the game exited before step $((step + 1)) ($1):" >&2
        cat "$out/game.log" >&2
        game_pid=
        exit 1
    fi
}

step=0
window=
for _ in $(seq 300); do
    check_running "start"
    window=$(xdotool search --onlyvisible --pid "$game_pid" 2>/dev/null | head -1 || true)
    [ -n "$window" ] && break
    sleep 0.1
done
if [ -z "$window" ]; then
    echo "FAIL: the game did not open its window in 30 seconds" >&2
    exit 1
fi

settle() {
    sleep "$1"
    check_running "$2"
    step=$((step + 1))
    import -window root "$out/$(printf '%02d' "$step")-$2.png"
}

# The engine reads the mouse state once a frame, so press and release must land
# in different frames.
click() {
    while [ $# -ge 2 ]; do
        check_running "click at $1,$2"
        xdotool mousemove --window "$window" "$1" "$2"
        sleep 0.05
        xdotool mousedown 1
        sleep 0.15
        xdotool mouseup 1
        sleep 0.2
        shift 2
    done
}

key() {
    check_running "key $1"
    xdotool keydown "$1"
    sleep 0.15
    xdotool keyup "$1"
}

# Descriptor 4 keeps the steps away from the standard input of the commands in the loop.
while read -r action arguments <&4; do
    # shellcheck disable=SC2086 # The arguments are separate words.
    case "$action" in
        '' | '#'*) ;;
        settle | click | key) "$action" $arguments ;;
        quit) click $arguments ;;
        *) echo "FAIL: unknown step '$action' in smoke-steps.txt" >&2; exit 1 ;;
    esac
done 4<"$(dirname "$0")/smoke-steps.txt"

status=0
if ! timeout 30 tail --pid="$game_pid" -f /dev/null; then
    echo "FAIL: the game did not quit after 'Exit' was clicked" >&2
    import -window root "$out/timeout.png"
    exit 1
fi
wait "$game_pid" || status=$?
game_pid=
if [ "$status" -ne 0 ]; then
    echo "FAIL: the game exited with status $status" >&2
    exit 1
fi
if ! grep -q -a 'MOA001_Clear' "$out/data/Maple/maple_savedata"; then
    echo "FAIL: the save data does not record the first puzzle as cleared" >&2
    exit 1
fi
errors=$(grep -E "$error_log" "$out/game.log" | grep -E -v "$known_error" || true)
if [ -n "$errors" ]; then
    echo "FAIL: errors in the game log:" >&2
    echo "$errors" >&2
    exit 1
fi
echo "Smoke run passed."
