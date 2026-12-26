// Classic Glass Squircle drawing routines for GNOME Shell (GJS + Cairo).
// Port of the updated authsticky_squircle.py, shared with the lock-screen
// extension.  Updated for the new prototype's appear/disappear lifecycle,
// cross-morph success/fail results and fingerprint/password unlock states.

import Cairo from 'cairo';
import GLib from 'gi://GLib';

export const WIN_W = 254;
export const WIN_H = 260;
export const TILE = 114;
export const TILE_X = 70;
export const TILE_Y = 44;
export const TILE_R = 30;
const TILE_CX = TILE_X + TILE / 2;
const TILE_CY = TILE_Y + TILE / 2;
const TWO_PI = Math.PI * 2;

// Must match authsticky_squircle.py / compare.py
export const APPEAR_DURATION = 0.64;
export const HIDE_DURATION = 0.44;

const ACCENT = [100 / 255, 210 / 255, 255 / 255];
const SUCCESS = [48 / 255, 209 / 255, 88 / 255];
const FAIL = [255 / 255, 105 / 255, 97 / 255];
const FAIL_AMBER = [255 / 255, 159 / 255, 10 / 255];

function clamp(v, lo = 0, hi = 1) {
    return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function easeOutCubic(p) {
    p = clamp(p);
    return 1 - Math.pow(1 - p, 3);
}

function easeInOutCubic(p) {
    p = clamp(p);
    return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

function smoothPulse(phase) {
    return 0.5 - 0.5 * Math.cos(TWO_PI * phase);
}

// CSS cubic-bezier(x1, y1, x2, y2)
function cubicBezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const sampleX = t => ((ax * t + bx) * t + cx) * t;
    const sampleY = t => ((ay * t + by) * t + cy) * t;
    const sampleDX = t => (3 * ax * t + 2 * bx) * t + cx;
    return function (x) {
        x = clamp(x);
        if (x <= 0)
            return 0;
        if (x >= 1)
            return 1;
        let t = x;
        for (let i = 0; i < 8; i++) {
            const xv = sampleX(t) - x;
            if (Math.abs(xv) < 1e-5)
                break;
            const d = sampleDX(t);
            if (Math.abs(d) < 1e-6)
                break;
            t = clamp(t - xv / d);
        }
        return sampleY(t);
    };
}

const EASE_APPLE_OUT = cubicBezier(0.22, 1, 0.36, 1);
const EASE_DISAPPEAR = cubicBezier(0.4, 0, 0.2, 1);
const EASE_GLYPH = cubicBezier(0.32, 0, 0.24, 1);
const EASE_BOUNCE = cubicBezier(0.34, 1.48, 0.64, 1);

function appearAnim(p) {
    p = clamp(p);
    const opacity = EASE_APPLE_OUT(clamp(p / 0.60));
    let y, scale;
    if (p < 0.60) {
        const e = EASE_APPLE_OUT(p / 0.60);
        y = lerp(-64, 6, e);
        scale = lerp(0.82, 1.03, e);
    } else if (p < 0.82) {
        const e = EASE_APPLE_OUT((p - 0.60) / 0.22);
        y = lerp(6, -1.5, e);
        scale = lerp(1.03, 0.994, e);
    } else {
        const e = EASE_APPLE_OUT((p - 0.82) / 0.18);
        y = lerp(-1.5, 0, e);
        scale = lerp(0.994, 1, e);
    }
    return { opacity, y, scale };
}

function disappearAnim(p) {
    p = clamp(p);
    const opacity = 1 - EASE_DISAPPEAR(p);
    let y, scale;
    if (p < 0.22) {
        const e = EASE_DISAPPEAR(p / 0.22);
        y = lerp(0, 5, e);
        scale = lerp(1, 0.96, e);
    } else {
        const e = EASE_DISAPPEAR((p - 0.22) / 0.78);
        y = lerp(5, -64, e);
        scale = lerp(0.96, 0.82, e);
    }
    return { opacity, y, scale };
}

function popScale(stateT, duration, ease) {
    const q = clamp(stateT / duration);
    if (q < 0.55)
        return lerp(0.95, 1.045, ease(q / 0.55));
    return lerp(1.045, 1, ease((q - 0.55) / 0.45));
}

function glyphPop(p) {
    p = clamp(p);
    if (p < 0.55) {
        const e = EASE_APPLE_OUT(p / 0.55);
        return { scale: lerp(0.82, 1.06, e), opacity: e };
    }
    const e = EASE_APPLE_OUT((p - 0.55) / 0.45);
    return { scale: lerp(1.06, 1, e), opacity: 1 };
}

function drawStrokeFade(stateT, delay, duration) {
    const p = clamp((stateT - delay) / duration);
    if (p <= 0)
        return null;
    return {
        progress: EASE_APPLE_OUT(p),
        opacity: lerp(0.15, 1, EASE_APPLE_OUT(clamp(p / 0.18))),
    };
}

function ringDrawIn(stateT, delay, duration) {
    const p = clamp((stateT - delay) / duration);
    if (p <= 0)
        return null;
    return {
        progress: EASE_APPLE_OUT(p),
        opacity: EASE_APPLE_OUT(clamp(p / 0.16)),
    };
}

function fpStroke(stateT, delay, duration) {
    const p = clamp((stateT - delay) / duration);
    if (p <= 0)
        return null;
    return {
        progress: EASE_APPLE_OUT(p),
        opacity: EASE_APPLE_OUT(clamp(p / 0.22)),
    };
}

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

export function loadSurfaces(dir) {
    const load = name => {
        try {
            return Cairo.ImageSurface.createFromPNG(GLib.build_filenamev([dir, name]));
        } catch (e) {
            log(`faceid-squircle: failed to load ${name}: ${e}`);
            return null;
        }
    };
    return {
        baseShadow: load('shadow_base.png'),
        glowScan: load('glow_scan.png'),
        glowSuccess: load('glow_success.png'),
        glowFail: load('glow_fail.png'),
    };
}

function paintSurface(cr, surf) {
    if (!surf)
        return;
    cr.save();
    cr.setSourceSurface(surf, 0, 0);
    cr.paint();
    cr.restore();
}

function drawScanEffects(cr, scanT) {
    // Diagonal shimmer veil: 118deg gradient box translated from -80% to 85%
    const box = TILE * 1.8;
    const bx = TILE_CX - box / 2;
    const by = TILE_CY - box / 2;
    let phase = (scanT % 1.25) / 1.25;
    const e = easeInOutCubic(phase);
    const dx = (-0.80 + 1.65 * e) * box;

    const angle = 118 * Math.PI / 180;
    const ux = Math.sin(angle), uy = -Math.cos(angle);
    const glen = box * (Math.abs(ux) + Math.abs(uy));
    const gx0 = bx + box / 2 - ux * glen / 2;
    const gy0 = by + box / 2 - uy * glen / 2;
    const gx1 = bx + box / 2 + ux * glen / 2;
    const gy1 = by + box / 2 + uy * glen / 2;

    const shimmer = new Cairo.LinearGradient(gx0, gy0, gx1, gy1);
    shimmer.addColorStopRGBA(0.38, 1, 1, 1, 0.0);
    shimmer.addColorStopRGBA(0.50, 1, 1, 1, 0.24);
    shimmer.addColorStopRGBA(0.62, 1, 1, 1, 0.0);

    cr.save();
    cr.translate(dx, 0);
    cr.rectangle(bx, by, box, box);
    cr.setSource(shimmer);
    cr.fill();
    cr.restore();

    // Gliding horizontal scan line: top 26 -> 86 -> 26 over 1.2s
    phase = (scanT % 1.2) / 1.2;
    const y = 26 + 60 * (0.5 - 0.5 * Math.cos(TWO_PI * phase));
    let opacity;
    if (phase < 0.15) {
        opacity = 0.9 * easeInOutCubic(phase / 0.15);
    } else if (phase < 0.85) {
        const k = (phase - 0.15) / 0.70;
        opacity = 0.9 + 0.05 * Math.sin(Math.PI * k);
    } else {
        opacity = 0.9 * (1 - easeInOutCubic((phase - 0.85) / 0.15));
    }

    const lx = TILE_X + 20;
    const lw = 74;
    const lh = 2;
    const ly = TILE_Y + y - lh / 2;

    for (const [grow, a] of [[8, 0.08], [5, 0.12], [2.5, 0.16]]) {
        roundedRect(cr, lx - grow, ly - grow / 2, lw + grow * 2, lh + grow, (lh + grow) / 2);
        cr.setSourceRGBA(ACCENT[0], ACCENT[1], ACCENT[2], a * opacity);
        cr.fill();
    }

    const line = new Cairo.LinearGradient(lx, 0, lx + lw, 0);
    line.addColorStopRGBA(0.0, ACCENT[0], ACCENT[1], ACCENT[2], 0.0);
    line.addColorStopRGBA(0.25, ACCENT[0], ACCENT[1], ACCENT[2], 0.95 * opacity);
    line.addColorStopRGBA(0.50, 1, 1, 1, opacity);
    line.addColorStopRGBA(0.75, ACCENT[0], ACCENT[1], ACCENT[2], 0.95 * opacity);
    line.addColorStopRGBA(1.0, ACCENT[0], ACCENT[1], ACCENT[2], 0.0);
    roundedRect(cr, lx, ly, lw, lh, 1.0);
    cr.setSource(line);
    cr.fill();
}

function drawGlassTile(cr, surfaces, state, stateT, scanT) {
    const green = state === 'success' || state === 'fingerprint' || state === 'password';
    const result = green || state === 'fail';
    const m = result || state === 'scanning' ? easeOutCubic(clamp(stateT / 0.35)) : 0;

    if (surfaces.baseShadow)
        paintSurface(cr, surfaces.baseShadow);

    if (state === 'scanning') {
        if (surfaces.glowScan)
            paintSurface(cr, surfaces.glowScan);
    } else if (green) {
        if (surfaces.glowSuccess) {
            cr.save();
            cr.setSourceSurface(surfaces.glowSuccess, 0, 0);
            cr.paintWithAlpha(m);
            cr.restore();
        }
    } else if (state === 'fail') {
        if (surfaces.glowFail) {
            cr.save();
            cr.setSourceSurface(surfaces.glowFail, 0, 0);
            cr.paintWithAlpha(m);
            cr.restore();
        }
    }

    // Inner glass body
    cr.save();
    roundedRect(cr, TILE_X, TILE_Y, TILE, TILE, TILE_R);
    cr.clip();

    const angle = 148 * Math.PI / 180;
    const ux = Math.sin(angle), uy = -Math.cos(angle);
    const length = TILE * (Math.abs(ux) + Math.abs(uy));
    const x0 = TILE_CX - ux * length / 2, y0 = TILE_CY - uy * length / 2;
    const x1 = TILE_CX + ux * length / 2, y1 = TILE_CY + uy * length / 2;

    const body = new Cairo.LinearGradient(x0, y0, x1, y1);
    body.addColorStopRGBA(0.0, 0.225, 0.245, 0.305, 0.80);
    body.addColorStopRGBA(0.40, 0.125, 0.140, 0.185, 0.80);
    body.addColorStopRGBA(0.78, 0.070, 0.080, 0.115, 0.83);
    body.addColorStopRGBA(1.0, 0.045, 0.052, 0.078, 0.86);
    cr.setSource(body);
    cr.paint();

    if (green && m > 0) {
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], 0.17 * m);
        cr.paint();
    } else if (state === 'fail' && m > 0) {
        cr.setSourceRGBA(1.0, 82 / 255, 72 / 255, 0.17 * m);
        cr.paint();
    }

    const spec = new Cairo.LinearGradient(x0, y0, x1, y1);
    spec.addColorStopRGBA(0.0, 1, 1, 1, 0.28 * 0.85);
    spec.addColorStopRGBA(0.28, 1, 1, 1, 0.06 * 0.85);
    spec.addColorStopRGBA(0.52, 1, 1, 1, 0.0);
    spec.addColorStopRGBA(1.0, 1, 1, 1, 0.04 * 0.85);
    cr.setSource(spec);
    cr.paint();

    const bloom = new Cairo.RadialGradient(TILE_X + 32, TILE_Y + 22, 2, TILE_X + 32, TILE_Y + 22, 88);
    bloom.addColorStopRGBA(0.0, 1, 1, 1, 0.065);
    bloom.addColorStopRGBA(1.0, 1, 1, 1, 0.0);
    cr.setSource(bloom);
    cr.paint();

    if (state === 'scanning')
        drawScanEffects(cr, scanT);

    cr.restore();

    // Base rim
    roundedRect(cr, TILE_X + 0.5, TILE_Y + 0.5, TILE - 1, TILE - 1, TILE_R - 0.5);
    const rim = new Cairo.LinearGradient(0, TILE_Y, 0, TILE_Y + TILE);
    rim.addColorStopRGBA(0.0, 1, 1, 1, 0.24);
    rim.addColorStopRGBA(0.16, 1, 1, 1, 0.10);
    rim.addColorStopRGBA(0.84, 1, 1, 1, 0.10);
    rim.addColorStopRGBA(1.0, 1, 1, 1, 0.05);
    cr.setSource(rim);
    cr.setLineWidth(1.0);
    cr.stroke();

    // Inner highlight line
    roundedRect(cr, TILE_X + 1.4, TILE_Y + 1.4, TILE - 2.8, TILE - 2.8, TILE_R - 1.4);
    const inner = new Cairo.LinearGradient(0, TILE_Y, 0, TILE_Y + TILE);
    inner.addColorStopRGBA(0.0, 1, 1, 1, 0.22);
    inner.addColorStopRGBA(0.10, 1, 1, 1, 0.04);
    inner.addColorStopRGBA(0.88, 1, 1, 1, 0.0);
    inner.addColorStopRGBA(1.0, 1, 1, 1, 0.045);
    cr.setSource(inner);
    cr.setLineWidth(1.3);
    cr.stroke();

    if (m > 0) {
        let col, a;
        if (state === 'scanning') {
            col = ACCENT; a = 0.36;
        } else if (state === 'success') {
            col = SUCCESS; a = 0.44;
        } else if (green) {
            col = SUCCESS; a = 0.48;
        } else if (state === 'fail') {
            col = FAIL; a = 0.46;
        }
        if (col) {
            roundedRect(cr, TILE_X + 0.5, TILE_Y + 0.5, TILE - 1, TILE - 1, TILE_R - 0.5);
            cr.setSourceRGBA(col[0], col[1], col[2], a * m);
            cr.setLineWidth(1.2);
            cr.stroke();
        }
    }
}

