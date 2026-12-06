import { ESPLoader, Transport } from "./vendor/esptool-js.js?v=0.8.2";

const WIDTH = 480;
const HEIGHT = 720;

// Spectra 6 hardware indices: 0=Black, 1=White, 2=Yellow, 3=Red, 5=Blue, 6=Green
const HW6_INKS = [0, 1, 2, 3, 5, 6];
const PALETTE = [
  { idx: 0, r: 22,  g: 22,  b: 24  }, // Black
  { idx: 1, r: 242, g: 242, b: 238 }, // White
  { idx: 2, r: 235, g: 210, b: 40  }, // Yellow
  { idx: 3, r: 195, g: 42,  b: 38  }, // Red
  { idx: 5, r: 34,  g: 85,  b: 175 }, // Blue
  { idx: 6, r: 42,  g: 138, b: 72  }, // Green
];

// 4K-calibrated D65 CIELAB palette for 30-Color Pure-W (22 unique physical colors: 6 base + 4x4 W-steps)
const LAB30_RAW = [
  // W0 (Pass 5 = 0)
  [17.535,   8.953,  -6.512], [100.000,  0.000,   0.000], [97.157, -21.391, 92.982],
  [38.073,  49.654,  32.739], [ 53.521, 20.044, -62.900], [54.738, -23.221, 11.278],
  // W4 (Pass 5 = 1)
  [52.921,  12.617,  -1.181], [100.000,  0.000,   0.000], [97.152, -21.438, 93.368],
  [51.073,  47.611,  36.753], [ 83.332,  1.124, -21.036], [70.367, -26.357, 30.312],
  // W8 (Pass 5 = 2)
  [62.395,  16.463,   3.797], [100.000,  0.000,   0.000], [97.156, -21.410, 93.092],
  [63.753,  40.107,  42.054], [ 90.761, -0.129, -12.223], [78.964, -26.283, 40.487],
  // W12 (Pass 5 = 3)
  [78.444,  10.768,   5.946], [100.000,  0.000,   0.000], [97.156, -21.402, 93.027],
  [69.152,  34.930,  48.622], [ 93.954, -0.831,  -9.136], [83.927, -26.134, 44.863],
  // W18 (Pass 5 = 4)
  [89.852,   4.647,   6.183], [100.000,  0.000,   0.000], [97.159, -21.377, 92.820],
  [71.961,  32.316,  48.081], [ 95.416,  0.349,  -6.008], [85.803, -25.419, 47.710],
];

function labToSrgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const f3 = (t) => (t > 0.20689655 ? t * t * t : (t - 16 / 116) / 7.787);
  const X = 0.95047 * f3(fx);
  const Y = 1.00000 * f3(fy);
  const Z = 1.08883 * f3(fz);
  const linToSrgb = (c) => {
    const v = Math.max(0, Math.min(1, c));
    return Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255);
  };
  return [
    linToSrgb( 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z),
    linToSrgb(-0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z),
    linToSrgb( 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z),
  ];
}

const PURE_W_PALETTE = [];
for (let i = 0; i < 30; i++) {
  const base = i % 6;
  const wStep = Math.floor(i / 6);
  if (wStep > 0 && (base === 1 || base === 2)) continue; // skip W/Y duplicates
  const [L, a, b] = LAB30_RAW[i];
  const [r, g, bRgb] = labToSrgb(L, a, b);
  PURE_W_PALETTE.push({ p0: HW6_INKS[base], p5: wStep, L, a, b, r, g, bRgb });
}

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = i / 255;
  SRGB_TO_LIN[i] = u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
}

function rgbToLab(r, g, b) {
  const rl = SRGB_TO_LIN[Math.max(0, Math.min(255, Math.round(r)))];
  const gl = SRGB_TO_LIN[Math.max(0, Math.min(255, Math.round(g)))];
  const bl = SRGB_TO_LIN[Math.max(0, Math.min(255, Math.round(b)))];
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl);
  const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const $ = (id) => document.getElementById(id);

let port = null;
let reader = null;
let writer = null;
let readLoopActive = false;
let rxBuffer = "";
let lineWaiters = [];
let loadedImage = null;
let ditheredP0 = null; // Uint8Array(480*720) Pass 0 (0,1,2,3,5,6)
let ditheredP5 = null; // Uint8Array(480*720) Pass 5 (0..4)
let uploadQueue = [];  // [{ key, name, file?, src? }]
const thumbCache = new Map(); // id -> Uint8Array(2700)
let thumbLoadGen = 0;

const PALETTE_BY_IDX = Object.fromEntries(PALETTE.map((c) => [c.idx, c]));

if (!("serial" in navigator)) {
  $("browserWarn").classList.remove("hidden");
  $("btnConnect").disabled = true;
}

// Tabs
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $("tab-" + btn.dataset.tab).classList.add("active");
  });
});

