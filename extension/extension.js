// Face ID Squircle Overlay - draws the Classic Glass Squircle animation
// inside GNOME Shell (unlocked session, lock screen, and login prompts).
//
// Howdy's PAM helper (authsticky.py) only writes /run/user/<uid>/faceid-ui-state.json
// with the current state (idle / scanning / success / fail / hidden).  This
// extension owns the whole presentation, including the result hold and the
// full disappear transition, so the popup's exit is never cut short when the
// short-lived Howdy helper exits.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { loadSurfaces, drawSquircle, WIN_W, WIN_H, HIDE_DURATION } from './squircle.js';

const STATE_PATH = '/run/faceid-ui/state.json';
const CANCEL_PATH = '/run/faceid-ui/cancel';
const HANDOFF_PATH = '/run/faceid-ui/handoff.json';
const STALE_SECONDS = 2.5;

// Result hold times (seconds) before the disappear transition begins.
// Keep these in sync with the design: a failed face attempt holds long
// enough to read the red ring / X before the 0.44s exit transition plays.
const RESULT_HOLD = {
    success: 0.70,
    fail: 1.35,
    fingerprint: 1.05,
    password: 1.05,
};

const RESULT_STATES = new Set(['success', 'fail', 'fingerprint', 'password']);
const ACTIVE_STATES = new Set(['idle', 'scanning', 'success', 'fail', 'fingerprint', 'password']);

function logMsg(msg) {
    log(`faceid-squircle: ${msg}`);
}

