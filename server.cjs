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
    const LIMIT = 100 * 1024 * 1024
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

// ---- Crop + paint: crop lossless, then set painted pixels to black ----
function cropPaintPIL(inputPath, outputPath, x, y, w, h, mimeType, paintRects) {
  return new Promise((resolve, reject) => {
    // paintRects: array of [rx, ry, rw, rh] in crop-local coordinates (0-based, relative to crop top-left)
    const rectsPy = paintRects.map(r => `[${r[0]}, ${r[1]}, ${r[0] + r[2]}, ${r[1] + r[3]}]`).join(', ')
    const py = [
      'from PIL import Image, ImageDraw',
      `img = Image.open(${JSON.stringify(inputPath)})`,
      `cropped = img.crop((${x}, ${y}, ${x + w}, ${y + h}))`,
      `if cropped.mode != 'RGB':`,
      `    cropped = cropped.convert('RGB')`,
      `draw = ImageDraw.Draw(cropped)`,
      `rects = [${rectsPy}]`,
      `for r in rects:`,
      `    draw.rectangle([r[0], r[1], r[2]-1, r[3]-1], fill=(0, 0, 0))`,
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
    const tmpScript = path.join(UPLOAD_DIR, '_cropaint.py')
    fs.writeFileSync(tmpScript, py)
    execFile('python3', [tmpScript], (err, stdout, stderr) => {
      fs.unlink(tmpScript, () => {})
      if (err) {
        console.error('cropPaintPIL error:', stderr, err.message)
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

  // POST /crop — crop only (no paint)
  if (req.method === 'POST' && p === '/crop') {
    try {
      const body = await readBody(req)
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
      const outputPath = path.join(UPLOAD_DIR, id + '-out' + inExt)

      fs.writeFileSync(inputPath, body)
      const dims = await getDims(inputPath)
      const imgW = dims.w, imgH = dims.h

      const cx = Math.max(0, Math.min(x, imgW - w))
      const cy = Math.max(0, Math.min(y, imgH - h))
      const cw = Math.min(w, imgW - cx)
      const ch = Math.min(h, imgH - cy)

      if (type === 'image/jpeg') {
        try {
          await cropJPEG(inputPath, outputPath, cx, cy, cw, ch)
        } catch (e) {
          await cropPIL(inputPath, outputPath, cx, cy, cw, ch, type)
        }
      } else {
        await cropPIL(inputPath, outputPath, cx, cy, cw, ch, type)
      }

      const outBuf = fs.readFileSync(outputPath)
      fs.unlink(inputPath, () => {})
      fs.unlink(outputPath, () => {})

      res.writeHead(200, {
        'Content-Type': type,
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

  // POST /cropaint — crop + apply black paint rectangles
  // Query: x, y, w, h (crop coords on original image)
  // Body: JSON array of paint rects [x, y, w, h] in crop-local pixels, OR raw image bytes
  // We use: query params for crop, body = raw image bytes, paint rects in header "X-Paint-Rects"
  if (req.method === 'POST' && p === '/cropaint') {
    try {
      const body = await readBody(req)
      const params = parsed.searchParams
      const x = parseInt(params.get('x') || '0')
      const y = parseInt(params.get('y') || '0')
      const w = parseInt(params.get('w') || '3000')
      const h = parseInt(params.get('h') || '4250')

      // Paint rects from header: "x1,y1,w1,h1;x2,y2,w2,h2;..."
      const paintHeader = req.headers['x-paint-rects'] || ''
      const paintRects = []
      if (paintHeader) {
        for (const part of paintHeader.split(';')) {
          const vals = part.split(',').map(v => parseInt(v))
          if (vals.length === 4 && vals.every(v => !isNaN(v))) {
            paintRects.push(vals)
          }
        }
      }

      if (w < 1 || h < 1) { json(res, 400, { error: 'Invalid crop dimensions' }); return }

      const type = detectType(body)
      if (!type) { json(res, 400, { error: 'Unsupported image format' }); return }

      const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      const inExt = ext(type)
      const inputPath = path.join(UPLOAD_DIR, id + '-in' + inExt)
      const outputPath = path.join(UPLOAD_DIR, id + '-out' + inExt)

      fs.writeFileSync(inputPath, body)
      const dims = await getDims(inputPath)
      const imgW = dims.w, imgH = dims.h

      const cx = Math.max(0, Math.min(x, imgW - w))
      const cy = Math.max(0, Math.min(y, imgH - h))
      const cw = Math.min(w, imgW - cx)
      const ch = Math.min(h, imgH - cy)

      // Clamp paint rects to crop bounds
      const clampedRects = paintRects.map(r => {
        const rx = Math.max(0, Math.min(r[0], cw))
        const ry = Math.max(0, Math.min(r[1], ch))
        const rw = Math.min(r[2], cw - rx)
        const rh = Math.min(r[3], ch - ry)
        return [rx, ry, rw, rh]
      }).filter(r => r[2] > 0 && r[3] > 0)

      // Use PIL for crop + paint (always — we need pixel manipulation)
      await cropPaintPIL(inputPath, outputPath, cx, cy, cw, ch, type, clampedRects)

      const outBuf = fs.readFileSync(outputPath)
      fs.unlink(inputPath, () => {})
      fs.unlink(outputPath, () => {})

      res.writeHead(200, {
        'Content-Type': type,
        'X-Crop-X': cx,
        'X-Crop-Y': cy,
        'X-Crop-W': cw,
        'X-Crop-H': ch,
        'X-Paint-Count': clampedRects.length,
      })
      res.end(outBuf)
    } catch (err) {
      console.error('CropPaint error:', err)
      json(res, 500, { error: err.message })
    }
    return
  }

  // POST /dims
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
    const py = [
      'from PIL import Image',
      `img = Image.open(${JSON.stringify(filePath)})`,
      `print(f"{img.width} {img.height}")`,
      ''
    ].join('\n')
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

  #sidebar {
    width: 280px; flex-shrink: 0; background: #181818; border-right: 1px solid #333;
    display: flex; flex-direction: column; overflow-y: auto; padding: 16px;
  }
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
  .btn-paint { background: #2a4a7a; color: #fff; }
  .btn-paint:hover { background: #3a5a8a; }
  .btn-paint.active { background: #4a7aaa; }
  .hint { font-size: 0.7rem; color: #555; line-height: 1.4; margin-bottom: 8px; }
  .status { font-size: 0.72rem; color: #888; margin-top: 4px; }
  .status.err { color: #e55; }
  .status.ok { color: #5e5; }

  #main { flex: 1; display: flex; flex-direction: column; position: relative; }

  /* Crop mode viewport */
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

  /* Paint mode viewport */
  #paint-viewport {
    flex: 1; position: relative; overflow: auto; background: #1a1a1a;
    display: none;
  }
  #paint-viewport.active { display: block; padding: 40px; }
  #paint-canvas-wrap {
    position: relative; line-height: 0; margin: 0 auto; display: inline-block;
  }
  #paint-img {
    display: block;
    image-rendering: pixelated;
  }
  #paint-canvas {
    position: absolute; top: 0; left: 0;
    cursor: crosshair;
  }

  /* Result */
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
    <div class="sub">Fixed <b>3000×4250px</b> lossless crop + black paint. JPEG: jpegtran. PNG/WebP: PIL.</div>

    <div id="drop">
      Drop or click to select image
      <input type="file" id="file" accept="image/png,image/jpeg,image/webp">
    </div>

    <!-- CROP MODE controls -->
    <div id="crop-controls" style="display:none">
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
          <button class="btn btn-go" id="cropBtn" onclick="doCrop()">Crop → Paint</button>
        </div>
        <div class="hint">Drag image to position. Arrow keys = 1px, Shift+Arrow = 10px.</div>
        <div class="status" id="status"></div>
      </div>
    </div>

    <!-- PAINT MODE controls -->
    <div id="paint-controls" style="display:none">
      <div class="section">
        <div class="section-title">Zoom</div>
        <div class="field-row">
          <input type="range" id="paint-zoom" min="10" max="100" value="25">
          <span id="paintzoomval" class="lbl">25%</span>
        </div>
      </div>

      <div class="section">
        <div class="section-title">Info</div>
        <div class="info" id="paint-info">Click-drag to draw black rectangle. Scroll to zoom. Hold Space + drag to pan.</div>
        <div class="info" id="paint-strokes">0 rects</div>
      </div>

      <div class="section">
        <div class="section-title">Actions</div>
        <div class="field-row">
          <button class="btn btn-no" onclick="undoPaint()">Undo</button>
          <button class="btn btn-no" onclick="clearPaint()">Clear</button>
        </div>
        <div class="field-row">
          <button class="btn btn-no" onclick="backToCrop()">Back to Crop</button>
          <button class="btn btn-go" id="saveBtn" onclick="saveFinal()">Save Final</button>
        </div>
        <div class="status" id="paint-status"></div>
      </div>
    </div>

    <!-- Result -->
    <div id="result">
      <div class="section-title">Result</div>
      <img id="rimg" alt="">
      <div class="rmeta" id="rmeta"></div>
      <div class="field-row">
        <button class="btn btn-no" onclick="nextImage()">Next</button>
        <button class="btn btn-go" onclick="dl()">Download</button>
      </div>
    </div>

    <!-- Queue -->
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

  <!-- Main area -->
  <div id="main">
    <!-- Crop viewport -->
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

    <!-- Paint viewport -->
    <div id="paint-viewport">
      <div id="paint-canvas-wrap">
        <img id="paint-img" alt="">
        <canvas id="paint-canvas"></canvas>
      </div>
    </div>
  </div>
</div>

<script>
// ===================== STATE =====================
var CROP_W = 3000, CROP_H = 4250;
var fileBlob = null;
var fileName = '';
var queue = [];

// Crop state
var natW = 0, natH = 0;
var zoomPct = 15;
var dispW = 0, dispH = 0;
var imgOffsetX = 0, imgOffsetY = 0;
var imgDispX = 0, imgDispY = 0;
var cropResultBlob = null;
var cropResultDims = { w: 0, h: 0, x: 0, y: 0 };

// Paint state
var paintRects = []; // array of [x, y, w, h] in crop-local natural pixels
var paintZoom = 25;
var isDrawing = false; // currently dragging to draw a rectangle
var drawStartX = -1, drawStartY = -1; // start of current drag in canvas coords
var drawCurX = -1, drawCurY = -1; // current mouse position in canvas coords
var spaceDown = false; // space held = pan mode
var isPanning = false; // currently panning
var panStartX = 0, panStartY = 0; // scroll/offset position at pan start
var panStartClientX = 0, panStartClientY = 0;
var panOffsetX = 0, panOffsetY = 0; // current pan transform offset

// DOM refs
var imgEl = document.getElementById('img');
var imgLayer = document.getElementById('img-layer');
var viewport = document.getElementById('viewport');
var cropControls = document.getElementById('crop-controls');
var paintControls = document.getElementById('paint-controls');
var paintViewport = document.getElementById('paint-viewport');
var paintImg = document.getElementById('paint-img');
var paintCanvas = document.getElementById('paint-canvas');
var paintCanvasWrap = document.getElementById('paint-canvas-wrap');
var resultDiv = document.getElementById('result');
var posinfo = document.getElementById('posinfo');
var statusEl = document.getElementById('status');
var cropBtn = document.getElementById('cropBtn');
var saveBtn = document.getElementById('saveBtn');
var cropbox = document.getElementById('cropbox');
var overlay = document.getElementById('overlay');
var boxLabel = document.getElementById('boxlabel');

// ===================== FILE INPUT =====================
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
    centerImage();
    showCropMode();
  };
  imgEl.onerror = function() { statusEl.className = 'status err'; statusEl.textContent = 'Failed to load image'; };
  imgEl.src = url;
}

// ===================== CROP MODE =====================
function showCropMode() {
  viewport.style.display = '';
  paintViewport.classList.remove('active');
  cropControls.style.display = 'block';
  paintControls.style.display = 'none';
  resultDiv.classList.remove('active');
  document.getElementById('drop').classList.add('hidden');
  statusEl.textContent = '';
  statusEl.className = 'status';
  layoutCropBox();
  positionImage();
  updateInfo();
}

function applyZoom() {
  zoomPct = parseInt(document.getElementById('zoom').value);
  document.getElementById('zoomval').textContent = zoomPct + '%';
  dispW = Math.round(natW * zoomPct / 100);
  dispH = Math.round(natH * zoomPct / 100);
  imgEl.style.width = dispW + 'px';
  imgEl.style.height = dispH + 'px';
  if (cropControls.style.display === 'block') {
    clampImage();
    positionImage();
    layoutCropBox();
    updateInfo();
  }
}

document.getElementById('zoom').addEventListener('input', applyZoom);

function layoutCropBox() {
  var cw = Math.round(CROP_W * zoomPct / 100);
  var ch = Math.round(CROP_H * zoomPct / 100);
  cropbox.style.width = cw + 'px';
  cropbox.style.height = ch + 'px';
  boxLabel.textContent = CROP_W + '×' + CROP_H;
  drawOverlay();
}

function drawOverlay() {
  var vpW = viewport.clientWidth;
  var vpH = viewport.clientHeight;
  var cw = cropbox.offsetWidth;
  var ch = cropbox.offsetHeight;
  var bx = Math.round((vpW - cw) / 2);
  var by = Math.round((vpH - ch) / 2);
  overlay.setAttribute('width', vpW);
  overlay.setAttribute('height', vpH);
  overlay.style.width = vpW + 'px';
  overlay.style.height = vpH + 'px';
  overlay.innerHTML =
    '<rect x="0" y="0" width="' + vpW + '" height="' + by + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="0" y="' + by + '" width="' + bx + '" height="' + ch + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="' + (bx + cw) + '" y="' + by + '" width="' + (vpW - bx - cw) + '" height="' + ch + '" fill="rgba(0,0,0,0.6)" />' +
    '<rect x="0" y="' + (by + ch) + '" width="' + vpW + '" height="' + (vpH - by - ch) + '" fill="rgba(0,0,0,0.6)" />';
}

function centerImage() {
  imgOffsetX = Math.round((natW - CROP_W) / 2);
  imgOffsetY = Math.round((natH - CROP_H) / 2);
  if (imgOffsetX < 0) imgOffsetX = 0;
  if (imgOffsetY < 0) imgOffsetY = 0;
}

function positionImage() {
  var vpW = viewport.clientWidth;
  var vpH = viewport.clientHeight;
  var cropCenterX = vpW / 2;
  var cropCenterY = vpH / 2;
  var imgCenterNatX = imgOffsetX + CROP_W / 2;
  var imgCenterNatY = imgOffsetY + CROP_H / 2;
  var imgCenterDispX = imgCenterNatX * zoomPct / 100;
  var imgCenterDispY = imgCenterNatY * zoomPct / 100;
  imgDispX = Math.round(cropCenterX - imgCenterDispX);
  imgDispY = Math.round(cropCenterY - imgCenterDispY);
  imgLayer.style.transform = 'translate(' + imgDispX + 'px, ' + imgDispY + 'px)';
}

function clampImage() {
  var minX = -(CROP_W - 1);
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
  posinfo.innerHTML = 'Crop at <b>' + cropX + ',' + cropY + '</b> → <b>' + CROP_W + '×' + CROP_H + '</b> | image <b>' + natW + '×' + natH + '</b>';
}

// ---- Drag image ----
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
  var dx = pt.x - dragStartX;
  var dy = pt.y - dragStartY;
  var ndx = dx * 100 / zoomPct;
  var ndy = dy * 100 / zoomPct;
  imgOffsetX = Math.round(dragStartOffsetX - ndx);
  imgOffsetY = Math.round(dragStartOffsetY - ndy);
  clampImage();
  positionImage();
  updateInfo();
}

document.addEventListener('mouseup', endDrag);
document.addEventListener('touchend', endDrag);

function endDrag() {
  if (dragging) { dragging = false; viewport.classList.remove('dragging'); }
}

function getPoint(e) {
  if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
  return { x: e.clientX, y: e.clientY };
}

// ---- Keyboard ----
document.addEventListener('keydown', function(e) {
  if (cropControls.style.display !== 'block' && paintControls.style.display !== 'block') return;
  if (e.target.tagName === 'INPUT') return;
  if (cropControls.style.display === 'block') {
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
  }
});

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

// ---- Crop → transition to paint mode ----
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

    cropResultBlob = await resp.blob();
    cropResultDims = {
      x: parseInt(resp.headers.get('X-Crop-X')),
      y: parseInt(resp.headers.get('X-Crop-Y')),
      w: parseInt(resp.headers.get('X-Crop-W')),
      h: parseInt(resp.headers.get('X-Crop-H'))
    };

    statusEl.textContent = '';
    enterPaintMode();
  } catch (err) {
    statusEl.className = 'status err';
    statusEl.textContent = 'Error: ' + err.message;
  } finally {
    cropBtn.disabled = false;
  }
}

function cancel() {
  cropControls.style.display = 'none';
  document.getElementById('drop').classList.remove('hidden');
  viewport.style.display = '';
  paintViewport.classList.remove('active');
}

// ===================== PAINT MODE =====================
function enterPaintMode() {
  viewport.style.display = 'none';
  paintViewport.classList.add('active');
  cropControls.style.display = 'none';
  paintControls.style.display = 'block';
  document.getElementById('drop').classList.add('hidden');
  resultDiv.classList.remove('active');

  // Reset paint state
  paintRects = [];
  panOffsetX = 0;
  panOffsetY = 0;
  paintCanvasWrap.style.transform = '';
  document.getElementById('paint-strokes').textContent = '0 rects';

  // Load cropped image into paint viewport
  var url = URL.createObjectURL(cropResultBlob);
  paintImg.onload = function() {
    // Set up canvas at natural crop size
    paintCanvas.width = cropResultDims.w;
    paintCanvas.height = cropResultDims.h;
    applyPaintZoom();
    renderPaintCanvas();
  };
  paintImg.src = url;
}

function applyPaintZoom() {
  paintZoom = parseInt(document.getElementById('paint-zoom').value);
  document.getElementById('paintzoomval').textContent = paintZoom + '%';

  var cw = cropResultDims.w;
  var ch = cropResultDims.h;
  var dispW = Math.round(cw * paintZoom / 100);
  var dispH = Math.round(ch * paintZoom / 100);

  paintImg.style.width = dispW + 'px';
  paintImg.style.height = dispH + 'px';
  paintCanvas.style.width = dispW + 'px';
  paintCanvas.style.height = dispH + 'px';
  renderPaintCanvas();
}

// Mouse scroll to zoom (in paint mode) — zoom toward mouse position
paintViewport.addEventListener('wheel', function(e) {
  if (paintControls.style.display !== 'block') return;
  e.preventDefault();
  var delta = e.deltaY > 0 ? -5 : 5;
  var newZoom = Math.max(10, Math.min(100, paintZoom + delta));
  if (newZoom === paintZoom) return;

  // Mouse position relative to canvas (in display pixels)
  var rect = paintCanvas.getBoundingClientRect();
  var mouseX = e.clientX - rect.left;
  var mouseY = e.clientY - rect.top;

  // What natural pixel is the mouse over before zoom?
  var natX = mouseX * paintCanvas.width / rect.width;
  var natY = mouseY * paintCanvas.height / rect.height;

  var oldZoom = paintZoom;
  paintZoom = newZoom;
  document.getElementById('paint-zoom').value = newZoom;
  document.getElementById('paintzoomval').textContent = newZoom + '%';

  // Apply new size
  var cw = cropResultDims.w;
  var ch = cropResultDims.h;
  var dispW = Math.round(cw * newZoom / 100);
  var dispH = Math.round(ch * newZoom / 100);
  paintImg.style.width = dispW + 'px';
  paintImg.style.height = dispH + 'px';
  paintCanvas.style.width = dispW + 'px';
  paintCanvas.style.height = dispH + 'px';

  // After resize, the same natural pixel should still be under the mouse.
  // New display position of that natural pixel:
  var newMouseX = natX * newZoom / 100;
  var newMouseY = natY * newZoom / 100;
  // We need to adjust panOffset so that newMouseX aligns with mouseX (relative to viewport)
  // canvas display position = panOffset + canvas-wrap offset within viewport
  // We want: (canvas-wrap left edge + newMouseX) == (mouse position in viewport)
  // canvas-wrap left edge in viewport = rect.left - viewportRect.left (but rect already includes pan)
  // Simpler: the shift needed = (newMouseX - mouseX) in display px
  var shiftX = newMouseX - mouseX;
  var shiftY = newMouseY - mouseY;
  panOffsetX -= shiftX;
  panOffsetY -= shiftY;
  paintCanvasWrap.style.transform = 'translate(' + panOffsetX + 'px, ' + panOffsetY + 'px)';

  renderPaintCanvas();
}, { passive: false });

// Track space key for pan mode — use capture to beat browser's default scroll
window.addEventListener('keydown', function(e) {
  if (paintControls.style.display !== 'block') return;
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space' || e.key === ' ') {
  if (!spaceDown) {
      spaceDown = true;
      paintViewport.style.cursor = 'grab';
      paintCanvas.style.cursor = 'grab';
    }
    e.preventDefault();
    e.stopPropagation();
    return false;
  }
}, true); // capture phase

window.addEventListener('keyup', function(e) {
  if (e.code === 'Space' || e.key === ' ') {
    spaceDown = false;
    isPanning = false;
    paintViewport.style.cursor = '';
    paintCanvas.style.cursor = 'crosshair';
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

// Space+drag to pan (in paint mode) — capture phase so it fires before canvas handler
// Uses transform on the canvas-wrap instead of scroll, so panning works even when content fits viewport
paintViewport.addEventListener('mousedown', function(e) {
  if (!spaceDown) return;
  e.preventDefault();
  e.stopPropagation();
  isPanning = true;
  paintViewport.style.cursor = 'grabbing';
  paintCanvas.style.cursor = 'grabbing';
  panStartClientX = e.clientX;
  panStartClientY = e.clientY;
  panStartX = panOffsetX;
  panStartY = panOffsetY;
}, true); // capture

document.addEventListener('mousemove', function(e) {
  if (!isPanning) return;
  e.preventDefault();
  var dx = e.clientX - panStartClientX;
  var dy = e.clientY - panStartClientY;
  panOffsetX = panStartX + dx;
  panOffsetY = panStartY + dy;
  paintCanvasWrap.style.transform = 'translate(' + panOffsetX + 'px, ' + panOffsetY + 'px)';
});

document.addEventListener('mouseup', function() {
  if (isPanning) {
    isPanning = false;
    paintViewport.style.cursor = spaceDown ? 'grab' : '';
    paintCanvas.style.cursor = spaceDown ? 'grab' : 'crosshair';
  }
});

document.getElementById('paint-zoom').addEventListener('input', applyPaintZoom);

function renderPaintCanvas() {
  var ctx = paintCanvas.getContext('2d');
  ctx.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
  // Draw all committed paint rects as solid black
  ctx.fillStyle = '#000000';
  for (var i = 0; i < paintRects.length; i++) {
    var r = paintRects[i];
    ctx.fillRect(r[0], r[1], r[2], r[3]);
  }
  // Draw current drag preview
  if (isDrawing && drawStartX >= 0 && drawCurX >= 0) {
    var rx = Math.min(drawStartX, drawCurX);
    var ry = Math.min(drawStartY, drawCurY);
    var rw = Math.abs(drawCurX - drawStartX);
    var rh = Math.abs(drawCurY - drawStartY);
    ctx.fillRect(rx, ry, rw, rh);
  }
}

// Convert display coords to canvas (natural) coords, clamped to canvas bounds
function displayToCanvas(clientX, clientY) {
  var rect = paintCanvas.getBoundingClientRect();
  var x = Math.round((clientX - rect.left) * paintCanvas.width / rect.width);
  var y = Math.round((clientY - rect.top) * paintCanvas.height / rect.height);
  // Clamp to canvas so dragging past edges still works (allow reaching the edge)
  x = Math.max(0, Math.min(x, paintCanvas.width));
  y = Math.max(0, Math.min(y, paintCanvas.height));
  return { x: x, y: y };
}

function updatePaintInfo() {
  document.getElementById('paint-strokes').textContent = paintRects.length + ' rects';
}

// Click-drag to draw a black rectangle (only when not panning with space)
paintCanvas.addEventListener('mousedown', function(e) {
  if (spaceDown) return; // space = pan mode, don't draw
  startDraw(e);
});
paintCanvas.addEventListener('touchstart', startDraw, { passive: false });
function startDraw(e) {
  e.preventDefault();
  isDrawing = true;
  var pt = getPoint(e);
  var pos = displayToCanvas(pt.x, pt.y);
  drawStartX = pos.x;
  drawStartY = pos.y;
  drawCurX = pos.x;
  drawCurY = pos.y;
  renderPaintCanvas();
}

document.addEventListener('mousemove', continueDraw);
document.addEventListener('touchmove', continueDraw, { passive: false });

function continueDraw(e) {
  if (!isDrawing || spaceDown) return;
  e.preventDefault();
  var pt = getPoint(e);
  var pos = displayToCanvas(pt.x, pt.y);
  drawCurX = pos.x;
  drawCurY = pos.y;
  renderPaintCanvas();
}

document.addEventListener('mouseup', endDraw);
document.addEventListener('touchend', endDraw);

function endDraw() {
  if (!isDrawing) return;
  isDrawing = false;
  if (drawStartX >= 0 && drawCurX >= 0) {
    var rx = Math.min(drawStartX, drawCurX);
    var ry = Math.min(drawStartY, drawCurY);
    var rw = Math.abs(drawCurX - drawStartX);
    var rh = Math.abs(drawCurY - drawStartY);
    if (rw > 0 && rh > 0) {
      rx = Math.max(0, Math.min(rx, paintCanvas.width));
      ry = Math.max(0, Math.min(ry, paintCanvas.height));
      rw = Math.min(rw, paintCanvas.width - rx);
      rh = Math.min(rh, paintCanvas.height - ry);
      if (rw > 0 && rh > 0) {
        paintRects.push([rx, ry, rw, rh]);
      }
    }
  }
  drawStartX = -1; drawStartY = -1; drawCurX = -1; drawCurY = -1;
  renderPaintCanvas();
  updatePaintInfo();
}

function undoPaint() {
  if (paintRects.length > 0) {
    paintRects.pop();
    renderPaintCanvas();
    updatePaintInfo();
  }
}

function clearPaint() {
  paintRects = [];
  renderPaintCanvas();
  updatePaintInfo();
}

function backToCrop() {
  viewport.style.display = '';
  paintViewport.classList.remove('active');
  cropControls.style.display = 'block';
  paintControls.style.display = 'none';
}

// ---- Save final: crop + paint on server ----
async function saveFinal() {
  saveBtn.disabled = true;
  var pStatus = document.getElementById('paint-status');
  pStatus.className = 'status';
  pStatus.textContent = 'Saving...';

  try {
    var cropX = cropResultDims.x;
    var cropY = cropResultDims.y;
    var cropW = cropResultDims.w;
    var cropH = cropResultDims.h;

    var params = new URLSearchParams();
    params.set('x', cropX);
    params.set('y', cropY);
    params.set('w', cropW);
    params.set('h', cropH);

    // Build paint rects header: "x,y,w,h;x,y,w,h;..."
    var rectsStr = paintRects.map(function(r) {
      return r[0] + ',' + r[1] + ',' + r[2] + ',' + r[3];
    }).join(';');

    var headers = {};
    if (rectsStr) headers['X-Paint-Rects'] = rectsStr;

    var resp = await fetch('/cropaint?' + params.toString(), {
      method: 'POST',
      body: fileBlob,
      headers: headers
    });

    if (!resp.ok) {
      var err = await resp.text();
      throw new Error(err);
    }

    var finalBlob = await resp.blob();
    var paintCount = resp.headers.get('X-Paint-Count') || '0';

    // Show result
    var url = URL.createObjectURL(finalBlob);
    document.getElementById('rimg').src = url;
    document.getElementById('rmeta').innerHTML =
      'Output: <b>' + cropW + '×' + cropH + 'px</b> · <b>' + (finalBlob.size / 1024 / 1024).toFixed(1) + 'MB</b> · <b>' + paintCount + '</b> paint rects';
    paintControls.style.display = 'none';
    resultDiv.classList.add('active');
    document.getElementById('drop').classList.remove('hidden');

    var base = fileName.replace(/\\.[^.]+$/, '');
    var fext = finalBlob.type === 'image/png' ? '.png' : finalBlob.type === 'image/webp' ? '.webp' : '.jpg';
    addQ(base + '-crop' + fext, finalBlob, url, cropW, cropH);

    pStatus.textContent = '';
  } catch (err) {
    pStatus.className = 'status err';
    pStatus.textContent = 'Error: ' + err.message;
  } finally {
    saveBtn.disabled = false;
  }
}

// ===================== RESULT / QUEUE =====================
function nextImage() {
  resultDiv.classList.remove('active');
  document.getElementById('drop').classList.remove('hidden');
  viewport.style.display = '';
  paintViewport.classList.remove('active');
  cropControls.style.display = 'none';
  paintControls.style.display = 'none';
  document.getElementById('file').click();
}

function dl() {
  if (!queue.length) return;
  var item = queue[queue.length - 1];
  var a = document.createElement('a');
  a.href = URL.createObjectURL(item.blob);
  a.download = item.name;
  a.click();
}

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
    d.innerHTML = '<img src="' + item.url + '"><div class="n">' + item.name + '</div><div class="s">' + item.w + '×' + item.h + 'px · ' + (item.size / 1024 / 1024).toFixed(1) + 'MB</div>';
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

// ===================== WINDOW RESIZE =====================
window.addEventListener('resize', function() {
  if (cropControls.style.display === 'block') {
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