function appendLog(text) {
  const el = $("serialLog");
  el.textContent += text;
  if (el.textContent.length > 40000) {
    el.textContent = el.textContent.slice(-30000);
  }
  el.scrollTop = el.scrollHeight;
}

function setConnectedUI(connected) {
  const pill = $("connPill");
  pill.textContent = connected ? "已连接 USB" : "未连接";
  pill.className = "pill " + (connected ? "pill-online" : "pill-offline");
  $("btnConnect").textContent = connected ? "断开连接" : "连接设备 (USB)";
  [
    "btnRefreshStatus", "btnNextPhoto", "btnReloadAlbum",
    "btnWifiScan", "btnWifiSet", "btnWifiAdd", "btnWifiList",
    "btnWifiAp", "btnScreenQr", "btnTfLs", "btnReboot", "btnCliSend", "btnHwReset"
  ].forEach((id) => ($(id).disabled = !connected));
  updateUploadButtonState();
}

function updateUploadButtonState() {
  const n = uploadQueue.length;
  const btn = $("btnUploadPhoto");
  if (n > 1) {
    btn.textContent = `批量上传 (${n} 张)`;
    btn.disabled = !port;
  } else if (n === 1 || (ditheredP0 && ditheredP5)) {
    btn.textContent = "通过 USB 上传";
    btn.disabled = !port;
  } else {
    btn.textContent = "通过 USB 上传";
    btn.disabled = true;
  }
  const sum = $("queueSummary");
  if (sum) {
    if (n > 0) {
      sum.classList.remove("hidden");
      sum.textContent = `已加入上传队列：${n} 张（${uploadQueue.slice(0, 4).map((q) => q.name).join("、")}${n > 4 ? ` 等 ${n} 张` : ""}）`;
    } else {
      sum.classList.add("hidden");
    }
  }
}

async function connectSerial() {
  if (port) {
    await disconnectSerial();
    return;
  }
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    await port.setSignals({ dataTerminalReady: true, requestToSend: true });
    writer = port.writable.getWriter();
    readLoopActive = true;
    setConnectedUI(true);
    appendLog("[WebSerial] 串口已连接 (115200, DTR=1, RTS=1)\n");
    startReadLoop();
    await new Promise((r) => setTimeout(r, 150));
    await refreshAll();
  } catch (err) {
    appendLog(`[WebSerial] 连接失败: ${err.message}\n`);
    port = null;
    setConnectedUI(false);
  }
}

async function disconnectSerial() {
  readLoopActive = false;
  try { if (reader) { await reader.cancel(); reader.releaseLock(); } } catch {}
  try { if (writer) { writer.releaseLock(); } } catch {}
  try { if (port) { await port.close(); } } catch {}
  port = null;
  reader = null;
  writer = null;
  setConnectedUI(false);
}

function startReadLoop() {
  const decoder = new TextDecoder();
  (async () => {
    while (port && port.readable && readLoopActive) {
      reader = port.readable.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          const text = decoder.decode(value, { stream: true });
          appendLog(text);
          rxBuffer += text;
          let idx;
          while ((idx = rxBuffer.indexOf("\n")) >= 0) {
            const line = rxBuffer.slice(0, idx).replace(/\r$/, "");
            rxBuffer = rxBuffer.slice(idx + 1);
            for (let i = lineWaiters.length - 1; i >= 0; i--) {
              lineWaiters[i](line);
            }
          }
        }
      } catch (e) {
        if (readLoopActive) appendLog(`\n[读取中断] ${e.message}\n`);
      } finally {
        try { reader.releaseLock(); } catch {}
        reader = null;
      }
    }
  })();
}

async function sendLine(cmd) {
  if (!writer) throw new Error("串口未连接");
  const enc = new TextEncoder();
  await writer.write(enc.encode(cmd + "\r\n"));
}

function collectLines(durationMs = 800, stopRegex = null) {
  return new Promise((resolve) => {
    const lines = [];
    const timer = setTimeout(() => {
      lineWaiters = lineWaiters.filter((w) => w !== onLine);
      resolve(lines);
    }, durationMs);
    function onLine(line) {
      lines.push(line);
      if (stopRegex && stopRegex.test(line)) {
        clearTimeout(timer);
        lineWaiters = lineWaiters.filter((w) => w !== onLine);
        resolve(lines);
      }
    }
    lineWaiters.push(onLine);
  });
}

async function runCommand(cmd, timeoutMs = 1200, stopRegex = null) {
  const waiter = collectLines(timeoutMs, stopRegex);
  await sendLine(cmd);
  return await waiter;
}

