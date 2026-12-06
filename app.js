import { ESPLoader, Transport } from "./vendor/esptool-js.js?v=0.7.9";

const WIDTH = 480;
const HEIGHT = 720;

// Spectra 6 hardware indices: 0=Black, 1=White, 2=Yellow, 3=Red, 5=Blue, 6=Green
const PALETTE = [
  { idx: 0, r: 22,  g: 22,  b: 24  }, // Black
  { idx: 1, r: 242, g: 242, b: 238 }, // White
  { idx: 2, r: 235, g: 210, b: 40  }, // Yellow
  { idx: 3, r: 195, g: 42,  b: 38  }, // Red
  { idx: 5, r: 34,  g: 85,  b: 175 }, // Blue
  { idx: 6, r: 42,  g: 138, b: 72  }, // Green
];

const $ = (id) => document.getElementById(id);

let port = null;
let reader = null;
let writer = null;
let readLoopActive = false;
let rxBuffer = "";
let lineWaiters = [];
let loadedImage = null;
let ditheredNibbles = null; // Uint8Array(480*720) of 0,1,2,3,5,6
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
  $("btnUploadPhoto").disabled = !(connected && ditheredNibbles);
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

// Image processing & Floyd-Steinberg Spectra 6 dithering
function nearestPalette(r, g, b) {
  let best = PALETTE[0];
  let bestD = Infinity;
  for (const c of PALETTE) {
    const dr = r - c.r, dg = g - c.g, db = b - c.b;
    const d = dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11;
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
  const px = new Float32Array(imgData.data.length);
  for (let i = 0; i < imgData.data.length; i++) px[i] = imgData.data[i];

  const outImg = einkCtx.createImageData(WIDTH, HEIGHT);
  const nibbles = new Uint8Array(WIDTH * HEIGHT);

  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const i = (y * WIDTH + x) * 4;
      const oldR = Math.max(0, Math.min(255, px[i]));
      const oldG = Math.max(0, Math.min(255, px[i + 1]));
      const oldB = Math.max(0, Math.min(255, px[i + 2]));
      const c = nearestPalette(oldR, oldG, oldB);

      nibbles[y * WIDTH + x] = c.idx;
      outImg.data[i] = c.r;
      outImg.data[i + 1] = c.g;
      outImg.data[i + 2] = c.b;
      outImg.data[i + 3] = 255;

      const er = oldR - c.r, eg = oldG - c.g, eb = oldB - c.b;
      const diffuse = (nx, ny, w) => {
        if (nx < 0 || nx >= WIDTH || ny >= HEIGHT) return;
        const j = (ny * WIDTH + nx) * 4;
        px[j] += er * w;
        px[j + 1] += eg * w;
        px[j + 2] += eb * w;
      };
      diffuse(x + 1, y, 7 / 16);
      diffuse(x - 1, y + 1, 3 / 16);
      diffuse(x, y + 1, 5 / 16);
      diffuse(x + 1, y + 1, 1 / 16);
    }
  }
  einkCtx.putImageData(outImg, 0, 0);
  ditheredNibbles = nibbles;
  $("btnUploadPhoto").disabled = !port;
}

// PackBits RLE matching firmware rle_read_cb
function packBitsRle(raw) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    if (i + 1 < raw.length && raw[i] === raw[i + 1]) {
      let run = 2;
      while (i + run < raw.length && run < 129 && raw[i + run] === raw[i]) run++;
      out.push(257 - run, raw[i]);
      i += run;
    } else {
      const start = i;
      let lit = 1;
      while (i + lit < raw.length && lit < 128) {
        if (i + lit + 1 < raw.length && raw[i + lit] === raw[i + lit + 1]) break;
        lit++;
      }
      out.push(lit - 1);
      for (let k = 0; k < lit; k++) out.push(raw[start + k]);
      i += lit;
    }
  }
  return new Uint8Array(out);
}

function uint8ToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function uploadPhotoViaSerial() {
  if (!port || !ditheredNibbles) return;
  thumbLoadGen++; // pause background thumb fetching during upload
  // Pack in Spectra 6 panel column-major order: x = WIDTH-1..0, y = 0..HEIGHT-2 step 2
  const packed = new Uint8Array((WIDTH * HEIGHT) / 2);
  let pos = 0;
  for (let x = WIDTH - 1; x >= 0; x--) {
    for (let y = 0; y < HEIGHT; y += 2) {
      const p0 = ditheredNibbles[y * WIDTH + x] & 0x0f;
      const p1 = ditheredNibbles[(y + 1) * WIDTH + x] & 0x0f;
      packed[pos++] = (p0 << 4) | p1;
    }
  }
  const name = ($("photoName").value || "web_photo").replace(/\s+/g, "_");
  const showAfter = $("chkShowAfter").checked ? 1 : 0;

  $("btnUploadPhoto").disabled = true;
  $("uploadProgWrap").classList.remove("hidden");
  $("uploadProgBar").style.width = "0%";
  $("uploadProgText").textContent = `准备上传 ${(packed.length / 1024).toFixed(1)} KB 图像数据...`;

  try {
    const beginLines = await runCommand(`up begin ${name} 1 1`, 2000, /^UP BEGIN /);
    if (!beginLines.some((l) => l.includes("err=ESP_OK"))) {
      throw new Error("up begin 失败: " + beginLines.join(" "));
    }

    const CHUNK = 510; // divisible by 3 -> 680 base64 chars
    for (let off = 0; off < packed.length; off += CHUNK) {
      const slice = packed.subarray(off, Math.min(off + CHUNK, packed.length));
      const b64 = uint8ToBase64(slice);
      const res = await runCommand(`up data ${b64}`, 3000, /^UP (OK|ERR)/);
      if (!res.some((l) => l.startsWith("UP OK"))) {
        throw new Error("分片写入失败: " + res.join(" "));
      }
      const pct = Math.min(100, Math.round(((off + slice.length) / packed.length) * 100));
      $("uploadProgBar").style.width = `${pct}%`;
      $("uploadProgText").textContent = `上传中 ${pct}% (${off + slice.length}/${packed.length} B)`;
    }

    $("uploadProgText").textContent = showAfter
      ? "写入完成，正在全彩刷新屏幕（约 20 秒）..."
      : "正在保存...";
    await runCommand(
      `up end ${showAfter}`,
      showAfter ? 30000 : 4000,
      showAfter ? /^UP SHOW / : /^UP END /
    );
    $("uploadProgText").textContent = showAfter ? "上传并刷新完成！" : "上传并保存完成！";
    await reloadAlbum();
  } catch (e) {
    $("uploadProgText").textContent = "上传失败: " + e.message;
    try { await sendLine("up abort"); } catch {}
  } finally {
    $("btnUploadPhoto").disabled = false;
  }
}

// File drag/drop & selection
function handleImageFile(file) {
  if (!file) return;
  $("photoName").value = file.name.replace(/\.[^.]+$/, "").slice(0, 20) || "web_photo";
  const img = new Image();
  img.onload = () => {
    loadedImage = img;
    renderAndDither();
    URL.revokeObjectURL(img.src);
  };
  img.src = URL.createObjectURL(file);
}

$("imgInput").addEventListener("change", (e) => handleImageFile(e.target.files[0]));
$("fitMode").addEventListener("change", renderAndDither);
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.style.borderColor = "#1a1a18"; });
dz.addEventListener("dragleave", () => { dz.style.borderColor = ""; });
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.style.borderColor = "";
  if (e.dataTransfer.files[0]) handleImageFile(e.dataTransfer.files[0]);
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
