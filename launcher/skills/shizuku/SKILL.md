---
name: shizuku
description: See the phone's files and control apps on this Android phone through Shizuku. Use whenever the user asks about phone files, photos, downloads, notifications, or other apps.
---

# Phone access through Shizuku

`shizuku` sends one command to the phone's shell through Shizuku. It prints
stdout and stderr and exits with the command's exit code. Every call runs live,
so Shizuku can show its Allow popup at that moment; nothing leaves the phone.

## Check first

    shizuku status

It exits non-zero when phone access is not usable and prints one plain
sentence. The four cases:

- **Shizuku is not installed**: "Shizuku is not installed on this phone. Install
  it from Google Play https://play.google.com/store/apps/details?id=moe.shizuku.privileged.api
  or GitHub https://github.com/RikkaApps/Shizuku/releases/latest, then open Codex
  ondev, go to Settings, and tap Phone access (Shizuku) to allow it."
- **Shizuku is not running**: "Shizuku is installed but not running. Open
  Shizuku and tap Start. On Android 11 and newer this uses Wireless debugging
  and needs no computer, but it has to be started again after a phone restart."
- **No permission**: "Codex ondev needs phone access. Tap Allow on the Shizuku
  popup." If no popup appears, say to open Settings from the toolbar and tap
  Phone access (Shizuku).
- **Connected**: `shizuku: connected via binder (uid 2000)` (or
  `via rish`). status only says this after `id -u` actually ran. If a command
  later times out, say in plain words that Xiaomi needs Autostart turned on for
  the Shizuku app; never blame battery optimization unless the binder itself is
  dead (status reports "not running").

Tell the user the matching sentence in one or two plain sentences, with the
links when they are missing Shizuku. Do not try to start Shizuku yourself and do
not mention paths, sockets, uids, or "this environment".

## Usage

    shizuku "pm list packages | grep my.app"
    shizuku "dumpsys activity activities | head -40"

Commands run through `/system/bin/sh -c`, so pipes, redirects, and quoting work
inside the quoted command.

Commands stream and have no default time limit. For long-running ones such as
logcat, cap them explicitly and the command is stopped at that point:

    shizuku -d 20 "logcat -d | tail -40"
    shizuku --timeout 120 "some long command"

## Recipes

- Packages: `shizuku "pm list packages -3"`
- Flashlight: `shizuku torch on` / `shizuku torch off` (uses the camera torch;
  there is no shell torch on stock Android, so tap the quick-settings tile only
  if the torch command fails)
- Launch: `shizuku "am start -a android.intent.action.VIEW -d https://example.com"`
- Tap: `shizuku "input tap 360 640"`
- Type: `shizuku "input text 'hello world'"`
- Key event: `shizuku "input keyevent 3"`
- Screenshot: `shizuku "screencap -p /data/local/tmp/screen.png"` then
  `shizuku "ls -l /data/local/tmp/screen.png"`
- Settings: `shizuku "settings get global airplane_mode_on"`
- Dumpsys: `shizuku "dumpsys battery"`

## Phone files

List and read what is on the phone:

    shizuku "ls -l /sdcard/Download"
    shizuku "ls -l /sdcard/DCIM/Camera | tail -20"
    shizuku "ls -l /sdcard/Documents /sdcard/Pictures"
    shizuku "cat /sdcard/Download/notes.txt"

Copy files byte-exact with the built-in pull and push; both check sha256:

    shizuku pull /sdcard/Download/report.pdf report.pdf
    shizuku pull /sdcard/DCIM/Camera/IMG_0001.jpg photo.jpg
    shizuku push out.txt /sdcard/Download/out.txt

Use pull for any phone file, including images and zips; do not pipe `cat`
through the shell for binary data.

If pull or push says it needs the in-app shell bridge, phone access is going
through the old rish helper, which truncates files. Ask the user to open Codex
ondev, tap Allow on the Shizuku popup, then try again.

## Safety

Ask the user before uninstalling packages, clearing app data, rebooting, wiping
or deleting user files, or changing settings that can break the device. Never
run those destructive commands without explicit approval.

## Keep agents running