async function refreshStatus() {
  const lines = await runCommand("status", 1200, /^System\s*:/);
  const text = lines.join("\n");
  const mOta = text.match(/OTA\s*:\s*slot=(\S+)\s+next=(\S+)\s+ver=(\S+)/);
  if (mOta) {
    $("stVer").textContent = mOta[3];
    $("stSlot").textContent = `运行槽位 ${mOta[1]} (下一槽位 ${mOta[2]})`;
  }
  const mBat = text.match(/Battery\s*:\s*soc=(\S+)\s+vbat=(\S+)\s+vbus=(\S+)\s+chg=(.+)/);
  if (mBat) {
    $("stBat").textContent = `${mBat[1]} (${mBat[2]})`;
    $("stChg").textContent = `USB=${mBat[3]} · ${mBat[4].trim()}`;
  }
  const mWifi = text.match(/Wi-Fi\s*:\s*mode=(\S+)\s+ssid="([^"]*)"\s+ip=([^\s]*)/);
  if (mWifi) {
    $("stWifi").textContent = `${mWifi[1]} · ${mWifi[2] || "(未配置)"}`;
    $("stIp").textContent = mWifi[3] ? `IP: ${mWifi[3]}` : "AP: 192.168.4.1";
  }
  const mTf = text.match(/TF Card\s*:\s*mounted.*total=(\S+)\s+free=(\S+)/);
  if (mTf) {
    $("stTf").textContent = `剩余 ${mTf[2]} / ${mTf[1]}`;
  } else if (text.includes("TF Card : not mounted")) {
    $("stTf").textContent = "未挂载";
  }
  const mSys = text.match(/System\s*:\s*uptime=(\S+)/);
  if (mSys) $("stUptime").textContent = `运行时间 ${mSys[1]}`;
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function drawThumbCanvas(id, bytes) {
  const canvas = document.getElementById(`thumb-${id}`);
  if (!canvas || !bytes || bytes.length < 2700) return;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(60, 90);
  for (let i = 0; i < 2700; i++) {
    const b = bytes[i];
    const c0 = PALETTE_BY_IDX[(b >> 4) & 0x0f] || PALETTE[1];
    const c1 = PALETTE_BY_IDX[b & 0x0f] || PALETTE[1];
    const p0 = i * 8;
    img.data[p0] = c0.r; img.data[p0 + 1] = c0.g; img.data[p0 + 2] = c0.b; img.data[p0 + 3] = 255;
    img.data[p0 + 4] = c1.r; img.data[p0 + 5] = c1.g; img.data[p0 + 6] = c1.b; img.data[p0 + 7] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

async function loadAlbumThumbs(ids, gen) {
  for (const id of ids) {
    if (gen !== thumbLoadGen || !port) return;
    if (thumbCache.has(id)) {
      drawThumbCanvas(id, thumbCache.get(id));
      continue;
    }
    try {
      const lines = await runCommand(`album thumb ${id}`, 2500, /^(THUMB END |Usage:)/);
      if (gen !== thumbLoadGen) return;
      if (lines.some((l) => l.startsWith("Usage:"))) {
        appendLog("[缩略图] 当前固件版本不支持 album thumb，请升级至 fw-v0.10.18+\n");
        return;
      }
      const ok = lines.some((l) => l.includes("err=ESP_OK"));
      if (!ok) continue;
      const b64 = lines
        .filter((l) => l.startsWith("THUMB DATA "))
        .map((l) => l.slice(11).trim())
        .join("");
      if (!b64) continue;
      const bytes = base64ToUint8(b64);
      if (bytes.length >= 2700) {
        thumbCache.set(id, bytes);
        drawThumbCanvas(id, bytes);
      }
    } catch {
      return;
    }
  }
}

async function reloadAlbum() {
  const gen = ++thumbLoadGen;
  const lines = await runCommand("album ls", 1500, /^\{"ok":/);
  const jsonLine = lines.find((l) => l.trim().startsWith("{"));
  const listEl = $("albumList");
  if (!jsonLine) {
    listEl.innerHTML = `<div class="empty-state">未能读取相册 JSON（请检查 TF 卡是否已挂载）</div>`;
    return;
  }
  const data = JSON.parse(jsonLine);
  const items = data.items || data.photos || [];
  if (!items.length) {
    listEl.innerHTML = `<div class="empty-state">相册为空，请先上传图片</div>`;
    return;
  }
  listEl.classList.remove("empty-state");
  listEl.innerHTML = items.map((item) => {
    const isCur = item.id === data.active_id;
    const kb = item.size_kb ? `${item.size_kb} KB` : (item.bytes ? `${Math.round(item.bytes / 1024)} KB` : "");
    return `
      <div class="album-item ${isCur ? "active-photo" : ""}">
        <div class="album-left">
          <canvas id="thumb-${item.id}" class="album-thumb" width="60" height="90"></canvas>
          <div class="album-meta">
            <strong>#${item.id} ${item.name || "photo"} ${isCur ? "· 当前显示" : ""}</strong>
            <small>${kb} · ${item.passes || 1} pass</small>
          </div>
        </div>
        <div class="btn-group">
          <button class="btn btn-ghost btn-sm" data-act="prev" data-id="${item.id}">黑白快切</button>
          <button class="btn btn-primary btn-sm" data-act="show" data-id="${item.id}">全彩显示</button>
          <button class="btn btn-danger btn-sm" data-act="del" data-id="${item.id}">删除</button>
        </div>
      </div>
    `;
  }).join("");

  listEl.querySelectorAll("button[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      thumbLoadGen++; // pause background thumb loading during user command
      if (act === "show") {
        await sendLine(`album show ${id} 0`);
      } else if (act === "prev") {
        await sendLine(`album show ${id} 1`);
      } else if (act === "del") {
        if (!confirm(`确定删除照片 #${id}？`)) return;
        thumbCache.delete(Number(id));
        await runCommand(`album del ${id}`, 1200, /album_mgr_delete/);
        await reloadAlbum();
      }
    });
  });

  // Paint cached thumbs immediately & fetch remaining in background
  loadAlbumThumbs(items.map((i) => i.id), gen);
}

