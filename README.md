# Howdy Face ID Squircle

Classic Glass Squircle Face ID animation for [Howdy](https://github.com/boltgolt/howdy) on Ubuntu 24.10 / GNOME Shell 47 (Wayland), including the GDM login screen, lock screen and unlocked session.

Built for an HP EliteBook 840 G8 (Synaptics `06cb:00f0` fingerprint reader, HP IR camera). The visual design comes from `prototype/face_id_glass.html` ("Classic Glass Squircle").

## How it works

```
PAM / Howdy -> compare.py -> howdy-gtk --start-auth-ui -> authsticky.py (headless reporter)
                                                               |
                                                               v
                         /run/faceid-ui/state.json  <---+-- /run/faceid-ui/cancel
                                                       |
GNOME Shell extension faceid-squircle@hadi.local -----+-- /run/faceid-ui/handoff.json
  - draws the squircle in top chrome (greeter, lock screen, unlocked session)
  - owns result hold + disappear transition timelines
  - watches fingerprint VerifyStatus and GNOME password prompt entry
```

- `howdy/authsticky.py`: replaces Howdy's GTK auth popup. A tiny headless reporter writes `idle/scanning/success/fail/fingerprint/password` state into `/run/faceid-ui/state.json`.
- `howdy/compare.py`: Howdy 3.0.2 `compare.py` with two hooks:
  - checks `/run/faceid-ui/cancel` every frame and exits immediately when another unlock method wins (stops the IR emitters);
  - reports `R=success` / `R=fail` to the reporter before exiting so the Shell extension can play result states.
- `extension/`: GNOME Shell 47 extension. Draws the Classic Glass Squircle with Cairo in top chrome so it works on the GDM greeter, the lock screen and the user session. Includes appear/disappear lifecycle, overlapping success/fail cross-morph, fingerprint and password interrupt glyphs.
- `system/`: installed system configuration reference:
  - `pam/gdm-password`: Howdy face auth for GDM/lock screen, `pam_unix` fallback, no `pam_fprintd` in this stack (GNOME's `gdm-fingerprint` handles fingerprint), and a 1.5s success hold so the result animation completes on the login page.
  - `pam/gdm-fingerprint`: fingerprint auth with the same 1.5s success hold.
  - `pam/common-auth`: Howdy + fprintd + unix stack used by `sudo` and polkit.
  - `tmpfiles/faceid-ui.conf`: creates `/run/faceid-ui` (mode 0777, boot persistent) for shared state between greeter and user shells.
  - `udev/80-synaptics-fingerprint-no-autosuspend.rules`: prevents Synaptics `06cb:00f0` USB autosuspend from stalling the fingerprint reader.
- `howdy/config.ini`: actual Howdy settings used: IR camera by-path device, `certainty = 4.8`, `timeout = 4`, `detection_notice = true`, debug snapshots off.
- `prototype/face_id_glass.html`: Liquid Glass prototype that defines the Classic Glass Squircle states and timings.

## Installation (reference)

Requires Howdy 3.0.2 (`howdy`, `howdy-gtk`) and `python3-opencv`, `python3-numpy`, `python3-pil`, `python3-gi`, `gir1.2-gtk-3.0`.

```bash
# 1. Howdy runtime pieces
sudo install -m 644 howdy/authsticky.py /usr/lib/howdy-gtk/authsticky.py
sudo install -m 755 howdy/compare.py /lib/security/howdy/compare.py
sudo rm -f /usr/lib/howdy-gtk/__pycache__/authsticky*.pyc /lib/security/howdy/__pycache__/compare*.pyc

# 2. Shared IPC runtime directory
sudo install -m 644 system/tmpfiles/faceid-ui.conf /etc/tmpfiles.d/faceid-ui.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/faceid-ui.conf

# 3. GNOME Shell extension (greeter copy + user copy)
sudo mkdir -p /usr/share/gnome-shell/extensions/faceid-squircle@hadi.local
sudo cp extension/* /usr/share/gnome-shell/extensions/faceid-squircle@hadi.local/
mkdir -p ~/.local/share/gnome-shell/extensions/faceid-squircle@hadi.local
cp extension/* ~/.local/share/gnome-shell/extensions/faceid-squircle@hadi.local/
gsettings set org.gnome.shell enabled-extensions \
  "['<existing extensions>', 'faceid-squircle@hadi.local']"
# check with: gsettings get org.gnome.shell enabled-extensions
# log out/in to load the extension

# 4. PAM (back up first; compare with your distro files)
sudo cp -p /etc/pam.d/gdm-password /etc/pam.d/gdm-password.howdy-orig
sudo cp -p /etc/pam.d/gdm-fingerprint /etc/pam.d/gdm-fingerprint.howdy-orig
sudo install -m 644 system/pam/gdm-password /etc/pam.d/gdm-password
sudo install -m 644 system/pam/gdm-fingerprint /etc/pam.d/gdm-fingerprint

# 5. Fingerprint reader udev rule
sudo install -m 644 system/udev/80-synaptics-fingerprint-no-autosuspend.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules

# 6. Howdy settings (run as the target user; backup /etc/howdy/config.ini first)
sudo howdy -U "$USER" set device_path "$(readlink -f /dev/v4l/by-path/*-video-index0 | head -1)"
sudo howdy -U "$USER" set certainty 4.8
sudo howdy -U "$USER" set timeout 4
sudo howdy -U "$USER" set detection_notice true
```

Then log out and back in to load the updated GNOME Shell extensions and PAM files.

## Behaviour notes

- Typed password at GDM/lock screen cancels the Howdy scanner immediately and shows the green padlock glyph; `pam_unix` then authenticates the submitted password.
- Fingerprint verification cancels the scanner and shows the green fingerprint glyph; at GDM the animation plays on the greeter and completes before the session switch.
- Face success shows the green ring/check, holds 0.7s, then plays the 0.44s disappear transition.
- Face failure shows the red-to-amber ring/X, holds 1.35s, then plays the full 0.44s disappear transition.
- `sudo`/polkit use `/etc/pam.d/common-auth` (Howdy first, then fprintd, then unix password fallback).

## Attribution

- Howdy is MIT licensed; see `third_party/howdy-LICENSE`.
- `howdy/compare.py` is Howdy 3.0.2 with the Face ID Squircle result/cancel hooks.
- Visual design: `prototype/face_id_glass.html` (Classic Glass Squircle).