function strokeBrackets(cr, color, alpha, scale, dashOffset = null) {
    cr.save();
    cr.translate(27, 27);
    cr.scale(scale, scale);
    cr.translate(-27, -27);
    cr.setLineWidth(3.0);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setSourceRGBA(color[0], color[1], color[2], alpha);
    if (dashOffset !== null)
        cr.setDash([22, 22], dashOffset);

    cr.newPath();
    cr.moveTo(6, 17); cr.lineTo(6, 11);
    cr.arc(11, 11, 5, Math.PI, 1.5 * Math.PI);
    cr.lineTo(17, 6);
    cr.stroke();

    cr.newPath();
    cr.moveTo(37, 6); cr.lineTo(43, 6);
    cr.arc(43, 11, 5, -Math.PI / 2, 0);
    cr.lineTo(48, 17);
    cr.stroke();

    cr.newPath();
    cr.moveTo(48, 37); cr.lineTo(48, 43);
    cr.arc(43, 43, 5, 0, Math.PI / 2);
    cr.lineTo(37, 48);
    cr.stroke();

    cr.newPath();
    cr.moveTo(17, 48); cr.lineTo(11, 48);
    cr.arc(11, 43, 5, Math.PI / 2, Math.PI);
    cr.lineTo(6, 37);
    cr.stroke();

    cr.restore();
}

