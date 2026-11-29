const FORMATS = [
    { id: "original", name: "Original (full frame)", w: 0, h: 0, head: 0, info: "Full camera frame, no cropping." },
    { id: "passport-35x45", name: "Passport / ID, 35×45 mm (EU, ISO)", w: 827, h: 1063, head: 0.74, info: "35×45 mm at 600 dpi, 827×1063 px. Head about 74% of the height." },
    { id: "passport-35x45-300", name: "Passport / ID, 35×45 mm, 300 dpi", w: 413, h: 531, head: 0.74, info: "35×45 mm at 300 dpi, 413×531 px." },
    { id: "passport-2x2", name: "US passport, 2×2 in", w: 1200, h: 1200, head: 0.6, info: "2×2 in at 600 dpi, 1200×1200 px. Head 50–69% of the height." },
    { id: "card-3x4", name: "Loyalty / ID card, 3:4", w: 600, h: 800, head: 0.62, info: "600×800 px portrait." },
    { id: "profile-square", name: "Profile picture, square", w: 1024, h: 1024, head: 0.55, info: "1024×1024 px, suits most profile pages." },
    { id: "portrait-4x5", name: "Portrait, 4:5", w: 800, h: 1000, head: 0.6, info: "800×1000 px." },
    { id: "badge-3x2", name: "Badge, landscape 3:2", w: 1200, h: 800, head: 0.7, info: "1200×800 px landscape." }
];
const FORMAT_BY_ID = Object.fromEntries(FORMATS.map(function (f) { return [f.id, f]; }));
const MAX_SHOTS = 30;
const PREVIEW_SIZE = 480;

const $ = function (id) { return document.getElementById(id); };
const video = $("video"), overlay = $("overlay"), frame = $("frame"), frameEmpty = $("frame-empty");
const statusEl = $("status"), faceInfo = $("face-info");
const startBtn = $("start"), captureBtn = $("capture"), stopBtn = $("stop"), flipBtn = $("flip");
const cameraSel = $("camera"), formatSel = $("format"), formatInfo = $("format-info"), fileTypeSel = $("filetype");
const autoEl = $("auto"), mirrorEl = $("mirror");
const shotsEl = $("shots"), shotsEmpty = $("shots-empty"), countEl = $("count"), shotTemplate = $("shot-template");

let stream = null;
let faceReady = false;
let live = null;            // smoothed face {x, y, s} in video pixels
let liveMissed = 0;
let liveCount = 0;
let shown = null;           // crop rectangle currently drawn on the overlay
let shots = [];
let nextId = 1;
let tickTimer = 0;
let animating = false;

function setStatus(text, isError) {
    statusEl.textContent = text;
    statusEl.classList.toggle("error", !!isError);
}

function fillFormats(select, selected) {
    select.textContent = "";
    for (const f of FORMATS) {
        const o = document.createElement("option");
        o.value = f.id;
        o.textContent = f.name;
        select.append(o);
    }
    select.value = selected;
}

/* ---------- Camera ---------- */

async function refreshDevices(currentId) {
    let devices = [];
    try {
        devices = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === "videoinput"; });
    } catch (e) { /* keep the default entry */ }
    cameraSel.textContent = "";
    const def = document.createElement("option");
    def.value = "";
    def.textContent = "Default camera";
    cameraSel.append(def);
    devices.forEach(function (d, i) {
        const o = document.createElement("option");
        o.value = d.deviceId;
        o.textContent = d.label || "Camera " + (i + 1);
        cameraSel.append(o);
    });
    if (currentId) cameraSel.value = currentId;
    flipBtn.hidden = devices.length < 2;
}

async function startCamera(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus("This browser cannot access a camera here. A secure (https) page and a recent browser are required.", true);
        return;
    }
    stopCamera(true);
    setStatus("Starting camera…");
    const constraints = { audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 } } };
    if (deviceId) constraints.video.deviceId = { exact: deviceId };
    else constraints.video.facingMode = "user";
    try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
        const msg = e && e.name === "NotAllowedError" ? "Camera access was denied. Allow it in the browser's site settings and try again."
            : e && (e.name === "NotFoundError" || e.name === "OverconstrainedError") ? "No matching camera was found."
            : e && e.name === "NotReadableError" ? "The camera is in use by another application."
            : "Could not start the camera: " + (e && e.message ? e.message : e);
        setStatus(msg, true);
        return;
    }
    const track = stream.getVideoTracks()[0];
    const settings = track.getSettings();
    video.srcObject = stream;
    try { await video.play(); } catch (e) { /* autoplay is allowed for muted video */ }
    await new Promise(function (resolve) {
        if (video.videoWidth) resolve(); else video.addEventListener("loadedmetadata", resolve, { once: true });
    });
    frame.style.setProperty("--ar", String(video.videoWidth / video.videoHeight));
    frameEmpty.hidden = true;
    mirrorEl.checked = settings.facingMode !== "environment";
    applyMirror();
    await refreshDevices(settings.deviceId);
    startBtn.disabled = true;
    stopBtn.disabled = false;
    captureBtn.disabled = false;
    setStatus("Camera ready, " + video.videoWidth + "×" + video.videoHeight + ". Look at the camera and take the photo (Space).");
    live = null; liveMissed = 0; liveCount = 0; shown = null;
    scheduleTick(0);
    startAnimation();
    if (faceReady) Face.loadPupils().catch(function () {});
}