export default class FaceIDSquircleExtension extends Extension {
    enable() {
        this._statePath = STATE_PATH;
        this._isGreeter = !!(Main.sessionMode && Main.sessionMode.isGreeter);
        this._surfaces = loadSurfaces(this.path);

        this._contentState = 'hidden';
        this._stateAt = GLib.get_monotonic_time() / 1e6;
        this._shownAt = this._stateAt;
        this._presence = 'hidden'; // hidden | visible | hiding
        this._hideAt = 0;

        this._resultState = null;
        this._resultAt = 0;
        this._resultFileTs = 0;
        this._consumedResultTs = 0;
        this._resultFromInterrupt = false;
        this._suppressedPid = null;
        this._suppressedUntil = 0;
        this._lastResultState = null;
        this._lastHowdyActiveAt = 0;
        this._lastFprintMatch = 0;
        this._wasLocked = false;
        this._lastHandoffWrite = 0;
        this._ignoreFileUntilTs = 0;
        this._forcedPos = null;
        this._posX = 0;
        this._posY = 0;
        this._authPromptObj = null;
        this._authEntryObj = null;
        this._authEntryId = 0;
        this._pendingPasswordCancelUntil = 0;
        this._lastUnlockInterruptAt = 0;
        this._lastUnlockInterruptState = null;

        this._lockShownId = 0;
        this._lockedChangedId = 0;
        this._fprintSub = 0;
        this._sysBus = null;

        this._actor = new St.DrawingArea({
            name: 'faceidSquircleOverlay',
            width: WIN_W,
            height: WIN_H,
            reactive: false,
            can_focus: false,
        });
        this._actor.set_position(0, 0);
        this._actor.hide();

        Main.layoutManager.addTopChrome(this._actor, {
            affectsInputRegion: false,
        });

        this._repaintId = this._actor.connect('repaint', () => this._onRepaint());

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });

        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (this._actor && this._actor.visible)
                this._actor.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });

        this._connectScreenShield();
        this._watchFprintd();
        this._place();
        // Consume any state file left over from the previous shell (e.g. the
        // GDM greeter); only the handoff should replay its final animation.
        const startInfo = this._readState();
        if (startInfo) {
            this._ignoreFileUntilTs = startInfo.ts;
            if (RESULT_STATES.has(startInfo.state))
                this._consumedResultTs = startInfo.ts;
        }
        this._restoreHandoff();

        logMsg(`enabled; state=${this._statePath}; surfaces=` +
            `${!!this._surfaces.baseShadow}/${!!this._surfaces.glowScan}/` +
            `${!!this._surfaces.glowSuccess}/${!!this._surfaces.glowFail}`);
    }

    disable() {
        // If the shell is being replaced (e.g. GDM greeter -> user session)
        // while the overlay is animating, leave a fresh handoff for the next
        // shell so the animation can finish there.
        const hnow = GLib.get_monotonic_time() / 1e6;
        if (this._actor && this._actor.visible)
            this._writeHandoff(hnow);
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._unwatchFprintd();
        this._disconnectScreenShield();
        // Do not touch entries here: GNOME may already have disposed them.
        this._authEntryObj = null;
        this._authEntryId = 0;
        this._authPromptObj = null;
        if (this._repaintId && this._actor) {
            this._actor.disconnect(this._repaintId);
            this._repaintId = 0;
        }
        if (this._actor) {
            try {
                Main.layoutManager.removeChrome(this._actor);
            } catch (e) {
                // ignore
            }
            this._actor.destroy();
            this._actor = null;
        }
        logMsg('disabled');
    }

    _connectScreenShield() {
        const shield = Main.screenShield;
        if (!shield || this._lockShownId)
            return;
        this._wasLocked = !!shield.locked;
        this._lockShownId = shield.connect('lock-screen-shown', () => {
            this._place();
            if (this._actor && this._actor.visible)
                this._raise();
        });
        this._lockedChangedId = shield.connect('locked-changed', () => {
            const locked = !!shield.locked;
            if (this._wasLocked && !locked)
                this._onScreenUnlocked();
            this._wasLocked = locked;
        });
    }

    _disconnectScreenShield() {
        const shield = Main.screenShield;
        if (!shield)
            return;
        if (this._lockShownId) {
            shield.disconnect(this._lockShownId);
            this._lockShownId = 0;
        }
        if (this._lockedChangedId) {
            shield.disconnect(this._lockedChangedId);
            this._lockedChangedId = 0;
        }
    }

    _watchFprintd() {
        try {
            this._sysBus = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
            this._fprintSub = this._sysBus.signal_subscribe(
                'net.reactivated.Fprint',
                'net.reactivated.Fprint.Device',
                'VerifyStatus',
                '/net/reactivated/Fprint/Device/0',
                null,
                Gio.DBusSignalFlags.NONE,
                (connection, sender, objectPath, iface, signalName, params) => {
                    try {
                        const [result, done] = params.deepUnpack();
                        if (done && result === 'verify-match')
                            this._onFingerprintMatch();
                    } catch (e) {
                        logMsg(`VerifyStatus parse error: ${e}`);
                    }
                }
            );
        } catch (e) {
            logMsg(`fprintd watch unavailable: ${e}`);
            this._sysBus = null;
            this._fprintSub = 0;
        }
    }

    _unwatchFprintd() {
        try {
            if (this._sysBus && this._fprintSub)
                this._sysBus.signal_unsubscribe(this._fprintSub);
        } catch (e) {
            // ignore
        }
        this._fprintSub = 0;
        this._sysBus = null;
    }

    _stopHowdyScanner(info) {
        // When another unlock method wins, stop Howdy's camera loop instead of
        // letting the IR emitters keep flashing until its 6s timeout.  The
        // reporter's parent is compare.py; only signal processes whose cmdline
        // still looks like Howdy to avoid touching an unrelated reused PID.
        if (!info || typeof info.pid !== 'number')
            return;
        const reporterPid = info.pid;
        let parentPid = 0;
        try {
            const [ok, bytes] = GLib.file_get_contents(`/proc/${reporterPid}/status`);
            if (ok && bytes) {
                const m = /^PPid:\s*(\d+)/m.exec(new TextDecoder().decode(bytes));
                if (m)
                    parentPid = parseInt(m[1], 10);
            }
        } catch (e) {
            // ignore
        }

        const killIfHowdy = pid => {
            if (!pid || pid <= 1)
                return false;
            try {
                const [ok, cmdBytes] = GLib.file_get_contents(`/proc/${pid}/cmdline`);
                if (!ok || !cmdBytes)
                    return false;
                const cmd = new TextDecoder().decode(cmdBytes).replace(/\u0000/g, ' ');
                if (!cmd.includes('/security/howdy/compare.py') &&
                    !cmd.includes('/lib/security/howdy/compare.py') &&
                    !cmd.includes('/howdy-gtk/init.py'))
                    return false;
                const proc = new Gio.Subprocess({
                    argv: ['/bin/kill', '-TERM', String(pid)],
                    flags: Gio.SubprocessFlags.NONE,
                });
                proc.wait(null);
                return true;
            } catch (e) {
                logMsg(`could not stop howdy pid ${pid}: ${e}`);
                return false;
            }
        };

        // Kill the camera process (parent) first, then the reporter child.
        const killedParent = killIfHowdy(parentPid);
        const killedReporter = killIfHowdy(reporterPid);
        if (killedParent || killedReporter) {
            logMsg(`stopped howdy scanner (parent=${parentPid}:${killedParent}, reporter=${reporterPid}:${killedReporter})`);
        }
    }

    _syncAuthPromptHook() {
        // Watch GNOME's password entry so a typed password can cancel the
        // in-progress face scan immediately and play the padlock animation.
        let prompt = null;
        try {
            const shield = Main.screenShield;
            const dialog = shield ? shield._dialog : null;
            prompt = dialog ? dialog._authPrompt : null;
        } catch (e) {
            prompt = null;
        }
        if (prompt === this._authPromptObj)
            return;
        // Old prompt/entry may already be disposed; just drop references.
        this._authPromptObj = prompt;
        this._authEntryObj = null;
        this._authEntryId = 0;
        if (!prompt)
            return;
        try {
            const entry = prompt._passwordEntry;
            if (!entry || !entry.clutter_text)
                return;
            this._authEntryObj = entry;
            this._authEntryId = entry.clutter_text.connect('activate',
                () => this._onPasswordActivate());
            prompt.connect('destroy', () => {
                if (this._authPromptObj === prompt) {
                    this._authPromptObj = null;
                    this._authEntryObj = null;
                    this._authEntryId = 0;
                }
            });
            logMsg('watching password entry');
        } catch (e) {
            logMsg(`password entry hook failed: ${e}`);
        }
    }

    _onPasswordActivate() {
        let text = '';
        try {
            if (this._authEntryObj) {
                text = this._authEntryObj.get_text?.() ??
                    this._authEntryObj.text ?? '';
            }
        } catch (e) {
            text = '';
        }
        if (!text)
            return; // empty Enter: start / keep Face ID scanning
        logMsg('password submitted');
        this._pendingPasswordCancelUntil = GLib.get_monotonic_time() / 1e6 + 1.5;
        this._interrupt('password');
    }

    _interrupt(state) {
        if (!this._actor)
            return;
        if (this._resultState === state)
            return;
        const now = GLib.get_monotonic_time() / 1e6;

        // Stop the IR camera / Howdy compare process immediately, then ignore
        // any remainder from that helper so it cannot cut this animation short.
        try {
            GLib.file_set_contents(CANCEL_PATH, '1');
        } catch (e) {
            logMsg(`could not write cancel request: ${e}`);
        }
        const info = this._readState();
        this._stopHowdyScanner(info);
        if (info && typeof info.pid === 'number') {
            this._suppressedPid = info.pid;
            this._suppressedUntil = 0;
        } else {
            this._suppressedPid = null;
            this._suppressedUntil = now + 2.0;
        }

        this._lastUnlockInterruptAt = now;
        this._lastUnlockInterruptState = state;
        // Show the matching green fingerprint / password glyph, hold it for
        // 1.05s, then play the full 0.44s disappear transition.
        this._contentState = state;
        this._stateAt = now;
        this._resultState = state;
        this._resultAt = now;
        this._resultFromInterrupt = true;
        this._lastResultState = state;
        this._resultFileTs = Date.now() / 1000 + 0.001;
        this._presence = 'visible';
        this._show(now);
        this._raise();
        this._writeHandoff(now);
        logMsg(`state -> ${state} (interrupt, hold ${RESULT_HOLD[state]}s + out ${HIDE_DURATION}s)`);
    }

    _writeGreeterHandoff(state) {
        // At the GDM greeter the login transition replaces the whole shell.
        // Queue a full replay of the result animation for the user session.
        if (!this._isGreeter || !['success', 'fingerprint', 'password'].includes(state))
            return;
        try {
            const payload = JSON.stringify({
                state,
                stateElapsed: 0,
                shownElapsed: 1.0,
                presence: 'visible',
                hideElapsed: 0,
                pid: this._suppressedPid ?? 0,
                x: this._posX,
                y: this._posY,
                replay: true,
                ts: Date.now() / 1000,
            });
            GLib.file_set_contents(HANDOFF_PATH, payload);
            logMsg(`greeter handoff queued for ${state}`);
        } catch (e) {
            logMsg(`greeter handoff write failed: ${e}`);
        }
    }

    _writeHandoff(now) {
        if (!this._actor || !this._actor.visible || this._presence === 'hidden')
            return;
        try {
            const payload = JSON.stringify({
                state: this._contentState,
                stateElapsed: Math.max(0, now - this._stateAt),
                shownElapsed: Math.max(0, now - this._shownAt),
                presence: this._presence,
                hideElapsed: this._presence === 'hiding' ? Math.max(0, now - this._hideAt) : 0,
                pid: this._suppressedPid ?? 0,
                x: this._posX,
                y: this._posY,
                ts: Date.now() / 1000,
            });
            GLib.file_set_contents(HANDOFF_PATH, payload);
        } catch (e) {
            // non-fatal
        }
    }

    _clearHandoff() {
        try {
            Gio.File.new_for_path(HANDOFF_PATH).delete(null);
        } catch (e) {
            // not present
        }
    }

    _restoreHandoff() {
        if (this._isGreeter) {
            this._clearHandoff();
            return;
        }
        try {
            const [ok, bytes] = GLib.file_get_contents(HANDOFF_PATH);
            if (!ok || !bytes)
                return;
            const h = JSON.parse(new TextDecoder('utf-8').decode(bytes));
            // Always consume it so it can never be replayed later.
            this._clearHandoff();
            if (!h || typeof h.state !== 'string' || !ACTIVE_STATES.has(h.state))
                return;
            const replay = !!h.replay;
            const age = Date.now() / 1000 - (h.ts || 0);
            if (!(age >= 0 && age < (replay ? 15.0 : 8.0)))
                return;
            const now = GLib.get_monotonic_time() / 1e6;
            // Replay handoffs (from the greeter shell) play the full result
            // animation in the new session. Normal handoffs resume by phase.
            const advance = replay ? 0 : Math.max(0, age);
            const stateElapsed = (Number(h.stateElapsed) || 0) + advance;
            const shownElapsed = (Number(h.shownElapsed) || 0) + advance;
            const hideElapsed = (Number(h.hideElapsed) || 0) + advance;
            if (h.presence === 'hiding') {
                if (hideElapsed >= HIDE_DURATION + 0.02)
                    return;
                this._presence = 'hiding';
                this._hideAt = now - hideElapsed;
                this._resultState = RESULT_STATES.has(h.state) ? h.state : null;
            } else {
                // Only result/fingerprint/password animations have a fixed
                // remaining timeline worth carrying across shells.
                if (!RESULT_STATES.has(h.state))
                    return;
                const hold = RESULT_HOLD[h.state] ?? 0.70;
                if (stateElapsed >= hold)
                    return;
                this._presence = 'visible';
                this._resultState = h.state;
                this._resultAt = now - stateElapsed;
                this._lastResultState = h.state;
                this._resultFileTs = Date.now() / 1000 + 0.001;
            }
            this._contentState = h.state;
            this._stateAt = now - Math.min(stateElapsed, 10);
            this._shownAt = now - Math.min(shownElapsed, 10);
            if (typeof h.pid === 'number' && h.pid > 0)
                this._suppressedPid = h.pid;
            if (typeof h.x === 'number' && typeof h.y === 'number')
                this._forcedPos = { x: h.x, y: h.y };
            if (replay)
                this._resultFromInterrupt = true;
            this._lastHowdyActiveAt = now;
            this._show(now);
            this._raise();
            logMsg(`restored handoff state=${this._contentState} presence=${this._presence} stateElapsed=${stateElapsed.toFixed(2)} hideElapsed=${hideElapsed.toFixed(2)}`);
        } catch (e) {
            logMsg(`handoff restore failed: ${e}`);
        }
    }

    _onFingerprintMatch() {
        const now = GLib.get_monotonic_time() / 1e6;
        this._lastFprintMatch = now;
        const locked = !!(Main.screenShield && Main.screenShield.locked);
        if (this._actor && (this._actor.visible || locked || this._isGreeter ||
            now - this._lastHowdyActiveAt < 10.0)) {
            logMsg('fingerprint verify-match');
            this._interrupt('fingerprint');
        }
    }

    _onScreenUnlocked() {
        const now = GLib.get_monotonic_time() / 1e6;
        if (!this._actor)
            return;
        // Face ID success already won: keep its success/hide timeline.
        if (this._contentState === 'success' &&
            (this._resultState === 'success' || this._presence === 'hiding'))
            return;
        if (now - this._lastUnlockInterruptAt < 2.5 &&
            (this._lastUnlockInterruptState === 'password' ||
             this._lastUnlockInterruptState === 'fingerprint')) {
            logMsg('unlock already animated, skipping duplicate');
            return;
        }
        if (this._resultState === 'fingerprint')
            return;
        if (now - this._lastFprintMatch < 2.5) {
            logMsg('unlocked with fingerprint');
            this._interrupt('fingerprint');
            return;
        }
        if (this._resultState === 'password')
            return;
        logMsg('unlocked with password');
        this._interrupt('password');
    }

    _place() {
        if (this._forcedPos) {
            this._posX = this._forcedPos.x;
            this._posY = this._forcedPos.y;
            this._actor.set_position(this._posX, this._posY);
            return;
        }
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._actor)
            return;
        const x = Math.floor(monitor.x + (monitor.width - WIN_W) / 2);
        const y = Math.floor(monitor.y);
        this._posX = x;
        this._posY = y;
        this._actor.set_position(x, y);
    }

    _raise() {
        if (!this._actor)
            return;
        const parent = this._actor.get_parent();
        if (parent)
            parent.set_child_above_sibling(this._actor, null);
    }

    _readState() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._statePath);
            if (!ok || !bytes)
                return null;
            const data = JSON.parse(new TextDecoder('utf-8').decode(bytes));
            if (!data || typeof data.state !== 'string' || typeof data.ts !== 'number')
                return null;
            return {
                state: data.state,
                ts: data.ts,
                pid: data.pid,
                age: Date.now() / 1000 - data.ts,
            };
        } catch (e) {
            return null;
        }
    }

    _show(now) {
        if (!this._actor)
            return;
        if (!this._actor.visible) {
            this._shownAt = now;
            this._place();
            this._raise();
            this._actor.show();
            const mon = Main.layoutManager.primaryMonitor;
            logMsg(`show overlay state=${this._contentState} monitor=${mon ? `${mon.width}x${mon.height}+${mon.x}+${mon.y}` : 'null'}`);
        }
    }

    _hideNow() {
        if (this._actor && this._actor.visible)
            this._actor.hide();
        this._presence = 'hidden';
        this._contentState = 'hidden';
        this._resultState = null;
        this._resultFromInterrupt = false;
        this._forcedPos = null;
        this._clearHandoff();
    }

    _poll() {
        if (!this._actor)
            return;
        if (!this._lockShownId)
            this._connectScreenShield();

        this._syncAuthPromptHook();
        const now = GLib.get_monotonic_time() / 1e6;

        // If a typed password beat Howdy's startup, cancel the scanner as
        // soon as the new reporter appears; the password animation stays.
        if (this._pendingPasswordCancelUntil) {
            if (now >= this._pendingPasswordCancelUntil) {
                this._pendingPasswordCancelUntil = 0;
            } else {
                const pinfo = this._readState();
                if (pinfo && pinfo.age >= 0 && pinfo.age < STALE_SECONDS &&
                    (pinfo.state === 'idle' || pinfo.state === 'scanning') &&
                    pinfo.pid !== this._suppressedPid) {
                    try {
                        GLib.file_set_contents(CANCEL_PATH, '1');
                    } catch (e) {
                        // ignore
                    }
                    this._stopHowdyScanner(pinfo);
                    this._suppressedPid = pinfo.pid;
                    logMsg(`cancelled howdy started after password (pid=${pinfo.pid})`);
                }
            }
        }

        // 0. Disappear transition in progress: no file state can interfere.
        if (this._presence === 'hiding') {
            if (now - this._hideAt >= HIDE_DURATION + 0.02) {
                if (this._resultState)
                    this._consumedResultTs = this._resultFileTs;
                this._hideNow();
            }
            return;
        }

        // 1. Active result presentation: hold -> disappear transition.
        if (this._resultState) {
            const elapsed = now - this._resultAt;
            const hold = RESULT_HOLD[this._resultState] ?? 0.70;

            if (elapsed < hold) {
                // A fresh new attempt (idle/scanning) supersedes an old face
                // result, but never a fingerprint/password interrupt.
                if (!this._resultFromInterrupt) {
                    const info = this._readState();
                    const sameInterruptedReporter = info && info.pid === this._suppressedPid;
                    if (info && !sameInterruptedReporter &&
                        info.age >= 0 && info.age < STALE_SECONDS &&
                        (info.state === 'idle' || info.state === 'scanning') &&
                        info.ts > this._resultFileTs + 0.001) {
                        this._lastHowdyActiveAt = now;
                        this._resultState = null;
                        this._resultFileTs = 0;
                        this._presence = 'visible';
                        this._contentState = info.state;
                        this._stateAt = now;
                        this._show(now);
                        logMsg(`state -> ${info.state} (overrides result)`);
                    }
                }
                return;
            }

            this._presence = 'hiding';
            this._hideAt = now;
            this._writeHandoff(now);
            logMsg(`hiding ${this._contentState}`);
            return;
        }

        // 2. Normal states from the helper.
        const info = this._readState();
        if (this._suppressedPid !== null) {
            if (info && info.pid !== this._suppressedPid) {
                // A new helper process started (new auth attempt): stop ignoring.
                this._suppressedPid = null;
            } else {
                // Ignore lingering updates from the interrupted auth helper.
                if (this._actor.visible)
                    this._hideNow();
                return;
            }
        } else if (this._suppressedUntil && now < this._suppressedUntil) {
            if (this._actor.visible)
                this._hideNow();
            return;
        }
        const fresh = info && info.age >= 0 && info.age < STALE_SECONDS;
        if (!fresh || !ACTIVE_STATES.has(info.state) ||
            info.ts <= this._ignoreFileUntilTs + 0.001) {
            if (this._presence !== 'hidden')
                logMsg(`hide overlay state=${info ? info.state : 'missing'}`);
            this._hideNow();
            return;
        }
        this._lastHowdyActiveAt = now;

        if (RESULT_STATES.has(info.state)) {
            // Ignore the same result file if its timeline already completed.
            if (info.ts <= this._consumedResultTs && !this._actor.visible)
                return;
            this._contentState = info.state;
            this._stateAt = now;
            this._resultState = info.state;
            this._resultAt = now;
            this._lastResultState = info.state;
            this._resultFileTs = info.ts;
            this._presence = 'visible';
            this._show(now);
            this._writeHandoff(now);
            logMsg(`state -> ${info.state} (hold ${RESULT_HOLD[info.state] ?? 0.70}s + out ${HIDE_DURATION}s)`);
            return;
        }

        if (info.state !== this._contentState) {
            this._contentState = info.state;
            this._stateAt = now;
            logMsg(`state -> ${info.state}`);
        }
        this._presence = 'visible';
        this._show(now);
    }

    _onRepaint() {
        if (!this._actor)
            return;
        const now = GLib.get_monotonic_time() / 1e6;
        const cr = this._actor.get_context();
        try {
            if (this._presence === 'hiding') {
                // Freeze the face animation at the moment of unlocking and
                // only animate the wrapper's disappear transition.
                const tHide = this._hideAt - this._shownAt;
                const stateHide = this._hideAt - this._stateAt;
                drawSquircle(
                    cr,
                    tHide,
                    this._contentState,
                    stateHide,
                    stateHide,
                    this._surfaces,
                    now - this._hideAt
                );
            } else {
                drawSquircle(
                    cr,
                    now - this._shownAt,
                    this._contentState,
                    now - this._stateAt,
                    now - this._stateAt,
                    this._surfaces,
                    null
                );
            }
        } catch (e) {
            logMsg(`paint error: ${e}`);
        } finally {
            cr.$dispose();
        }
        if (this._actor.visible && now - this._lastHandoffWrite >= 0.08) {
            this._lastHandoffWrite = now;
            this._writeHandoff(now);
        }
    }
}
