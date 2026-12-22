# Alla ya v bar (WebTV Window)

<p align="center"><img src="assets/icon.png" width="128" alt="icon"></p>

A lightweight standalone window for a **web IPTV player**, built on Qt WebEngine. Instead of a full browser or a heavy Electron app, you get a small program that opens your web player in its native interface.

Tested on Raspberry Pi OS Trixie (Wayland); intended for Debian-based systems on X11 as well (e.g. Kali with Xfce).

**Note:** this project is not affiliated with any service. You enter the player address, login and password yourself at first run. The program does **not bypass captchas** or other protections: if a site asks for a captcha, a human solves it.

Features: a three-column channel/programme picker (Backspace), UI zoom (Ctrl +/-), window size remembered per monitor set, confirmed logout, remembers the last watched programme and reopens it at start (falls back to the last channel live), a full-programme progress bar with click-to-seek (`Ctrl+B` toggles), keyboard / remote (D-pad) control (seek ±10 s, volume, previous/next programme, previous/next channel), mouse-wheel volume over the video, a help window (F1), the programme title in the window title, auto-login, persistent cookies, "remember me" tick, multiple accounts (`Ctrl+Shift+A`), menu and desktop shortcuts created by the installer, fullscreen (`F11`), Wayland and X11, `--diag` mode that masks secrets.

Install from a release:

```
wget https://github.com/Nidaya-cla/webtv-window/releases/download/v0.7.0/webtv-window_0.7.0_all.deb
sudo apt install ./webtv-window_0.7.0_all.deb
```

Build from source: `git clone https://github.com/Nidaya-cla/webtv-window.git && cd webtv-window && ./build-deb.sh`, then `sudo apt install ./dist/webtv-window_*_all.deb`. Remove: `sudo apt remove webtv-window`. Documentation is in Russian, see [README.md](README.md) and `docs/`.

License: MIT.