function stopCamera(keepStatus) {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null;
    video.srcObject = null;
    clearTimeout(tickTimer);
    animating = false;
    live = null;
    frameEmpty.hidden = false;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    captureBtn.disabled = true;
    const ctx = overlay.getContext("2d");
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    updateFaceInfo();
    if (!keepStatus) setStatus("Camera stopped.");
}

function applyMirror() {
    frame.classList.toggle("mirrored", mirrorEl.checked);
}

/* ---------- Live face tracking and overlay ---------- */

function currentFormat() { return FORMAT_BY_ID[formatSel.value]; }

function updateFaceInfo() {
    if (!faceReady) return;
    if (!stream) faceInfo.textContent = autoEl.checked ? "Face detection ready." : "Face detection is off.";
    else if (!autoEl.checked) faceInfo.textContent = "Face detection is off. The crop is centred.";
    else if (!live) faceInfo.textContent = "No face found yet. Face the camera in good light.";
    else if (liveCount > 1) faceInfo.textContent = "Several faces found, using the largest.";
    else faceInfo.textContent = "Face found, crop is centred on it.";
}

function scheduleTick(delay) {
    clearTimeout(tickTimer);
    tickTimer = setTimeout(tick, delay);
}

function tick() {
    if (!stream) return;
    if (!faceReady || !autoEl.checked || document.hidden || video.readyState < 2) {
        scheduleTick(300);
        return;
    }
    const r = Face.detect(video, video.videoWidth, video.videoHeight, { width: 320, memory: true });
    liveCount = r.count;
    if (r.best) {
        liveMissed = 0;
        if (live) {
            live.x += (r.best.x - live.x) * 0.4;
            live.y += (r.best.y - live.y) * 0.4;
            live.s += (r.best.s - live.s) * 0.4;
        } else {
            live = { x: r.best.x, y: r.best.y, s: r.best.s };
        }
    } else if (++liveMissed > 8) {
        live = null;
    }
    updateFaceInfo();
    scheduleTick(150);
}

function targetRect() {
    const f = currentFormat();
    const iw = video.videoWidth, ih = video.videoHeight;
    const aspect = f.w ? f.w / f.h : iw / ih;
    return Face.cropRect(iw, ih, autoEl.checked ? live : null, aspect, f.head, 1, 0, 0);
}

function startAnimation() {
    if (animating) return;
    animating = true;
    requestAnimationFrame(animate);
}

function animate() {
    if (!animating || !stream) return;
    drawOverlay();
    requestAnimationFrame(animate);
}

function drawOverlay() {
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(frame.clientWidth * dpr), ch = Math.round(frame.clientHeight * dpr);
    if (overlay.width !== cw || overlay.height !== ch) { overlay.width = cw; overlay.height = ch; }
    const ctx = overlay.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);
    if (!video.videoWidth) return;

    const t = targetRect();
    if (!shown) shown = Object.assign({}, t);
    for (const k of ["cx", "cy", "w", "h"]) shown[k] += (t[k] - shown[k]) * 0.2;

    const k = cw / video.videoWidth;
    const x = (shown.cx - shown.w / 2) * k, y = (shown.cy - shown.h / 2) * k;
    const w = shown.w * k, h = shown.h * k;
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#ff9e45";

    // Dim everything outside the crop.
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    ctx.rect(x, y, w, h);
    ctx.fill("evenodd");
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = accent;
    ctx.strokeRect(x, y, w, h);

    // Head guide.
    const head = currentFormat().head;
    if (head > 0) {
        const hh = h * head;
        ctx.setLineDash([8 * dpr, 6 * dpr]);
        ctx.lineWidth = 2 * dpr;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, hh * 0.39, hh / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
    }
}

/* ---------- Rendering a shot ---------- */

function outputSize(shot, fmt) {
    if (!fmt.w) return { w: shot.w, h: shot.h };
    return { w: fmt.w, h: fmt.h };
}