function strokeFace(cr, color, alpha, blink, smileShift, dashOffset = null) {
    cr.save();
    cr.setLineWidth(2.9);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setSourceRGBA(color[0], color[1], color[2], alpha);
    if (dashOffset !== null)
        cr.setDash([24, 24], dashOffset);

    const midY = 21.6, half = 2.1 * blink;
    for (const ex of [18.5, 35.5]) {
        cr.newPath();
        cr.moveTo(ex, midY - half);
        cr.lineTo(ex, midY + half);
        cr.stroke();
    }

    cr.newPath();
    cr.moveTo(27.2, 19.5);
    cr.lineTo(27.2, 28.7);
    cr.arc(25.4, 28.7, 1.8, 0, Math.PI / 2);
    cr.lineTo(23.8, 30.5);
    cr.stroke();

    const y = smileShift;
    cr.newPath();
    cr.moveTo(18.8, 34.8 + y);
    cr.curveTo(21.0, 37.6 + y, 23.8, 39.0 + y, 27.0, 39.0 + y);
    cr.curveTo(30.2, 39.0 + y, 33.0, 37.6 + y, 35.2, 34.8 + y);
    cr.stroke();
    cr.restore();
}

function drawSuccessMark(cr, stateT) {
    const ring = ringDrawIn(stateT, 0.04, 0.46);
    if (ring) {
        cr.save();
        cr.setLineWidth(2.6);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], ring.opacity);
        cr.newPath();
        cr.arc(27, 27, 24.5, -Math.PI / 2, -Math.PI / 2 + TWO_PI * ring.progress);
        cr.stroke();
        cr.restore();
    }

    const draw = drawStrokeFade(stateT, 0.09, 0.34);
    if (!draw)
        return;
    const pop = glyphPop((stateT - 0.08) / 0.38);
    if (pop.opacity <= 0)
        return;

    const p0 = [17.5, 27.5], p1 = [24.0, 34.0], p2 = [37.0, 20.5];
    const l1 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const l2 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const d = (l1 + l2) * draw.progress;

    cr.save();
    cr.translate(27, 27);
    cr.scale(pop.scale, pop.scale);
    cr.translate(-27, -27);
    cr.setLineWidth(3.1);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], draw.opacity * pop.opacity);
    cr.newPath();
    cr.moveTo(p0[0], p0[1]);
    if (d <= l1) {
        const k = d / l1;
        cr.lineTo(lerp(p0[0], p1[0], k), lerp(p0[1], p1[1], k));
    } else {
        cr.lineTo(p1[0], p1[1]);
        const k = clamp((d - l1) / l2);
        cr.lineTo(lerp(p1[0], p2[0], k), lerp(p1[1], p2[1], k));
    }
    cr.stroke();
    cr.restore();
}

