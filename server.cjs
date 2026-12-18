#!/usr/bin/env node
'use strict'

const http = require('http')
const { URL } = require('url')
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const os = require('os')

const PORT = process.env.PORT || 3095
const UPLOAD_DIR = path.join(os.tmpdir(), 'cardimg-crop')
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true })

// ---- Helpers ----
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function detectType(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg'
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp'
  return null
}

function ext(t) {
  return t === 'image/png' ? '.png' : t === 'image/jpeg' ? '.jpg' : t === 'image/webp' ? '.webp' : '.bin'
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const LIMIT = 100 * 1024 * 1024 // 100MB
    req.on('data', c => {
      size += c.length
      if (size > LIMIT) { reject(new Error('File too large (100MB max)')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// ---- Crop using jpegtran (lossless for JPEG) ----
function cropJPEG(inputPath, outputPath, x, y, w, h) {
  return new Promise((resolve, reject) => {
    // jpegtran -crop WxH+X+Y -outfile output input
    // Note: jpegtran crop operates on the full image, x/y are offsets from top-left
    const args = ['-crop', `${w}x${h}+${x}+${y}`, '-outfile', outputPath, inputPath]
    execFile('jpegtran', args, (err, stdout, stderr) => {
      if (err) {
        console.error('jpegtran error:', stderr, err.message)
        reject(err)
      } else {
        resolve()
      }
    })
  })
}

// ---- Crop using Python PIL (lossless for PNG/WebP) ----
function cropPIL(inputPath, outputPath, x, y, w, h, mimeType) {
  return new Promise((resolve, reject) => {
    const py = [
      'from PIL import Image',
      `img = Image.open(${JSON.stringify(inputPath)})`,
      `cropped = img.crop((${x}, ${y}, ${x + w}, ${y + h}))`,
      `fmt = ${JSON.stringify(mimeType)}`,
      `if fmt == 'image/png':`,
      `    cropped.save(${JSON.stringify(outputPath)}, 'PNG', optimize=False)`,
      `elif fmt == 'image/webp':`,
      `    cropped.save(${JSON.stringify(outputPath)}, 'WEBP', lossless=True, quality=100)`,
      `else:`,
      `    cropped.save(${JSON.stringify(outputPath)}, 'PNG')`,
      `print('OK')`,
      ''
    ].join('\n')
    const tmpScript = path.join(UPLOAD_DIR, '_crop.py')
    fs.writeFileSync(tmpScript, py)
    execFile('python3', [tmpScript], (err, stdout, stderr) => {
      fs.unlink(tmpScript, () => {})
      if (err) {
        console.error('PIL error:', stderr, err.message)
        reject(err)
      } else {
        resolve()
      }
    })
  })
}

// ---- Server ----
const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://localhost:${PORT}`)
  const p = parsed.pathname

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(HTML())
    return
  }

  // POST /crop — upload image + crop params, get cropped image back
  if (req.method === 'POST' && p === '/crop') {
    try {
      const body = await readBody(req)
      // Parse multipart-ish: we expect raw image bytes with headers in query params
      // Actually, let's use a simpler approach: JSON with base64? No, too big.
      // Let's use query params for crop coords, body = raw image bytes
      const params = parsed.searchParams
      const x = parseInt(params.get('x') || '0')
      const y = parseInt(params.get('y') || '0')
      const w = parseInt(params.get('w') || '3000')
      const h = parseInt(params.get('h') || '4250')

      if (w < 1 || h < 1) { json(res, 400, { error: 'Invalid crop dimensions' }); return }

      const type = detectType(body)
      if (!type) { json(res, 400, { error: 'Unsupported image format (PNG, JPEG, WebP only)' }); return }

      const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      const inExt = ext(type)
      const inputPath = path.join(UPLOAD_DIR, id + '-in' + inExt)
      // Output format = same as input
      const outputPath = path.join(UPLOAD_DIR, id + '-out' + inExt)

      fs.writeFileSync(inputPath, body)

      // Get image dimensions first via PIL (works for all formats)
      const dims = await getDims(inputPath)
      const imgW = dims.w, imgH = dims.h

      // Clamp crop region to image bounds
      const cx = Math.max(0, Math.min(x, imgW - w))
      const cy = Math.max(0, Math.min(y, imgH - h))
      const cw = Math.min(w, imgW - cx)
      const ch = Math.min(h, imgH - cy)

      if (cw < w || ch < h) {
        // Image smaller than crop box in some dimension
        // We still crop what we can — output will be cw×ch, NOT padded
        // (User said no modification besides crop, so no padding)
      }

      if (type === 'image/jpeg') {
        // Use jpegtran for lossless JPEG crop
        // jpegtran needs the crop region to be on MCU boundaries (8px or 16px)
        // If not aligned, it will error. Fall back to PIL if jpegtran fails.
        try {
          await cropJPEG(inputPath, outputPath, cx, cy, cw, ch)
        } catch (e) {
          // jpegtran failed (likely non-aligned crop) — fall back to PIL
          // This re-encodes but preserves all pixel data at quality 100
          await cropPIL(inputPath, outputPath, cx, cy, cw, ch, type)
        }
      } else {
        // PNG / WebP — use PIL (lossless formats, no pixel data loss)
        await cropPIL(inputPath, outputPath, cx, cy, cw, ch, type)
      }

      // Read output
      const outBuf = fs.readFileSync(outputPath)

      // Cleanup temp files
      fs.unlink(inputPath, () => {})
      fs.unlink(outputPath, () => {})

      res.writeHead(200, {
        'Content-Type': type,
        'Content-Disposition': `attachment; filename="crop${ext(type)}"`,
        'X-Crop-X': cx,
        'X-Crop-Y': cy,
        'X-Crop-W': cw,
        'X-Crop-H': ch,
        'X-Orig-W': imgW,
        'X-Orig-H': imgH,
      })
      res.end(outBuf)
    } catch (err) {
      console.error('Crop error:', err)
      json(res, 500, { error: err.message })
    }
    return
  }

  // POST /dims — get image dimensions (upload image, return {w, h})
  if (req.method === 'POST' && p === '/dims') {
    try {
      const body = await readBody(req)
      const type = detectType(body)
      if (!type) { json(res, 400, { error: 'Unsupported format' }); return }
      const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      const tmpPath = path.join(UPLOAD_DIR, id + ext(type))
      fs.writeFileSync(tmpPath, body)
      const dims = await getDims(tmpPath)
      fs.unlink(tmpPath, () => {})
      json(res, 200, { w: dims.w, h: dims.h, type })
      return
    } catch (err) {
      json(res, 500, { error: err.message })
    }
    return
  }

  json(res, 404, { error: 'not found' })
})

function getDims(filePath) {
  return new Promise((resolve, reject) => {
    const py = `
from PIL import Image
img = Image.open(${JSON.stringify(filePath)})
print(f"{img.width} {img.height}")
`
    const tmpScript = path.join(UPLOAD_DIR, '_dims.py')
    fs.writeFileSync(tmpScript, py)
    execFile('python3', [tmpScript], (err, stdout, stderr) => {
      fs.unlink(tmpScript, () => {})
      if (err) { reject(new Error(stderr || err.message)); return }
      const parts = stdout.trim().split(/\s+/)
      resolve({ w: parseInt(parts[0]), h: parseInt(parts[1]) })
    })
  })
}

function HTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card Crop — Lossless 3000×4250</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, system-ui, sans-serif; background: #111; color: #ddd; height: 100vh; overflow: hidden; }

  .layout { display: flex; height: 100vh; }

  /* Sidebar */
  #sidebar {
    width: 280px; flex-shrink: 0; background: #181818; border-right: 1px solid #333;
    display: flex; flex-direction: column; overflow-y: auto; padding: 16px;
  }
  #sidebar.hidden { display: none; }
  h1 { font-size: 1.1rem; margin-bottom: 2px; }
  .sub { color: #666; font-size: 0.7rem; margin-bottom: 16px; line-height: 1.4; }
  .sub b { color: #0cf; }

  .section { margin-bottom: 16px; }
  .section-title { font-size: 0.7rem; text-transform: uppercase; color: #555; letter-spacing: 1px; margin-bottom: 8px; }

  #drop { border: 2px dashed #444; border-radius: 8px; padding: 24px; text-align: center; color: #666; cursor: pointer; transition: border-color 0.2s; }
  #drop:hover { border-color: #2a7; color: #2a7; }
  #drop.drag { border-color: #0cf; color: #0cf; }
  #drop.hidden { display: none; }
  #drop input { display: none; }

  .field-row { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; }
  .lbl { font-size: 0.75rem; color: #888; }
  input[type=number] { background: #222; border: 1px solid #444; color: #ddd; padding: 5px 8px; border-radius: 3px; width: 60px; font-family: monospace; font-size: 0.8rem; }
  input[type=range] { flex: 1; }
  .info { font-size: 0.72rem; color: #888; font-family: monospace; line-height: 1.5; margin-bottom: 8px; }
  .info b { color: #0cf; }
  .btn { padding: 7px 14px; border-radius: 4px; border: none; cursor: pointer; font-size: 0.8rem; font-weight: 500; }
  .btn-go { background: #1a6b1a; color: #fff; }
  .btn-go:hover { background: #228B22; }
  .btn-go:disabled { background: #333; color: #555; cursor: not-allowed; }
  .btn-no { background: #333; color: #aaa; }
  .btn-no:hover { background: #444; }
  .hint { font-size: 0.7rem; color: #555; line-height: 1.4; margin-bottom: 8px; }
  .status { font-size: 0.72rem; color: #888; margin-top: 4px; }
  .status.err { color: #e55; }
  .status.ok { color: #5e5; }

  /* Main area: viewport fills everything except sidebar */
  #main { flex: 1; display: flex; flex-direction: column; position: relative; }

  #viewport {
    flex: 1; position: relative; overflow: hidden; background: #000;
    cursor: grab;
  }
  #viewport.dragging { cursor: grabbing; }

  #img-layer {
    position: absolute; transform-origin: 0 0;
    will-change: transform;
  }
  #img-layer img { display: block; }

  #overlay {
    position: absolute; top: 0; left: 0; width: 100%; height: 100%;
    pointer-events: none; z-index: 10;
  }

  #cropbox {
    position: absolute; top: 50%; left: 50%;
    border: 2px solid #0cf; box-sizing: border-box;
    background: transparent; z-index: 15;
    pointer-events: none;
    transform: translate(-50%, -50%);
  }
  #cropbox .crosshair {
    position: absolute; top: 50%; left: 50%; width: 20px; height: 20px;
    margin: -10px 0 0 -10px; border: 1px solid rgba(0,200,255,0.4);
  }
  #cropbox .label {
    position: absolute; bottom: -20px; left: 0; color: #0cf; font-size: 0.7rem;
    font-family: monospace; white-space: nowrap;
  }

  /* Result view (shown in sidebar area when cropping is done) */
  #result { display: none; margin-bottom: 16px; }
  #result.active { display: block; }
  #result img { max-width: 100%; max-height: 300px; border: 1px solid #333; border-radius: 4px; }
  .rmeta { font-size: 0.72rem; color: #888; margin: 6px 0; font-family: monospace; }
  .rmeta b { color: #0cf; }

  #queue { margin-bottom: 16px; }
  #queue h2 { font-size: 0.8rem; color: #777; margin-bottom: 6px; }
  .qi { display: flex; align-items: center; gap: 8px; background: #1a1a1a; border-radius: 4px; padding: 5px 8px; margin-bottom: 3px; font-size: 0.72rem; }
  .qi img { width: 32px; height: 32px; object-fit: cover; border-radius: 3px; }
  .qi .n { flex: 1; color: #aaa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .qi .s { color: #555; font-family: monospace; font-size: 0.68rem; }
  .qi button { font-size: 0.65rem; padding: 2px 6px; border: 1px solid #444; background: #222; color: #888; border-radius: 3px; cursor: pointer; }
  .qi button:hover { background: #2a2a2a; }

  .spacer { flex: 1; }
</style>
</head>
<body>
<div class="layout">
  <!-- Sidebar -->
  <div id="sidebar">
    <h1>Card Crop</h1>
    <div class="sub">Fixed <b>3000×4250px</b> lossless crop. JPEG: jpegtran. PNG/WebP: PIL.</div>

    <div id="drop">
      Drop or click to select image
      <input type="file" id="file" accept="image/png,image/jpeg,image/webp">
    </div>

    <div id="editor" style="display:none">
      <div class="section">
        <div class="section-title">Crop Size</div>
        <div class="field-row">
          <input type="number" id="cw" value="3000" min="50">
          <span class="lbl">×</span>
          <input type="number" id="ch" value="4250" min="50">
          <button class="btn btn-no" onclick="applySize()">Apply</button>
        </div>
      </div>

      <div class="section">
        <div class="section-title">Zoom</div>
        <div class="field-row">
          <input type="range" id="zoom" min="10" max="100" value="15">
          <span id="zoomval" class="lbl">15%</span>
        </div>
      </div>

      <div class="section">
        <div class="section-title">Info</div>
        <div class="info" id="posinfo"></div>
      </div>

      <div class="section">
        <div class="section-title">Actions</div>
        <div class="field-row">
          <button class="btn btn-no" onclick="cancel()">Cancel</button>
          <button class="btn btn-go" id="cropBtn" onclick="doCrop()">Crop &amp; Save</button>
        </div>
        <div class="hint">Drag the image to position it behind the fixed crop box. Arrow keys = 1px, Shift+Arrow = 10px.</div>
        <div class="status" id="status"></div>
      </div>
    </div>

    <div id="result">
      <div class="section-title">Result</div>
      <img id="rimg" alt="">
      <div class="rmeta" id="rmeta"></div>
      <div class="field-row">
        <button class="btn btn-no" onclick="nextImage()">Next</button>
        <button class="btn btn-go" onclick="dl()">Download</button>
      </div>
    </div>

    <div id="queue" style="display:none">
      <h2>Cropped (<span id="qcount">0</span>)</h2>
      <div id="qlist"></div>
      <div class="field-row">
        <button class="btn btn-go" onclick="dlAll()">Download All</button>
        <button class="btn btn-no" onclick="clearQ()">Clear</button>
      </div>
    </div>

    <div class="spacer"></div>
  </div>

  <!-- Main viewport -->
  <div id="main">
    <div id="viewport">
      <div id="img-layer">
        <img id="img" alt="">
      </div>
      <svg id="overlay"></svg>
      <div id="cropbox">
        <div class="crosshair"></div>
        <div class="label" id="boxlabel">3000×4250</div>
      </div>
    </div>
  </div>
</div>

<script>
var CROP_W = 3000, CROP_H = 4250;
var imgEl = document.getElementById('img');
var imgLayer = document.getElementById('img-layer');
var viewport = document.getElementById('viewport');
var editor = document.getElementById('editor');
var resultDiv = document.getElementById('result');
var sidebar = document.getElementById('sidebar');
var posinfo = document.getElementById('posinfo');
var statusEl = document.getElementById('status');
var cropBtn = document.getElementById('cropBtn');
var cropbox = document.getElementById('cropbox');
var overlay = document.getElementById('overlay');
var boxLabel = document.getElementById('boxlabel');

var natW = 0, natH = 0;
var zoomPct = 15;
var dispW = 0, dispH = 0;

// Image offset in natural pixels — this is what the crop reads
var imgOffsetX = 0, imgOffsetY = 0;

// Display offset (pixels the img-layer is translated)
var imgDispX = 0, imgDispY = 0;

var fileBlob = null;
var cropBlob = null;
var fileName = '';
var queue = [];

// ---- File input ----
document.getElementById('drop').addEventListener('click', function() { document.getElementById('file').click(); });
document.getElementById('file').addEventListener('change', function(e) {
  if (e.target.files[0]) loadFile(e.target.files[0]);
  e.target.value = '';
});

var dropEl = document.getElementById('drop');
dropEl.addEventListener('dragover', function(e) { e.preventDefault(); this.classList.add('drag'); });
dropEl.addEventListener('dragleave', function(e) { e.preventDefault(); this.classList.remove('drag'); });
dropEl.addEventListener('drop', function(e) {
  e.preventDefault(); this.classList.remove('drag');
  if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
});

function loadFile(file) {
  fileName = file.name;
  fileBlob = file;
  var url = URL.createObjectURL(file);
  imgEl.onload = function() {
    natW = imgEl.naturalWidth;
    natH = imgEl.naturalHeight;
    applyZoom();
    // Center: crop box is in center of viewport, so position image so its center aligns
    centerImage();
    showEditor();
  };
  imgEl.onerror = function() { statusEl.className = 'status err'; statusEl.textContent = 'Failed to load image'; };
  imgEl.src = url;
}

function showEditor() {
  editor.style.display = 'block';
  resultDiv.classList.remove('active');
  document.getElementById('drop').classList.add('hidden');
  statusEl.textContent = '';
  statusEl.className = 'status';
  layoutCropBox();
  positionImage();
  updateInfo();
}

// ---- Zoom ----
function applyZoom() {
  zoomPct = parseInt(document.getElementById('zoom').value);
  document.getElementById('zoomval').textContent = zoomPct + '%';
  dispW = Math.round(natW * zoomPct / 100);
  dispH = Math.round(natH * zoomPct / 100);
  imgEl.style.width = dispW + 'px';
  imgEl.style.height = dispH + 'px';
  if (editor.style.display === 'block') {
    clampImage();
    positionImage();
    layoutCropBox();
    updateInfo();
  }
}

document.getElementById('zoom').addEventListener('input', applyZoom);

// ---- Crop box: fixed size in display pixels, centered in viewport ----
function layoutCropBox() {
  var cw = Math.round(CROP_W * zoomPct / 100);
  var ch = Math.round(CROP_H * zoomPct / 100);
  cropbox.style.width = cw + 'px';
  cropbox.style.height = ch + 'px';
  boxLabel.textContent = CROP_W + '×' + CROP_H;
  drawOverlay();
}

// ---- Overlay: dark mask with hole for crop box ----
function drawOverlay() {
  var vpW = viewport.clientWidth;
  var vpH = viewport.clientHeight;
  var cw = cropbox.offsetWidth;
  var ch = cropbox.offsetHeight;
  // Crop box is centered
  var bx = Math.round((vpW - cw) / 2);
  var by = Math.round((vpH - ch) / 2);

  overlay.setAttribute('width', vpW);
  overlay.setAttribute('height', vpH);
  overlay.style.width = vpW + 'px';
  overlay.style.height = vpH + 'px';

  // Four rects around the crop box
  overlay.innerHTML =
    '<rect x="0" y="0" width="' + vpW + '" height="' + by + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="0" y="' + by + '" width="' + bx + '" height="' + ch + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="' + (bx + cw) + '" y="' + by + '" width="' + (vpW - bx - cw) + '" height="' + ch + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="0" y="' + (by + ch) + '" width="' + vpW + '" height="' + (vpH - by - ch) + '" fill="rgba(0,0,0,0.6)" />';
}

// ---- Image positioning ----
// imgOffsetX/Y = natural-pixel offset of the image relative to the crop box top-left
// The crop box is centered in the viewport.
// imgDispX/Y = CSS translate of the img-layer so that the correct part of the image is under the crop box.

function centerImage() {
  // Center the image so the middle of the image is under the middle of the crop box
  imgOffsetX = Math.round((natW - CROP_W) / 2);
  imgOffsetY = Math.round((natH - CROP_H) / 2);
  if (imgOffsetX < 0) imgOffsetX = 0;
  if (imgOffsetY < 0) imgOffsetY = 0;
}

function positionImage() {
  // Crop box center in viewport coords
  var vpW = viewport.clientWidth;
  var vpH = viewport.clientHeight;
  var cropCenterX = vpW / 2;
  var cropCenterY = vpH / 2;

  // The point on the image that should be at crop box center:
  // image pixel (imgOffsetX + CROP_W/2, imgOffsetY + CROP_H/2) in natural coords
  // Convert to display coords: * zoomPct/100
  var imgCenterNatX = imgOffsetX + CROP_W / 2;
  var imgCenterNatY = imgOffsetY + CROP_H / 2;
  var imgCenterDispX = imgCenterNatX * zoomPct / 100;
  var imgCenterDispY = imgCenterNatY * zoomPct / 100;

  // Translate img-layer so that imgCenterDisp aligns with cropCenter
  imgDispX = Math.round(cropCenterX - imgCenterDispX);
  imgDispY = Math.round(cropCenterY - imgCenterDispY);

  imgLayer.style.transform = 'translate(' + imgDispX + 'px, ' + imgDispY + 'px)';
}

function clampImage() {
  // Don't let the image wander so far that the crop box is completely outside the image
  // Allow free movement as long as some part of the image is under the crop box
  var minX = -(CROP_W - 1);  // can offset up to CROP_W-1 before box is completely past right edge
  var maxX = natW - 1;
  var minY = -(CROP_H - 1);
  var maxY = natH - 1;
  if (imgOffsetX < minX) imgOffsetX = minX;
  if (imgOffsetX > maxX) imgOffsetX = maxX;
  if (imgOffsetY < minY) imgOffsetY = minY;
  if (imgOffsetY > maxY) imgOffsetY = maxY;
}

function updateInfo() {
  var cropX = Math.max(0, Math.min(imgOffsetX, natW - CROP_W));
  var cropY = Math.max(0, Math.min(imgOffsetY, natH - CROP_H));
  posinfo.innerHTML = 'Crop at <b>' + cropX + ',' + cropY + '</b> → output <b>' + CROP_W + '×' + CROP_H + 'px</b> | image <b>' + natW + '×' + natH + '</b>';
}

// ---- Drag the image ----
var dragging = false;
var dragStartX = 0, dragStartY = 0;
var dragStartOffsetX = 0, dragStartOffsetY = 0;

viewport.addEventListener('mousedown', startDrag);
viewport.addEventListener('touchstart', startDrag, { passive: false });

function startDrag(e) {
  e.preventDefault();
  dragging = true;
  viewport.classList.add('dragging');
  var pt = getPoint(e);
  dragStartX = pt.x;
  dragStartY = pt.y;
  dragStartOffsetX = imgOffsetX;
  dragStartOffsetY = imgOffsetY;
}

document.addEventListener('mousemove', moveDrag);
document.addEventListener('touchmove', moveDrag, { passive: false });

function moveDrag(e) {
  if (!dragging) return;
  e.preventDefault();
  var pt = getPoint(e);
  var dx = pt.x - dragStartX;  // display px moved
  var dy = pt.y - dragStartY;
  // Convert display delta to natural delta
  var ndx = dx * 100 / zoomPct;
  var ndy = dy * 100 / zoomPct;
  // Dragging image right = image moves right = offset decreases (we see more of the left side)
  // Wait: if we drag the image to the right, the crop box (fixed) now sees a region further LEFT on the image.
  // So imgOffsetX decreases when we drag right.
  imgOffsetX = Math.round(dragStartOffsetX - ndx);
  imgOffsetY = Math.round(dragStartOffsetY - ndy);
  clampImage();
  positionImage();
  updateInfo();
}

document.addEventListener('mouseup', endDrag);
document.addEventListener('touchend', endDrag);

function endDrag() {
  if (dragging) {
    dragging = false;
    viewport.classList.remove('dragging');
  }
}

function getPoint(e) {
  if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
  return { x: e.clientX, y: e.clientY };
}

// ---- Keyboard ----
document.addEventListener('keydown', function(e) {
  if (editor.style.display !== 'block') return;
  if (e.target.tagName === 'INPUT') return;
  var step = e.shiftKey ? 10 : 1;
  var moved = false;
  if (e.key === 'ArrowLeft') { imgOffsetX -= step; moved = true; }
  else if (e.key === 'ArrowRight') { imgOffsetX += step; moved = true; }
  else if (e.key === 'ArrowUp') { imgOffsetY -= step; moved = true; }
  else if (e.key === 'ArrowDown') { imgOffsetY += step; moved = true; }
  if (moved) {
    e.preventDefault();
    clampImage();
    positionImage();
    updateInfo();
  }
});

// ---- Apply crop size ----
function applySize() {
  var w = parseInt(document.getElementById('cw').value);
  var h = parseInt(document.getElementById('ch').value);
  if (!w || !h || w < 50 || h < 50) return;
  CROP_W = w;
  CROP_H = h;
  centerImage();
  clampImage();
  layoutCropBox();
  positionImage();
  updateInfo();
}

// ---- Crop ----
async function doCrop() {
  cropBtn.disabled = true;
  statusEl.className = 'status';
  statusEl.textContent = 'Cropping on server...';

  try {
    var cropX = Math.max(0, Math.min(imgOffsetX, natW - CROP_W));
    var cropY = Math.max(0, Math.min(imgOffsetY, natH - CROP_H));

    var params = new URLSearchParams();
    params.set('x', cropX);
    params.set('y', cropY);
    params.set('w', CROP_W);
    params.set('h', CROP_H);

    var resp = await fetch('/crop?' + params.toString(), {
      method: 'POST',
      body: fileBlob
    });

    if (!resp.ok) {
      var err = await resp.text();
      throw new Error(err);
    }

    cropBlob = await resp.blob();

    var cx = resp.headers.get('X-Crop-X');
    var cy = resp.headers.get('X-Crop-Y');
    var cw = resp.headers.get('X-Crop-W');
    var ch = resp.headers.get('X-Crop-H');

    var url = URL.createObjectURL(cropBlob);
    document.getElementById('rimg').src = url;
    document.getElementById('rmeta').innerHTML =
      'Output: <b>' + cw + '×' + ch + 'px</b> · <b>' + (cropBlob.size / 1024).toFixed(0) + 'KB</b> · cropped from <b>' + cx + ',' + cy + '</b>';
    editor.style.display = 'none';
    resultDiv.classList.add('active');
    document.getElementById('drop').classList.remove('hidden');

    var base = fileName.replace(/\\.[^.]+$/, '');
    addQ(base + '-crop' + (cropBlob.type === 'image/png' ? '.png' : cropBlob.type === 'image/webp' ? '.webp' : '.jpg'), cropBlob, url, cw, ch);
  } catch (err) {
    statusEl.className = 'status err';
    statusEl.textContent = 'Error: ' + err.message;
  } finally {
    cropBtn.disabled = false;
  }
}

function cancel() {
  editor.style.display = 'none';
  document.getElementById('drop').classList.remove('hidden');
}

function nextImage() {
  resultDiv.classList.remove('active');
  document.getElementById('drop').classList.remove('hidden');
  document.getElementById('file').click();
}

function dl() {
  if (!cropBlob) return;
  var a = document.createElement('a');
  a.href = URL.createObjectURL(cropBlob);
  a.download = fileName.replace(/\\.[^.]+$/, '') + '-crop' + (cropBlob.type === 'image/png' ? '.png' : cropBlob.type === 'image/webp' ? '.webp' : '.jpg');
  a.click();
}

// ---- Queue ----
function addQ(name, blob, url, w, h) {
  queue.push({ name: name, blob: blob, url: url, w: w, h: h, size: blob.size });
  renderQ();
}

function renderQ() {
  var q = document.getElementById('queue');
  var list = document.getElementById('qlist');
  document.getElementById('qcount').textContent = queue.length;
  q.style.display = queue.length ? 'block' : 'none';
  list.innerHTML = '';
  for (var i = 0; i < queue.length; i++) {
    var item = queue[i];
    var d = document.createElement('div');
    d.className = 'qi';
    d.innerHTML = '<img src="' + item.url + '"><div class="n">' + item.name + '</div><div class="s">' + item.w + '×' + item.h + 'px · ' + (item.size / 1024).toFixed(0) + 'KB</div>';
    var b1 = document.createElement('button');
    b1.textContent = 'DL';
    b1.onclick = (function(it) { return function() { var a = document.createElement('a'); a.href = URL.createObjectURL(it.blob); a.download = it.name; a.click(); }; })(item);
    var b2 = document.createElement('button');
    b2.textContent = 'X';
    b2.onclick = (function(idx) { return function() { URL.revokeObjectURL(queue[idx].url); queue.splice(idx, 1); renderQ(); }; })(i);
    d.appendChild(b1);
    d.appendChild(b2);
    list.appendChild(d);
  }
}

function dlAll() {
  for (var i = 0; i < queue.length; i++) {
    (function(it, delay) {
      setTimeout(function() {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(it.blob);
        a.download = it.name;
        a.click();
      }, delay);
    })(queue[i], i * 300);
  }
}

function clearQ() {
  for (var i = 0; i < queue.length; i++) URL.revokeObjectURL(queue[i].url);
  queue = [];
  renderQ();
}

// ---- Window resize ----
window.addEventListener('resize', function() {
  if (editor.style.display === 'block') {
    drawOverlay();
    positionImage();
  }
});
</script>
</body>
</html>`
}

server.listen(PORT, () => {
  console.log('cardimg-crop on http://localhost:' + PORT)
})