function renderShot(shot, canvas, outW, outH) {
    const a = shot.adj;
    const fmt = FORMAT_BY_ID[a.format];
    const rect = Face.cropRect(shot.w, shot.h, shot.face, outW / outH, fmt.head, a.zoom / 100, a.dx / 100, a.dy / 100);
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingQuality = "high";
    ctx.save();
    ctx.translate(outW / 2, outH / 2);
    const k = outW / rect.w;
    ctx.scale(k, k);
    if (a.mirror) ctx.scale(-1, 1);
    if (a.level && shot.tilt !== null) ctx.rotate(-shot.tilt);
    ctx.drawImage(shot.bmp, -rect.cx, -rect.cy);
    ctx.restore();

    if (a.bright !== 0 || a.contrast !== 0) {
        const img = ctx.getImageData(0, 0, outW, outH);
        const d = img.data;
        const c = 1 + a.contrast / 50;
        const lut = new Uint8ClampedArray(256);
        for (let i = 0; i < 256; i++) lut[i] = (i - 128) * c + 128 + a.bright * 2.55;
        for (let i = 0; i < d.length; i += 4) {
            d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]];
        }
        ctx.putImageData(img, 0, 0);
    }
}

function previewSize(shot) {
    const fmt = FORMAT_BY_ID[shot.adj.format];
    const o = outputSize(shot, fmt);
    const s = PREVIEW_SIZE / Math.max(o.w, o.h);
    return { w: Math.round(o.w * s), h: Math.round(o.h * s) };
}

function schedulePreview(shot) {
    if (shot.pending) return;
    shot.pending = true;
    requestAnimationFrame(function () {
        shot.pending = false;
        if (shot.removed) return;
        const p = previewSize(shot);
        renderShot(shot, shot.ui.preview, p.w, p.h);
        const fmt = FORMAT_BY_ID[shot.adj.format];
        const o = outputSize(shot, fmt);
        shot.ui.info.textContent = shot.time.toLocaleTimeString() + " / " + shot.w + "×" + shot.h + " original / saves as " + o.w + "×" + o.h;
    });
}

/* ---------- Saving ---------- */

function pad(n) { return String(n).padStart(2, "0"); }
function stamp(d) {
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
}

function toBlob(canvas) {
    const png = fileTypeSel.value === "png";
    return new Promise(function (resolve) {
        canvas.toBlob(resolve, png ? "image/png" : "image/jpeg", 0.95);
    });
}

async function saveCropped(shot) {
    const fmt = FORMAT_BY_ID[shot.adj.format];
    const o = outputSize(shot, fmt);
    const canvas = document.createElement("canvas");
    renderShot(shot, canvas, o.w, o.h);
    const blob = await toBlob(canvas);
    download(blob, "mugshot-" + stamp(shot.time) + "-" + fmt.id + "." + (fileTypeSel.value === "png" ? "png" : "jpg"));
}

async function saveOriginal(shot) {
    const canvas = document.createElement("canvas");
    canvas.width = shot.w;
    canvas.height = shot.h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, shot.w, shot.h);
    ctx.drawImage(shot.bmp, 0, 0);
    const blob = await toBlob(canvas);
    download(blob, "mugshot-" + stamp(shot.time) + "-original." + (fileTypeSel.value === "png" ? "png" : "jpg"));
}

/* ---------- Gallery ---------- */

function updateCount() {
    countEl.textContent = String(shots.length);
    countEl.hidden = shots.length === 0;
    shotsEmpty.hidden = shots.length > 0;
}

function bindRange(shot, node, cls, key, format) {
    const input = node.querySelector(".s-" + cls), out = node.querySelector(".o-" + cls);
    input.addEventListener("input", function () {
        shot.adj[key] = Number(input.value);
        out.textContent = format ? format(input.value) : input.value;
        schedulePreview(shot);
    });
    return function reset() { input.value = key === "zoom" ? 100 : 0; shot.adj[key] = Number(input.value); out.textContent = format ? format(input.value) : input.value; };
}