function drawFailMark(cr, stateT) {
    const ring = ringDrawIn(stateT, 0.02, 0.38);
    if (ring) {
        cr.save();
        const grad = new Cairo.LinearGradient(0, 0, 54, 54);
        grad.addColorStopRGBA(0.0, FAIL[0], FAIL[1], FAIL[2], ring.opacity);
        grad.addColorStopRGBA(1.0, FAIL_AMBER[0], FAIL_AMBER[1], FAIL_AMBER[2], ring.opacity);
        cr.setLineWidth(2.6);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSource(grad);
        cr.newPath();
        cr.arc(27, 27, 24.5, -Math.PI / 2, -Math.PI / 2 + TWO_PI * ring.progress);
        cr.stroke();
        cr.restore();
    }

    const pop = glyphPop((stateT - 0.06) / 0.32);
    if (pop.opacity <= 0)
        return;
    const d1 = drawStrokeFade(stateT, 0.07, 0.24);
    const d2 = drawStrokeFade(stateT, 0.12, 0.24);

    cr.save();
    cr.translate(27, 27);
    cr.scale(pop.scale, pop.scale);
    cr.translate(-27, -27);
    cr.setLineWidth(2.9);
    cr.setLineCap(Cairo.LineCap.ROUND);

    const ratio = Math.SQRT2 * 0.5; // 15px diagonal => 21.213 length, used below
    void ratio;
    const drawLine = (draw, x0, y0, x1, y1) => {
        if (!draw)
            return;
        const k = draw.progress;
        cr.setSourceRGBA(FAIL[0], FAIL[1], FAIL[2], draw.opacity * pop.opacity);
        cr.newPath();
        cr.moveTo(x0, y0);
        cr.lineTo(lerp(x0, x1, k), lerp(y0, y1, k));
        cr.stroke();
    };
    drawLine(d1, 19.5, 19.5, 34.5, 34.5);
    drawLine(d2, 34.5, 19.5, 19.5, 34.5);
    cr.restore();
}