async function refreshAll() {
  await refreshStatus();
  await reloadAlbum();
}

// Image processing: Unsharp Mask + 30-Color Pure-W CIELAB Serpentine Floyd-Steinberg
function nearestPureWLab(L, a, b) {
  let best = PURE_W_PALETTE[0];
  let bestD = Infinity;
  for (let k = 0; k < PURE_W_PALETTE.length; k++) {
    const c = PURE_W_PALETTE[k];
    const dL = L - c.L, da = a - c.a, db = b - c.b;
    const d = dL * dL * 1.15 + da * da + db * db;
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

function renderAndDither() {
  if (!loadedImage) return;
  const srcCtx = $("srcCanvas").getContext("2d");
  const einkCtx = $("einkCanvas").getContext("2d");
  srcCtx.fillStyle = "#ffffff";
  srcCtx.fillRect(0, 0, WIDTH, HEIGHT);

  const iw = loadedImage.width, ih = loadedImage.height;
  const fit = $("fitMode").value;
  const scale = fit === "cover"
    ? Math.max(WIDTH / iw, HEIGHT / ih)
    : Math.min(WIDTH / iw, HEIGHT / ih);
  const dw = iw * scale, dh = ih * scale;
  const dx = (WIDTH - dw) / 2, dy = (HEIGHT - dh) / 2;
  srcCtx.drawImage(loadedImage, dx, dy, dw, dh);

  const imgData = srcCtx.getImageData(0, 0, WIDTH, HEIGHT);
  const src = imgData.data;

  // 1) Gentle Unsharp Mask (3x3 box blur, amount 0.35) for crisp eyes/hair/details on E-Ink
  const sharp = new Uint8ClampedArray(src.length);
  for (let y = 0; y < HEIGHT; y++) {
    const ym = Math.max(0, y - 1), yp = Math.min(HEIGHT - 1, y + 1);
    for (let x = 0; x < WIDTH; x++) {
      const xm = Math.max(0, x - 1), xp = Math.min(WIDTH - 1, x + 1);
      const i = (y * WIDTH + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const blur = (
          src[(ym * WIDTH + xm) * 4 + ch] + src[(ym * WIDTH + x) * 4 + ch] + src[(ym * WIDTH + xp) * 4 + ch] +
          src[(y  * WIDTH + xm) * 4 + ch] + src[i + ch]                    + src[(y  * WIDTH + xp) * 4 + ch] +
          src[(yp * WIDTH + xm) * 4 + ch] + src[(yp * WIDTH + x) * 4 + ch] + src[(yp * WIDTH + xp) * 4 + ch]
        ) / 9;
        sharp[i + ch] = src[i + ch] + (src[i + ch] - blur) * 0.35;
      }
      sharp[i + 3] = 255;
    }
  }

  // 2) Convert sharpened image to CIELAB float buffer (with subtle L* gamut lift for reflective glass)
  const labL = new Float32Array(WIDTH * HEIGHT);
  const labA = new Float32Array(WIDTH * HEIGHT);
  const labB = new Float32Array(WIDTH * HEIGHT);
  for (let p = 0; p < WIDTH * HEIGHT; p++) {
    const [L, a, b] = rgbToLab(sharp[p * 4], sharp[p * 4 + 1], sharp[p * 4 + 2]);
    // Map [0..100] -> [17.5..100] glass dynamic range & gentle +10% chroma vibrancy
    labL[p] = 17.5 + L * 0.825;
    labA[p] = a * 1.10;
    labB[p] = b * 1.10;
  }

  // 3) Serpentine Floyd-Steinberg in CIELAB with error clamping (zero diagonal worms, zero edge halos)
  const outImg = einkCtx.createImageData(WIDTH, HEIGHT);
  const p0 = new Uint8Array(WIDTH * HEIGHT);
  const p5 = new Uint8Array(WIDTH * HEIGHT);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  for (let y = 0; y < HEIGHT; y++) {
    const rev = (y & 1) === 1;
    const xStart = rev ? WIDTH - 1 : 0;
    const xEnd = rev ? -1 : WIDTH;
    const xStep = rev ? -1 : 1;
    for (let x = xStart; x !== xEnd; x += xStep) {
      const idx = y * WIDTH + x;
      const oldL = clamp(labL[idx], 17.5, 100);
      const oldA = clamp(labA[idx], -90, 90);
      const oldB = clamp(labB[idx], -90, 100);
      const c = nearestPureWLab(oldL, oldA, oldB);

      p0[idx] = c.p0;
      p5[idx] = c.p5;
      const oi = idx * 4;
      outImg.data[oi] = c.r;
      outImg.data[oi + 1] = c.g;
      outImg.data[oi + 2] = c.bRgb;
      outImg.data[oi + 3] = 255;

      // Clamp diffused error to avoid halos around high-contrast edges
      const eL = clamp(oldL - c.L, -28, 28) * 0.85;
      const eA = clamp(oldA - c.a, -36, 36) * 0.85;
      const eB = clamp(oldB - c.b, -36, 36) * 0.85;
      const diffuse = (nx, ny, w) => {
        if (nx < 0 || nx >= WIDTH || ny >= HEIGHT) return;
        const j = ny * WIDTH + nx;
        labL[j] += eL * w;
        labA[j] += eA * w;
        labB[j] += eB * w;
      };
      diffuse(x + xStep, y,     7 / 16);
      diffuse(x - xStep, y + 1, 3 / 16);
      diffuse(x,         y + 1, 5 / 16);
      diffuse(x + xStep, y + 1, 1 / 16);
    }
  }
  einkCtx.putImageData(outImg, 0, 0);
  ditheredP0 = p0;
  ditheredP5 = p5;
  updateUploadButtonState();
}

function packColumnMajor(nibbles) {
  const packed = new Uint8Array((WIDTH * HEIGHT) / 2);
  let pos = 0;
  for (let x = WIDTH - 1; x >= 0; x--) {
    for (let y = 0; y < HEIGHT; y += 2) {
      const a = nibbles[y * WIDTH + x] & 0x0f;
      const b = nibbles[(y + 1) * WIDTH + x] & 0x0f;
      packed[pos++] = (a << 4) | b;
    }
  }
  return packed;
}

function uint8ToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function loadImageElement(item) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let objUrl = null;
    img.onload = () => {
      if (objUrl) URL.revokeObjectURL(objUrl);
      resolve(img);
    };
    img.onerror = (e) => {
      if (objUrl) URL.revokeObjectURL(objUrl);
      reject(new Error(`加载图片 ${item.name} 失败`));
    };
    if (item.file) {
      objUrl = URL.createObjectURL(item.file);
      img.src = objUrl;
    } else {
      img.src = item.src;
    }
  });
}