function addShot(shot) {
    const node = shotTemplate.content.firstElementChild.cloneNode(true);
    const q = function (sel) { return node.querySelector(sel); };
    shot.ui = { node: node, preview: q(".shot-preview"), info: q(".shot-info"), level: q(".s-level"), levelText: q(".level-text") };

    const formatEl = q(".s-format");
    fillFormats(formatEl, shot.adj.format);
    formatEl.addEventListener("change", function () { shot.adj.format = formatEl.value; schedulePreview(shot); });

    const resets = [
        bindRange(shot, node, "bright", "bright"),
        bindRange(shot, node, "contrast", "contrast"),
        bindRange(shot, node, "zoom", "zoom", function (v) { return v + "%"; }),
        bindRange(shot, node, "dx", "dx"),
        bindRange(shot, node, "dy", "dy")
    ];
    const mirrorBox = q(".s-mirror");
    mirrorBox.addEventListener("change", function () { shot.adj.mirror = mirrorBox.checked; schedulePreview(shot); });
    shot.ui.level.addEventListener("change", function () { shot.adj.level = shot.ui.level.checked; schedulePreview(shot); });
    q(".s-reset").addEventListener("click", function () {
        resets.forEach(function (r) { r(); });
        mirrorBox.checked = false; shot.adj.mirror = false;
        shot.ui.level.checked = false; shot.adj.level = false;
        schedulePreview(shot);
    });
    q(".s-save").addEventListener("click", function () { saveCropped(shot); });
    q(".s-original").addEventListener("click", function () { saveOriginal(shot); });
    q(".s-delete").addEventListener("click", function () {
        shot.removed = true;
        shot.bmp.close();
        shots = shots.filter(function (s) { return s !== shot; });
        node.remove();
        updateCount();
    });

    shotsEl.prepend(node);
    shots.push(shot);
    updateCount();
    schedulePreview(shot);
}

async function capture() {
    if (!stream || !video.videoWidth) return;
    if (shots.length >= MAX_SHOTS) {
        setStatus("Delete a few photos first (the limit is " + MAX_SHOTS + ").", true);
        return;
    }
    const bmp = await createImageBitmap(video);
    const liveCopy = live && autoEl.checked ? { x: live.x, y: live.y, s: live.s } : null;
    const shot = {
        id: nextId++, bmp: bmp, w: bmp.width, h: bmp.height, time: new Date(),
        face: liveCopy, tilt: null, removed: false, pending: false,
        adj: { format: formatSel.value, bright: 0, contrast: 0, zoom: 100, dx: 0, dy: 0, level: false, mirror: false }
    };
    addShot(shot);
    setStatus("Photo taken. It is below, ready to adjust and save.");
    if (faceReady && autoEl.checked) refineShot(shot);
}

async function refineShot(shot) {
    try { await Face.loadPupils(); } catch (e) { /* levelling stays unavailable */ }
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    if (shot.removed) return;
    const r = Face.detect(shot.bmp, shot.w, shot.h, { width: 640, memory: false, pupils: true });
    if (r.best) {
        shot.face = { x: r.best.x, y: r.best.y, s: r.best.s };
        if (r.best.eyes) {
            shot.tilt = Face.tilt(r.best.eyes);
            const deg = (shot.tilt * 180 / Math.PI).toFixed(1);
            shot.ui.level.disabled = false;
            shot.ui.levelText.textContent = "Level the eyes (" + deg + "°)";
        }
    }
    schedulePreview(shot);
}

/* ---------- Wiring ---------- */

fillFormats(formatSel, "passport-35x45");
function showFormatInfo() { formatInfo.textContent = currentFormat().info; shown = null; }
showFormatInfo();
formatSel.addEventListener("change", showFormatInfo);
mirrorEl.addEventListener("change", applyMirror);
autoEl.addEventListener("change", function () { if (!autoEl.checked) live = null; updateFaceInfo(); });
startBtn.addEventListener("click", function () { startCamera(cameraSel.value); });
stopBtn.addEventListener("click", function () { stopCamera(false); });
captureBtn.addEventListener("click", capture);
cameraSel.addEventListener("change", function () { if (stream) startCamera(cameraSel.value); });
flipBtn.addEventListener("click", function () {
    const opts = Array.from(cameraSel.options).filter(function (o) { return o.value; });
    if (opts.length < 2) return;
    const i = opts.findIndex(function (o) { return o.value === cameraSel.value; });
    cameraSel.value = opts[(i + 1) % opts.length].value;
    startCamera(cameraSel.value);
});
document.addEventListener("keydown", function (e) {
    if (e.code !== "Space" || e.repeat || !stream) return;
    if (e.target.closest && e.target.closest("input, select, textarea, button, summary, a")) return;
    e.preventDefault();
    capture();
});
window.addEventListener("pagehide", function () { stopCamera(true); });

updateCount();
Face.load().then(function () {
    faceReady = true;
    updateFaceInfo();
    if (stream) Face.loadPupils().catch(function () {});
}).catch(function () {
    faceInfo.textContent = "Face detection could not be loaded. Photos are cropped to the centre; use Adjust to move them.";
    autoEl.checked = false;
    autoEl.disabled = true;
});