function drawFingerprint(cr, stateT) {
    const pop = glyphPop((stateT - 0.05) / 0.36);
    if (pop.opacity <= 0)
        return;

    cr.save();
    cr.translate(27, 27);
    cr.scale(pop.scale, pop.scale);
    cr.translate(-27, -27);
    cr.setLineWidth(2.2);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    const delays = [0.05, 0.09, 0.13, 0.16, 0.19];
    const durations = [0.34, 0.32, 0.28, 0.24, 0.24];
    const paths = [
        c => {
            c.moveTo(19.2, 25.5);
            c.arc(27.0, 25.5, 7.8, Math.PI, 2 * Math.PI);
            c.curveTo(34.8, 30.3, 33.4, 33.3, 32.0, 35.7);
        },
        c => {
            c.moveTo(22.8, 25.5);
            c.arc(27.0, 25.5, 4.2, Math.PI, 2 * Math.PI);
            c.curveTo(31.2, 29.5, 30.2, 32.3, 28.6, 35.0);
        },
        c => {
            c.moveTo(27.0, 24.8);
            c.curveTo(27.0, 29.0, 26.2, 32.3, 24.4, 35.4);
        },
        c => {
            c.moveTo(16.5, 29.8);
            c.curveTo(16.5, 31.8, 17.1, 33.7, 18.1, 35.3);
        },
        c => {
            c.moveTo(20.6, 29.4);
            c.curveTo(20.6, 32.2, 20.0, 34.4, 19.0, 36.2);
        },
    ];

    for (let i = 0; i < paths.length; i++) {
        const draw = fpStroke(stateT, delays[i], durations[i]);
        if (!draw)
            continue;
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], draw.opacity * pop.opacity);
        cr.setDash([42, 42], 42 * (1 - draw.progress));
        cr.newPath();
        paths[i](cr);
        cr.stroke();
    }
    cr.restore();
}