async function uploadSinglePrepared(name, p0, p5, showAfter, progressCb) {
  const packed0 = packColumnMajor(p0);
  const packed5 = packColumnMajor(p5);
  const totalBytes = packed0.length + packed5.length;

  const beginLines = await runCommand(`up begin ${name} 2 1`, 2000, /^UP BEGIN /);
  if (!beginLines.some((l) => l.includes("err=ESP_OK"))) {
    throw new Error("up begin 失败: " + beginLines.join(" "));
  }

  const CHUNK = 510;
  let sent = 0;
  const sendPlane = async (plane, label) => {
    for (let off = 0; off < plane.length; off += CHUNK) {
      const slice = plane.subarray(off, Math.min(off + CHUNK, plane.length));
      const b64 = uint8ToBase64(slice);
      const res = await runCommand(`up data ${b64}`, 3000, /^UP (OK|ERR)/);
      if (!res.some((l) => l.startsWith("UP OK"))) {
        throw new Error(`${label} 分片写入失败: ` + res.join(" "));
      }
      sent += slice.length;
      progressCb(Math.min(100, Math.round((sent / totalBytes) * 100)), label);
    }
  };

  await sendPlane(packed0, "Pass 0");
  const passRes = await runCommand("up pass 5", 2000, /^UP PASS /);
  if (!passRes.some((l) => l.includes("err=ESP_OK"))) {
    throw new Error("up pass 5 失败: " + passRes.join(" "));
  }
  await sendPlane(packed5, "Pass 5");

  await runCommand(
    `up end ${showAfter}`,
    showAfter ? 32000 : 4000,
    showAfter ? /^UP SHOW / : /^UP END /
  );
}