Android normally limits child processes to about 32 across apps. Starting a
whole desktop (XFCE, VNC, etc.) can kill proot and every running agent. Do not
start desktop sessions unless the user explicitly asks. Prefer a small local
web server or headless tools.

Codex ondev automatically applies these idempotent fixes once Shizuku connects
(use the actual app package, usually `ai.chatbot.debug` or `ai.chatbot`):

```sh
# Android 14 and newer
shizuku 'settings put global settings_enable_monitor_phantom_procs false'
# Android 12–13 instead
shizuku 'device_config set_sync_disabled_for_tests persistent'
shizuku 'device_config put activity_manager max_phantom_processes 2147483647'
# All supported versions
shizuku 'cmd appops set ai.chatbot.debug RUN_ANY_IN_BACKGROUND allow'
shizuku 'cmd appops set ai.chatbot.debug RUN_IN_BACKGROUND allow'
shizuku 'cmd deviceidle whitelist +ai.chatbot.debug'
shizuku 'am set-standby-bucket ai.chatbot.debug active'
```

On HyperOS, if the broadcast-based rish fallback cannot start Shizuku, enable
Autostart for the Shizuku app. Do not blame battery limits when the live binder
is connected. Without Shizuku, enable Developer options → Disable child process
restrictions (where available). Changes may need applying again after reboot;
start Shizuku again and open Codex ondev.

## Permissions and app management

Replace `PACKAGE` with the intended app. Ask before changing another app's
permissions or special access. Only grant permissions declared in its manifest;
Android version and target SDK determine which grants are available.

```sh
shizuku 'pm grant PACKAGE android.permission.POST_NOTIFICATIONS' # Android 13+
shizuku 'pm grant PACKAGE android.permission.CAMERA'
shizuku 'pm grant PACKAGE android.permission.READ_MEDIA_IMAGES' # Android 13+
shizuku 'pm grant PACKAGE android.permission.READ_MEDIA_VIDEO'
shizuku 'pm grant PACKAGE android.permission.READ_EXTERNAL_STORAGE' # older Android
shizuku 'cmd appops set PACKAGE MANAGE_EXTERNAL_STORAGE allow' # special access
shizuku 'pm install -r /data/local/tmp/app.apk'
shizuku 'pm uninstall PACKAGE'
shizuku 'am force-stop PACKAGE'
shizuku 'pm clear PACKAGE'
shizuku 'pm disable-user --user 0 PACKAGE'
shizuku 'pm enable --user 0 PACKAGE'
```

Always confirm before uninstall, force-stop, clear, disable, replacing an app,
or any operation that deletes files, loses work, or interrupts another app.

## Device controls

```sh
shizuku 'screencap -p /sdcard/Download/screen.png'
shizuku pull /sdcard/Download/screen.png ./screen.png
shizuku 'screenrecord --time-limit 3 /sdcard/Download/clip.mp4'
shizuku 'input tap 200 400'
shizuku 'input swipe 200 800 200 400 300'
shizuku "input text 'hello%sworld'" # %s inserts a space
shizuku 'svc wifi enable' # disable also supported; ask before disconnecting
shizuku 'svc bluetooth enable' # version/vendor dependent
shizuku 'settings get system screen_brightness' # save before changing
shizuku 'settings put system screen_brightness 128'
shizuku 'cmd notification help'
shizuku 'dumpsys notification' # private messages: do not publish this output
shizuku 'logcat -d -t 50' # -d dumps then exits; otherwise use --timeout
shizuku torch on
shizuku torch off
```

Check command errors: emulators often lack a camera flash, screenrecord codec,
Wi-Fi or Bluetooth. Report the actual failure; do not invent a battery cause.

## Shared storage

```sh
shizuku 'ls -la /sdcard/Download /sdcard/DCIM /sdcard/Documents /sdcard/Pictures'
shizuku 'ls -la /sdcard/Android/media'
shizuku pull /sdcard/Download/example.png ./example.png
shizuku push ./example.png /sdcard/Download/example-copy.png
```

Use pull/push for binary files: they require the binder transport and verify
sha256. `/sdcard/Android/media` is shared media, not private app data; access to
`Android/data` and private app folders depends on Android/vendor restrictions.