function drawPassword(cr, stateT) {
    const pop = glyphPop((stateT - 0.05) / 0.36);
    if (pop.opacity <= 0)
        return;

    cr.save();
    cr.translate(27, 27);
    cr.scale(pop.scale, pop.scale);
    cr.translate(-27, -27);
    cr.setLineWidth(2.3);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    const drawRect = fpStroke(stateT, 0.05, 0.32);
    if (drawRect) {
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], drawRect.opacity * pop.opacity);
        cr.setDash([48, 48], 48 * (1 - drawRect.progress));
        roundedRect(cr, 19, 25.5, 16, 11.5, 3);
        cr.stroke();
    }

    const drawPath = fpStroke(stateT, 0.11, 0.30);
    if (drawPath) {
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], drawPath.opacity * pop.opacity);
        cr.setDash([46, 46], 46 * (1 - drawPath.progress));
        cr.newPath();
        cr.moveTo(22.5, 25.5);
        cr.lineTo(22.5, 21.3);
        cr.curveTo(22.5, 17.9, 25.0, 16.9, 27.7, 16.9);
        cr.curveTo(30.0, 16.9, 31.3, 18.1, 31.3, 19.9);
        cr.stroke();
        cr.newPath();
        cr.moveTo(27.0, 30.2);
        cr.lineTo(27.0, 32.6);
        cr.stroke();
    }
    cr.restore();
}