async function uploadPhotoViaSerial() {
  if (!port) return;
  const queue = uploadQueue.length > 0
    ? uploadQueue.slice()
    : (ditheredP0 && ditheredP5 ? [{ name: ($("photoName").value || "web_photo").replace(/\s+/g, "_"), preRendered: true }] : []);
  if (!queue.length) return;

  thumbLoadGen++; // pause background thumb fetching during upload
  const showLast = $("chkShowAfter").checked ? 1 : 0;

  $("btnUploadPhoto").disabled = true;
  $("uploadProgWrap").classList.remove("hidden");
  $("uploadProgBar").style.width = "0%";

  try {
    for (let idx = 0; idx < queue.length; idx++) {
      const item = queue[idx];
      const isLast = idx === queue.length - 1;
      const cleanName = (queue.length === 1 ? ($("photoName").value || item.name) : item.name)
        .replace(/[^a-zA-Z0-9_\-.]/g, "_")
        .slice(0, 22) || `web_${idx + 1}`;

      if (!item.preRendered) {
        $("uploadProgText").textContent = `[${idx + 1}/${queue.length}] 正在渲染 30 色 Pure-W: ${cleanName}...`;
        loadedImage = await loadImageElement(item);
        renderAndDither();
        await new Promise((r) => setTimeout(r, 15)); // let canvas paint
      }

      const showNow = isLast ? showLast : 0;
      await uploadSinglePrepared(cleanName, ditheredP0, ditheredP5, showNow, (pct, label) => {
        const overall = Math.round(((idx + pct / 100) / queue.length) * 100);
        $("uploadProgBar").style.width = `${overall}%`;
        $("uploadProgText").textContent =
          `[${idx + 1}/${queue.length}] 上传 ${cleanName} (${label}) ${pct}%`;
      });
      if (isLast && showNow) {
        $("uploadProgText").textContent = `全部 ${queue.length} 张上传完成并已刷新！`;
      }
    }
    $("uploadProgBar").style.width = "100%";
    $("uploadProgText").textContent = `批量上传完成（共 ${queue.length} 张）！`;
    await reloadAlbum();
  } catch (e) {
    $("uploadProgText").textContent = "上传失败: " + e.message;
    try { await sendLine("up abort"); } catch {}
  } finally {
    updateUploadButtonState();
  }
}

// Preset sample gallery (15 curated high-res photos)
const SAMPLE_PHOTOS = [
  { file: "01_vangogh_irises.jpg",    title: "梵高鸢尾花" },
  { file: "02_monet_waterlilies.jpg", title: "莫奈睡莲" },
  { file: "03_hokusai_fuji.jpg",      title: "赤富士浮世绘" },
  { file: "04_kyoto_torii.jpg",       title: "京都鸟居" },
  { file: "05_cherry_blossom.jpg",    title: "春日樱花" },
  { file: "06_ginger_cat.jpg",        title: "橘猫特写" },
  { file: "07_golden_retriever.jpg",  title: "金毛肖像" },
  { file: "08_tulips_garden.jpg",     title: "郁金香花海" },
  { file: "09_alps_sunset.jpg",       title: "雪山日落" },
  { file: "10_santorini_ocean.jpg",   title: "圣托里尼" },
  { file: "11_venice_canal.jpg",      title: "威尼斯小镇" },
  { file: "12_autumn_maple.jpg",      title: "秋日红枫" },
  { file: "13_aurora_borealis.jpg",   title: "北欧极光" },
  { file: "14_latte_coffee.jpg",      title: "咖啡拉花" },
  { file: "15_paris_eiffel.jpg",      title: "埃菲尔铁塔" },
];

function syncSampleSelectionUI() {
  const keys = new Set(uploadQueue.map((q) => q.key));
  document.querySelectorAll(".sample-card").forEach((card) => {
    const s = SAMPLE_PHOTOS[Number(card.dataset.idx)];
    card.classList.toggle("selected", keys.has("sample:" + s.file));
  });
  updateUploadButtonState();
}

function initSampleGallery() {
  const strip = $("sampleGallery");
  if (!strip) return;
  strip.innerHTML = SAMPLE_PHOTOS.map(
    (s, i) => `
      <button type="button" class="sample-card" data-idx="${i}" title="${s.title}">
        <img src="samples/${s.file}" alt="${s.title}" loading="lazy" />
        <span>${s.title}</span>
      </button>
    `
  ).join("");
  strip.querySelectorAll(".sample-card").forEach((card) => {
    card.addEventListener("click", async () => {
      const s = SAMPLE_PHOTOS[Number(card.dataset.idx)];
      const key = "sample:" + s.file;
      const existIdx = uploadQueue.findIndex((q) => q.key === key);
      if (existIdx >= 0) {
        uploadQueue.splice(existIdx, 1);
      } else {
        const name = s.file.replace(/\.[^.]+$/, "").slice(0, 20);
        const item = { key, name, src: `samples/${s.file}` };
        uploadQueue.push(item);
        $("photoName").value = name;
        loadedImage = await loadImageElement(item);
        renderAndDither();
      }
      syncSampleSelectionUI();
    });
  });

  $("btnSelectAllSamples")?.addEventListener("click", async () => {
    for (const s of SAMPLE_PHOTOS) {
      const key = "sample:" + s.file;
      if (!uploadQueue.some((q) => q.key === key)) {
        uploadQueue.push({
          key,
          name: s.file.replace(/\.[^.]+$/, "").slice(0, 20),
          src: `samples/${s.file}`,
        });
      }
    }
    syncSampleSelectionUI();
    if (uploadQueue.length > 0) {
      $("photoName").value = uploadQueue[0].name;
      loadedImage = await loadImageElement(uploadQueue[0]);
      renderAndDither();
    }
  });

  $("btnClearQueue")?.addEventListener("click", () => {
    uploadQueue = [];
    syncSampleSelectionUI();
  });
}
initSampleGallery();

