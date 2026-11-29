// Face detection (pico.js / lploc.js, pure JavaScript) and crop geometry.
// Coordinates returned are in pixels of the source image passed in.
const Face = (function () {
    const BASE = "dist/pico/";
    const LIVE_THRESHOLD = 25;   // detections are summed over the last few frames
    const SHOT_THRESHOLD = 8;    // single frame
    const MEMORY_FRAMES = 4;

    let classify = null;
    let localizePupil = null;
    let pupilPromise = null;
    const memory = pico.instantiate_detection_memory(MEMORY_FRAMES);

    const work = document.createElement("canvas");
    const wctx = work.getContext("2d", { willReadFrequently: true });

    async function fetchBytes(name) {
        const res = await fetch(BASE + name);
        if (!res.ok) throw new Error("Could not load " + name);
        return new Int8Array(await res.arrayBuffer());
    }

    async function load() {
        classify = pico.unpack_cascade(await fetchBytes("facefinder"));
    }

    function loadPupils() {
        if (!pupilPromise) {
            pupilPromise = fetchBytes("puploc.bin").then(function (bytes) {
                localizePupil = lploc.unpack_localizer(bytes);
            });
            pupilPromise.catch(function () { pupilPromise = null; });
        }
        return pupilPromise;
    }

    function toGray(source, sw, sh, width) {
        const scale = Math.min(1, width / sw);
        const w = Math.max(1, Math.round(sw * scale));
        const h = Math.max(1, Math.round(sh * scale));
        work.width = w;
        work.height = h;
        wctx.drawImage(source, 0, 0, w, h);
        const rgba = wctx.getImageData(0, 0, w, h).data;
        const pixels = new Uint8Array(w * h);
        for (let i = 0, j = 0; i < pixels.length; i++, j += 4) {
            pixels[i] = (2 * rgba[j] + 7 * rgba[j + 1] + rgba[j + 2]) / 10;
        }
        return { pixels: pixels, nrows: h, ncols: w, ldim: w, scale: scale };
    }

    // Returns { count, best: {x, y, s, eyes?} | null }. best.x/y is the face centre, s its size.
    function detect(source, sw, sh, opts) {
        if (!classify || !sw || !sh) return { count: 0, best: null };
        const useMemory = !!opts.memory;
        const image = toGray(source, sw, sh, opts.width);
        const minsize = Math.max(20, Math.round(Math.min(image.nrows, image.ncols) * 0.15));
        let dets = pico.run_cascade(image, classify, {
            shiftfactor: 0.1,
            minsize: minsize,
            maxsize: Math.min(image.nrows, image.ncols),
            scalefactor: 1.1
        });
        if (useMemory) dets = memory(dets);
        dets = pico.cluster_detections(dets, 0.2);
        const threshold = useMemory ? LIVE_THRESHOLD : SHOT_THRESHOLD;
        dets = dets.filter(function (d) { return d[3] > threshold; });
        if (!dets.length) return { count: 0, best: null };

        let top = dets[0];
        for (const d of dets) if (d[2] > top[2]) top = d;
        const k = 1 / image.scale;
        const best = { x: top[1] * k, y: top[0] * k, s: top[2] * k, eyes: null };

        if (opts.pupils && localizePupil) {
            const r = top[0], c = top[1], s = top[2];
            const left = localizePupil(r - 0.075 * s, c - 0.175 * s, 0.35 * s, 63, image);
            const right = localizePupil(r - 0.075 * s, c + 0.175 * s, 0.35 * s, 63, image);
            if (left[0] >= 0 && left[1] >= 0 && right[0] >= 0 && right[1] >= 0 && right[1] > left[1]) {
                best.eyes = {
                    left: { x: left[1] * k, y: left[0] * k },
                    right: { x: right[1] * k, y: right[0] * k }
                };
            }
        }
        return { count: dets.length, best: best };
    }

    function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

    // Crop rectangle (centre cx, cy and size w, h) in source pixels.
    //   face:   {x, y, s} or null
    //   aspect: output width / height
    //   head:   target head height as a fraction of crop height (0 = no face framing)
    //   zoom:   1 = as framed, >1 = tighter
    //   dx, dy: shift as a fraction of the crop size
    function cropRect(iw, ih, face, aspect, head, zoom, dx, dy) {
        let cx = iw / 2, cy = ih / 2, h = ih;
        if (face && head > 0) {
            // The detector box spans brows to chin; the head is about 1.5x its size.
            h = (1.5 * face.s) / head;
            cx = face.x;
            cy = face.y - 0.2 * face.s;
        }
        h /= zoom || 1;
        let w = h * aspect;
        const fit = Math.min(1, iw / w, ih / h);
        w *= fit;
        h *= fit;
        cx = clamp(cx + (dx || 0) * w, w / 2, iw - w / 2);
        cy = clamp(cy + (dy || 0) * h, h / 2, ih - h / 2);
        return { cx: cx, cy: cy, w: w, h: h };
    }

    // Angle (radians, clockwise in image coordinates) of the line between the eyes.
    function tilt(eyes) {
        return Math.atan2(eyes.right.y - eyes.left.y, eyes.right.x - eyes.left.x);
    }

    return { load: load, loadPupils: loadPupils, detect: detect, cropRect: cropRect, tilt: tilt };
})();