function drawIcon(cr, state, stateT, t, scanT, appearT) {
    cr.save();
    cr.translate(TILE_X + (TILE - 54) / 2, TILE_Y + (TILE - 54) / 2);

    const resultLike = state === 'success' || state === 'fail' ||
        state === 'fingerprint' || state === 'password';
    let brAlpha = 0.92, brScale = 1.0;
    let faceAlpha = 0.92, faceScale = 1.0;
    if (resultLike) {
        brAlpha = 0.92 * (1 - EASE_GLYPH(clamp(stateT / 0.21)));
        brScale = lerp(1.0, 0.76, EASE_GLYPH(clamp(stateT / 0.24)));
        faceAlpha = 0.92 * (1 - EASE_GLYPH(clamp(stateT / 0.20)));
        faceScale = lerp(1.0, 0.76, EASE_GLYPH(clamp(stateT / 0.23)));
    }

    // Appear stroke-draw reveal (glyph-stroke-in, when idle & appearing)
    let brDash = null, faceDash = null;
    if (state === 'idle' && appearT < 0.68) {
        const qb = clamp((appearT - 0.14) / 0.42);
        const eb = EASE_APPLE_OUT(qb);
        brDash = 22 * (1 - eb);
        brAlpha *= lerp(0.2, 1, eb);
        const qf = clamp((appearT - 0.28) / 0.38);
        const ef = EASE_APPLE_OUT(qf);
        faceDash = 24 * (1 - ef);
        faceAlpha *= lerp(0.2, 1, ef);
    }

    if (state === 'scanning') {
        const pulse = smoothPulse((t % 1.15) / 1.15);
        const bracketScale = 1.0 + 0.07 * pulse;
        const bracketAlpha = 0.85 + 0.15 * pulse;
        const blinkPhase = (t % 1.4) / 1.4;
        let blink = 1.0;
        if (blinkPhase > 0.42 && blinkPhase < 0.58) {
            const u = (blinkPhase - 0.42) / 0.16;
            blink = 1.0 - 0.82 * Math.sin(Math.PI * u);
        }
        const smileShift = 0.8 * smoothPulse((t % 1.2) / 1.2);
        strokeBrackets(cr, ACCENT, bracketAlpha * brAlpha, bracketScale * brScale);
        cr.save();
        cr.translate(27, 27);
        cr.scale(faceScale, faceScale);
        cr.translate(-27, -27);
        strokeFace(cr, [1, 1, 1], 0.92 * faceAlpha, blink, smileShift);
        cr.restore();
    } else {
        if (brAlpha > 0.003)
            strokeBrackets(cr, [1, 1, 1], brAlpha, brScale, brDash);
        if (faceAlpha > 0.003) {
            cr.save();
            cr.translate(27, 27);
            cr.scale(faceScale, faceScale);
            cr.translate(-27, -27);
            strokeFace(cr, [1, 1, 1], faceAlpha, 1.0, 0.0, faceDash);
            cr.restore();
        }
    }

    // Success ring is also visible behind fingerprint/password glyphs
    if (state === 'fingerprint' || state === 'password') {
        cr.save();
        cr.setLineWidth(2.6);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(SUCCESS[0], SUCCESS[1], SUCCESS[2], 1.0);
        cr.newPath();
        cr.arc(27, 27, 24.5, -Math.PI / 2, -Math.PI / 2 + TWO_PI);
        cr.stroke();
        cr.restore();
        if (state === 'fingerprint')
            drawFingerprint(cr, stateT);
        else
            drawPassword(cr, stateT);
    } else if (state === 'success') {
        drawSuccessMark(cr, stateT);
    } else if (state === 'fail') {
        drawFailMark(cr, stateT);
    }

    cr.restore();
}

export function drawSquircle(cr, t, state, stateT, scanT, surfaces, hideT = null) {
    // Clear to fully transparent
    cr.save();
    cr.setOperator(Cairo.Operator.CLEAR);
    cr.paint();
    cr.restore();

    const ap = appearAnim(clamp(t / APPEAR_DURATION));
    const dp = hideT === null ? { opacity: 1, y: 0, scale: 1 } : disappearAnim(clamp(hideT / HIDE_DURATION));

    let dx = 0.0;
    let stateScale = 1.0;
    if (state === 'idle') {
        stateScale *= 1.0 + 0.032 * smoothPulse((t % 4.4) / 4.4);
    } else if (state === 'success') {
        stateScale *= popScale(stateT, 0.48, EASE_APPLE_OUT);
    } else if (state === 'fingerprint' || state === 'password') {
        stateScale *= popScale(stateT, 0.42, EASE_BOUNCE);
    } else if (state === 'fail') {
        const omega = Math.sqrt(620.0 - 81.0);
        dx = (420.0 / omega) * Math.exp(-9.0 * stateT) * Math.sin(omega * stateT) * 0.55;
    }

    const opacity = clamp(ap.opacity * dp.opacity, 0, 1);
    const scale = ap.scale * dp.scale * stateScale;
    const y = ap.y + dp.y;

    cr.save();
    cr.pushGroup();

    cr.save();
    cr.translate(TILE_CX + dx, TILE_CY + y);
    cr.scale(scale, scale);
    cr.translate(-TILE_CX, -TILE_CY);

    drawGlassTile(cr, surfaces, state, stateT, scanT);
    drawIcon(cr, state, stateT, t, scanT, t);

    cr.restore();

    cr.popGroupToSource();
    cr.paintWithAlpha(opacity);
    cr.restore();
}