// File drag/drop & selection (supports single & multi-file batch!)
async function handleImageFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.type.startsWith("image/"));
  if (!files.length) return;
  for (const f of files) {
    const name = f.name.replace(/\.[^.]+$/, "").slice(0, 20) || "web_photo";
    uploadQueue.push({ key: `file:${f.name}:${f.size}:${Date.now()}:${Math.random()}`, name, file: f });
  }
  const last = uploadQueue[uploadQueue.length - 1];
  $("photoName").value = last.name;
  loadedImage = await loadImageElement(last);
  renderAndDither();
  syncSampleSelectionUI();
}

$("imgInput").addEventListener("change", (e) => {
  handleImageFiles(e.target.files);
  e.target.value = "";
});
$("fitMode").addEventListener("change", renderAndDither);
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.style.borderColor = "#1a1a18"; });
dz.addEventListener("dragleave", () => { dz.style.borderColor = ""; });
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.style.borderColor = "";
  if (e.dataTransfer.files?.length) handleImageFiles(e.dataTransfer.files);
});

// Button bindings
$("btnConnect").addEventListener("click", connectSerial);
$("btnRefreshStatus").addEventListener("click", refreshAll);
$("btnUploadPhoto").addEventListener("click", uploadPhotoViaSerial);
$("btnNextPhoto").addEventListener("click", () => sendLine("album next"));
$("btnReloadAlbum").addEventListener("click", reloadAlbum);

$("btnWifiScan").addEventListener("click", async () => {
  $("wifiScanOut").textContent = "正在扫描周围 2.4G / 5G Wi-Fi...";
  const lines = await runCommand("wifi scan", 5000);
  $("wifiScanOut").textContent = lines.join("\n") || "扫描无输出";
});
$("btnWifiList").addEventListener("click", async () => {
  const lines = await runCommand("wifi list", 1500);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnWifiSet").addEventListener("click", async () => {
  const ssid = $("wifiSsid").value.trim();
  const pass = $("wifiPass").value;
  if (!ssid) return alert("请输入 Wi-Fi 名称");
  const cmd = pass ? `wifi set "${ssid}" "${pass}"` : `wifi set "${ssid}"`;
  const lines = await runCommand(cmd, 3000);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnWifiAdd").addEventListener("click", async () => {
  const ssid = $("wifiSsid").value.trim();
  const pass = $("wifiPass").value;
  if (!ssid) return alert("请输入 Wi-Fi 名称");
  const cmd = pass ? `wifi add "${ssid}" "${pass}"` : `wifi add "${ssid}"`;
  const lines = await runCommand(cmd, 2000);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnWifiAp").addEventListener("click", async () => {
  const lines = await runCommand("wifi ap", 2000);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnScreenQr").addEventListener("click", async () => {
  const lines = await runCommand("screen qr", 2000);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnTfLs").addEventListener("click", async () => {
  const lines = await runCommand("tf ls", 2000);
  $("deviceOut").textContent = lines.join("\n");
});
$("btnReboot").addEventListener("click", async () => {
  if (!confirm("确定重启设备？")) return;
  await sendLine("reboot");
  $("deviceOut").textContent = "已发送重启命令";
});

$("btnClearLog").addEventListener("click", () => ($("serialLog").textContent = ""));
$("btnHwReset").addEventListener("click", async () => {
  if (!port) return;
  appendLog("\n[WebSerial] 正在执行 RTS 硬件复位...\n");
  try {
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await new Promise((r) => setTimeout(r, 50));
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await new Promise((r) => setTimeout(r, 120));
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch (e) {
    appendLog(`[WebSerial] 复位失败: ${e.message}\n`);
  }
});
$("cliForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cmd = $("cliInput").value.trim();
  if (!cmd) return;
  $("cliInput").value = "";
  await sendLine(cmd);
});

// USB Flasher via esptool-js (dynamically fetched from robot-software-lab/inkframe-releases)
const RELEASE_BASES = [
  "https://raw.githubusercontent.com/robot-software-lab/inkframe-releases/main/usb",
  "https://cdn.jsdelivr.net/gh/robot-software-lab/inkframe-releases@main/usb",
];
let firmwareManifest = null;
let activeReleaseBase = RELEASE_BASES[0];

async function loadFirmwareManifest() {
  const sel = $("fwVersionSelect");
  const notes = $("fwReleaseNotes");
  let lastErr = null;
  for (const base of RELEASE_BASES) {
    try {
      const resp = await fetch(`${base}/manifest.json?t=${Date.now()}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const list = data.releases || [];
      if (!list.length) throw new Error("暂无可用固件版本");
      firmwareManifest = data;
      activeReleaseBase = base;
      sel.innerHTML = list
        .map((r) => `<option value="${r.version}">${r.version} (${r.date}) · ${r.chip}</option>`)
        .join("");
      sel.value = firmwareManifest.latest || list[0].version;
      updateSelectedReleaseNotes();
      $("btnStartFlash").disabled = !("serial" in navigator);
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  sel.innerHTML = `<option value="">加载失败: ${lastErr ? lastErr.message : "网络错误"}</option>`;
  notes.textContent = "无法从 GitHub inkframe-releases 获取固件列表，请检查网络后刷新重试";
  $("btnStartFlash").disabled = true;
}

function updateSelectedReleaseNotes() {
  if (!firmwareManifest) return;
  const ver = $("fwVersionSelect").value;
  const rel = (firmwareManifest.releases || []).find((r) => r.version === ver);
  $("fwReleaseNotes").textContent = rel ? `更新说明: ${rel.notes}` : "";
}

$("fwVersionSelect").addEventListener("change", updateSelectedReleaseNotes);
loadFirmwareManifest();

function uint8ToBinaryString(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

$("btnStartFlash").addEventListener("click", async () => {
  if (!firmwareManifest) return;
  const ver = $("fwVersionSelect").value;
  const rel = (firmwareManifest.releases || []).find((r) => r.version === ver);
  if (!rel) return alert("未找到选中的固件版本");
  if (port) await disconnectSerial();

  const flashLog = $("flashLog");
  flashLog.textContent = "";
  const logTerm = {
    clean: () => (flashLog.textContent = ""),
    writeLine: (d) => { flashLog.textContent += d + "\n"; flashLog.scrollTop = flashLog.scrollHeight; },
    write: (d) => { flashLog.textContent += d; flashLog.scrollTop = flashLog.scrollHeight; },
  };

  $("btnStartFlash").disabled = true;
  $("flashProgWrap").classList.remove("hidden");
  $("flashProgBar").style.width = "0%";
  $("flashProgText").textContent = "正在从 GitHub 下载固件...";
  $("flashStatusText").textContent = `正在下载 ${rel.version} 全部 4 个分区镜像...`;

  let flashPort = null;
  let transport = null;
  try {
    const fileArray = [];
    for (const part of rel.parts) {
      const url = /^https?:\/\//.test(part.path) ? part.path : `${activeReleaseBase}/${part.path}`;
      logTerm.writeLine(`[GitHub] 下载 ${part.name} (0x${part.address.toString(16)}) <- ${url}`);
      const r = await fetch(url);
      if (!r.ok) throw new Error(`下载 ${part.path} 失败 (HTTP ${r.status})`);
      const buf = new Uint8Array(await r.arrayBuffer());
      logTerm.writeLine(`[GitHub] 已下载 ${part.name}: ${buf.length} bytes`);
      fileArray.push({ data: buf, address: part.address });
    }

    $("flashStatusText").textContent = "请在弹窗中选择设备 USB 串口...";
    flashPort = await navigator.serial.requestPort();
    transport = new Transport(flashPort, true);
    const esploader = new ESPLoader({
      transport,
      baudrate: 460800,
      terminal: logTerm,
    });
    await esploader.main();

    $("flashStatusText").textContent = `正在全量烧录 ${rel.version} ...`;
    await esploader.writeFlash({
      fileArray,
      flashSize: "4MB",
      flashMode: "dio",
      flashFreq: "80m",
      eraseAll: false,
      compress: true,
      reportProgress: (idx, written, total) => {
        const partName = rel.parts[idx]?.name || `Part ${idx + 1}`;
        const pct = Math.round((written / total) * 100);
        $("flashProgBar").style.width = `${pct}%`;
        $("flashProgText").textContent = `[${partName}] ${pct}% (${written}/${total})`;
      },
    });
    logTerm.writeLine("Hard resetting ESP32-C5 via RTS pulse (EN=0 -> EN=1)...");
    try {
      await flashPort.setSignals({ dataTerminalReady: false, requestToSend: false });
      await new Promise((r) => setTimeout(r, 50));
      await flashPort.setSignals({ dataTerminalReady: false, requestToSend: true });
      await new Promise((r) => setTimeout(r, 120));
      await flashPort.setSignals({ dataTerminalReady: false, requestToSend: false });
      await new Promise((r) => setTimeout(r, 150));
    } catch {}
    $("flashProgBar").style.width = "100%";
    $("flashProgText").textContent = "烧录完成 (100%)";
    $("flashStatusText").textContent = `${rel.version} 全量烧录并硬复位完成！点击右上角「连接设备 (USB)」即可连接。`;
  } catch (e) {
    logTerm.writeLine(`[ERROR] ${e.message}`);
    $("flashStatusText").textContent = "烧录失败: " + e.message;
  } finally {
    try { if (transport) await transport.disconnect(); } catch {}
    try { if (flashPort) await flashPort.close(); } catch {}
    $("btnStartFlash").disabled = false;
  }
});
