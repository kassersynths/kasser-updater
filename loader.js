const HDR = [0xF0, 0x00, 0x20, 0x6B, 0x01];
const CMD = { IDENTITY: 0x01, BEGIN: 0x02, DATA: 0x03, END: 0x04, ABORT: 0x05 };
const RSP = { ACK: 0x10, NACK: 0x11, PROGRESS: 0x12, IDENTITY: 0x13 };
const CHUNK = 32;
const SERVICE_KEY = "kasser-green";

const PRODUCTS = [
  { id: "genesis", name: "DAFM Genesis", path: null, update: false, mcu: 0x41, oled: 1, touch: 2, rotary: 1, vgm: 0, chip: 2612 },
  { id: "arcade", name: "DAFM Arcade", path: null, update: false, mcu: 0x41, oled: 1, touch: 2, rotary: 1, vgm: 0, chip: 2151 },
  { id: "blaster", name: "DAFM Blaster", path: null, update: false, mcu: 0x41, oled: 1, touch: 2, rotary: 1, vgm: 0, chip: 262 },
  { id: "dapsg", name: "DAPSG MASTER Dual SN76489", path: "artifacts/DAPSG_MASTER_F411_SPI_XW12A_REVERSED_SN76489_VGM_WEB_v2-10.bin", update: true, mcu: 0x41, oled: 1, touch: 2, rotary: 1, vgm: 1, chip: 76489 },
];

const NACK_TEXT = {
  1: "That file is not a Kasser firmware. Nothing was erased.",
  2: "The transfer got out of order. Try again.",
  3: "The file does not fit. Nothing was erased.",
  4: "The file check failed. Try again.",
  5: "The synth could not write the file. Try again.",
  6: "The synth was not ready. Try again.",
  8: "The file is too large. Nothing was erased.",
  9: "This file is for a different model. Nothing was erased.",
};

const el = (id) => document.getElementById(id);
let midiOut = null;
let midiIn = null;
let abortFlag = false;
let pending = null;
let selectedBuf = null;
let selectedId = "";
let customBuf = null;
let customName = "";
let identity = null;
let serviceOn = false;
let busy = false;
const cache = new Map();

function setDetect(text, on) {
  const node = el("fw-detect-status");
  if (!node) return;
  node.innerHTML = `<span class="dot${on ? " on" : ""}"></span>${text}`;
}
function setProgress(pct) {
  const bar = el("fw-progress-bar");
  const label = el("fw-progress-label");
  const wrap = el("fw-progress");
  if (bar) bar.style.width = `${pct}%`;
  if (label && label.textContent !== `${pct}%`) label.textContent = `${pct}%`;
  if (wrap) wrap.setAttribute("aria-valuenow", String(pct));
}
function showResult(kind, text) {
  const ok = el("fw-status-success");
  const bad = el("fw-status-error");
  const retry = el("fw-retry-btn");
  if (ok) ok.hidden = kind !== "ok";
  if (bad) {
    bad.hidden = kind !== "err";
    if (kind === "err") bad.textContent = text || "The update stopped. Check the cable and try again.";
  }
  if (retry) retry.hidden = kind !== "err";
}

function packU32_7(v) {
  const out = [];
  for (let i = 0; i < 5; i++) { out.push(v & 0x7f); v >>>= 7; }
  return out;
}
function unpackU32_7(bytes, off = 0) {
  let v = 0;
  for (let i = 4; i >= 0; i--) v = (v << 7) | (bytes[off + i] & 0x7f);
  return v >>> 0;
}
function packBytes7(arr) {
  const out = [];
  for (const b of arr) { out.push((b >> 7) & 1); out.push(b & 0x7f); }
  return out;
}
function buildFrame(cmd, payload = []) {
  return [...HDR, cmd, ...payload, 0xf7];
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (~c) >>> 0;
}
function sendFrame(cmd, payload = []) {
  if (!midiOut) throw new Error("Connect the synth first.");
  midiOut.send(buildFrame(cmd, payload));
}
function waitRsp(type, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      if (pending) { pending = null; reject(new Error("The synth did not answer. Try again.")); }
    }, timeoutMs);
    pending = {
      type,
      resolve: (v) => { clearTimeout(t); resolve(v); },
      reject: (e) => { clearTimeout(t); reject(e); },
    };
  });
}
function pickBootPort(ports) {
  const arr = [...ports.values()];
  return arr.find((p) => /kasser|boot/i.test(p.name)) || arr[0] || null;
}

function productById(id) {
  return PRODUCTS.find((p) => p.id === id) || null;
}
const MCU_NAME = { 0x41: "STM32F411" };
const OLED_NAME = { 0: "I2C", 1: "SPI" };
const TOUCH_NAME = { 0: "MPR121", 1: "TTP229", 2: "XW12A" };
const ROTARY_NAME = { 0: "Normal", 1: "Reversed" };
const CHIP_NAME = { 2612: "YM2612/YM3438", 2151: "YM2151", 262: "YMF262", 76489: "SN76489" };
const VGM_NAME = { 0: "Off", 1: "On" };

function fieldName(map, value) {
  if (value === 0x7f || value === 0xff || value == null) return "Not reported";
  return map[value] || String(value);
}

function renderInfo() {
  const box = el("fw-info");
  if (!box) return;
  const profile = identity && identity.profile;
  if (!midiOut || !profile) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  el("fw-info-mcu").textContent = fieldName(MCU_NAME, profile.mcu);
  el("fw-info-oled").textContent = fieldName(OLED_NAME, profile.oled);
  el("fw-info-touch").textContent = fieldName(TOUCH_NAME, profile.touch);
  el("fw-info-rotary").textContent = fieldName(ROTARY_NAME, profile.rotary);
  el("fw-info-chip").textContent = profile.known ? fieldName(CHIP_NAME, profile.chip) : "Not reported";
  el("fw-info-vgm").textContent = fieldName(VGM_NAME, profile.vgm);
}

function profileFromPayload(payload) {
  if (!payload || payload.length < 11) return null;
  const chip = payload.length >= 12
    ? unpackU32_7(payload, 7)
    : (payload[7] || 0) | ((payload[8] || 0) << 8) | ((payload[9] || 0) << 16) | ((payload[10] || 0) << 24);
  const unknown = (b) => b === 0x7f || b === 0xff;
  return {
    mcu: payload[2],
    oled: payload[3],
    touch: payload[4],
    rotary: payload[5],
    vgm: payload[6],
    chip,
    known: !unknown(payload[2]) && !unknown(payload[3]),
  };
}

function matchProduct(profile) {
  return PRODUCTS.find((p) =>
    p.mcu === profile.mcu && p.oled === profile.oled && p.touch === profile.touch &&
    p.rotary === profile.rotary && p.vgm === profile.vgm && p.chip === profile.chip) || null;
}

function fillChooser(allowAll) {
  const select = el("fw-device-select");
  if (!select) return;
  const prev = select.value;
  select.innerHTML = "";
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "Choose the model";
  select.appendChild(blank);
  for (const product of PRODUCTS) {
    const opt = document.createElement("option");
    opt.value = product.id;
    opt.textContent = product.name;
    opt.disabled = !allowAll && identity && identity.kind === "match" && identity.product.id !== product.id;
    select.appendChild(opt);
  }
  if ([...select.options].some((o) => o.value === prev && !o.disabled)) select.value = prev;
}

function setButtons(canUpdate) {
  const connectBtn = el("fw-connect-btn");
  const updateBtn = el("fw-update-btn");
  if (connectBtn) connectBtn.disabled = busy || !!midiOut;
  if (updateBtn) updateBtn.disabled = busy || !canUpdate;
}

async function loadProduct(id) {
  const product = productById(id);
  if (!product || !product.update || !product.path) {
    selectedBuf = null;
    selectedId = "";
    setButtons(false);
    return;
  }
  if (!cache.has(product.path)) {
    const res = await fetch(product.path, { cache: "no-store" });
    if (!res.ok) throw new Error("Could not load the firmware file.");
    cache.set(product.path, new Uint8Array(await res.arrayBuffer()));
  }
  selectedBuf = cache.get(product.path);
  selectedId = product.id;
  setButtons(!!midiOut && !!selectedBuf);
}

function showService() {
  const model = el("fw-model");
  const version = el("fw-version");
  const chooser = el("fw-chooser");
  const fileRow = el("fw-file-row");
  const fileName = el("fw-file-name");
  if (model) model.hidden = true;
  if (version) version.hidden = true;
  if (chooser) chooser.hidden = true;
  if (fileRow) fileRow.hidden = false;
  if (fileName) {
    fileName.hidden = !customName;
    fileName.textContent = customName;
  }
  selectedBuf = customBuf;
  selectedId = customName;
  setButtons(!!midiOut && !!customBuf);
  if (!midiOut && !customBuf) setDetect("Connect the synth and upload a .bin.", false);
  else if (!midiOut) setDetect("File ready. Connect the synth.", false);
  else if (!customBuf) setDetect("Upload a .bin.", true);
  else setDetect("Ready. Press Update.", true);
}

async function refreshUi() {
  renderInfo();
  const model = el("fw-model");
  const version = el("fw-version");
  const chooser = el("fw-chooser");
  const fileRow = el("fw-file-row");

  if (serviceOn) {
    showService();
    return;
  }
  if (fileRow) fileRow.hidden = true;

  if (!midiOut) {
    if (model) model.hidden = true;
    setDetect("Connect the synth.", false);
    if (version) version.hidden = true;
    if (chooser) chooser.hidden = true;
    setButtons(false);
    return;
  }

  if (!identity) {
    setDetect("Waiting for the synth.", true);
    setButtons(false);
    return;
  }

  if (identity.kind === "match") {
    if (!identity.product.update) {
      setDetect("No firmware update is available for this model.", true);
      if (model) { model.hidden = false; model.textContent = identity.product.name; }
      if (version) version.hidden = true;
      if (chooser) chooser.hidden = true;
      selectedBuf = null;
      setButtons(false);
      return;
    }
    setDetect("Ready. Press Update.", true);
    if (model) { model.hidden = false; model.textContent = identity.product.name; }
    if (version) version.hidden = false;
    if (chooser) chooser.hidden = true;
    await loadProduct(identity.product.id);
    return;
  }

  if (identity.kind === "unknown") {
    setDetect("This synth has no matching firmware. Update stays off.", true);
    if (model) model.hidden = true;
    if (version) version.hidden = true;
    if (chooser) chooser.hidden = true;
    selectedBuf = null;
    setButtons(false);
    return;
  }

  setDetect("This synth has no matching firmware. Update stays off.", true);
  if (model) model.hidden = true;
  if (version) version.hidden = true;
  if (chooser) chooser.hidden = true;
  selectedBuf = null;
  setButtons(false);
}

function onMidiMessage(ev) {
  const data = Array.from(ev.data);
  if (data.length < 7 || data[0] !== 0xf0 || data[data.length - 1] !== 0xf7) return;
  for (let i = 0; i < HDR.length; i++) if (data[i] !== HDR[i]) return;
  const rsp = data[5];
  const payload = data.slice(6, -1);
  if (rsp === RSP.IDENTITY) {
    const profile = profileFromPayload(payload);
    if (!profile) identity = { kind: "virgin", profile: null };
    else if (!profile.known) identity = { kind: "virgin", profile };
    else {
      const product = matchProduct(profile);
      identity = product ? { kind: "match", product, profile } : { kind: "unknown", profile };
    }
    refreshUi().catch((e) => setDetect(e.message, false));
  } else if (rsp === RSP.ACK) {
    if (pending && pending.type === "ack") {
      const resolve = pending.resolve;
      pending = null;
      resolve(payload[0]);
    }
  } else if (rsp === RSP.NACK) {
    if (pending) {
      const reject = pending.reject;
      pending = null;
      const code = payload[0];
      reject(new Error(NACK_TEXT[code] || "The update stopped. Try again."));
    }
  } else if (rsp === RSP.PROGRESS) {
    const got = unpackU32_7(payload, 0);
    if (pending && pending.type === "progress_or_ack") {
      const resolve = pending.resolve;
      pending = null;
      resolve(got);
    }
  }
}

async function connectMidi() {
  if (!navigator.requestMIDIAccess) {
    setDetect("Use Chrome or Edge on a computer.", false);
    return;
  }
  const access = await navigator.requestMIDIAccess({ sysex: true });
  const bind = () => {
    const prev = midiOut;
    midiOut = pickBootPort(access.outputs);
    midiIn = pickBootPort(access.inputs);
    if (midiIn) midiIn.onmidimessage = onMidiMessage;
    if (midiOut && midiOut !== prev) {
      identity = null;
      try { sendFrame(CMD.IDENTITY); } catch (_) {}
    }
    refreshUi().catch((e) => setDetect(e.message, false));
  };
  bind();
  access.onstatechange = () => bind();
}

async function sendFirmware(buf) {
  abortFlag = false;
  const crc = crc32(buf);
  const begin = [...packU32_7(buf.length), ...packU32_7(crc)];
  if (serviceOn) begin.push(0x01);
  sendFrame(CMD.BEGIN, begin);
  await waitRsp("ack", 15000);
  let seq = 0;
  let shown = -1;
  for (let off = 0; off < buf.length; off += CHUNK) {
    if (abortFlag) {
      sendFrame(CMD.ABORT);
      throw new Error("Stopped. You can try again.");
    }
    const slice = buf.subarray(off, Math.min(off + CHUNK, buf.length));
    const payload = [seq & 0x7f, (seq >> 7) & 0x7f, ...packBytes7(slice)];
    const waitType = (seq & 0x03) === 0 ? "progress_or_ack" : "ack";
    sendFrame(CMD.DATA, payload);
    await waitRsp(waitType, 8000);
    seq++;
    const pct = Math.min(99, Math.floor(((off + slice.length) * 100) / buf.length));
    if (pct !== shown) { shown = pct; setProgress(pct); }
  }
  sendFrame(CMD.END);
  await waitRsp("ack", 10000);
  setProgress(100);
}

async function runUpdate() {
  if (!selectedBuf || busy) return;
  busy = true;
  showResult("");
  el("fw-progress").hidden = false;
  el("fw-warn").hidden = false;
  el("fw-abort-btn").hidden = false;
  el("fw-update-btn").disabled = true;
  el("fw-connect-btn").disabled = true;
  setProgress(0);
  try {
    await sendFirmware(selectedBuf);
    el("fw-warn").hidden = true;
    showResult("ok");
  } catch (e) {
    el("fw-warn").hidden = true;
    showResult("err", e.message);
  } finally {
    busy = false;
    el("fw-abort-btn").hidden = true;
    await refreshUi();
  }
}

el("fw-connect-btn").onclick = () => connectMidi().catch((e) => setDetect(e.message, false));
el("fw-update-btn").onclick = () => runUpdate();
el("fw-retry-btn").onclick = () => runUpdate();
el("fw-abort-btn").onclick = () => { abortFlag = true; };
el("fw-device-select").onchange = () => {
  loadProduct(el("fw-device-select").value).catch((e) => setDetect(e.message, false));
};
el("fw-upload-btn").onclick = () => el("fw-file").click();
el("fw-file").onchange = async () => {
  const file = el("fw-file").files?.[0];
  if (!file) return;
  customBuf = new Uint8Array(await file.arrayBuffer());
  customName = file.name;
  refreshUi();
};
el("fw-service-btn").onclick = () => {
  if (el("fw-service-key").value.trim() !== SERVICE_KEY) {
    setDetect("That code is not valid.", !!midiOut);
    return;
  }
  serviceOn = true;
  selectedBuf = customBuf;
  el("fw-service").open = false;
  refreshUi();
};

if (location.protocol === "file:") {
  setDetect("Open this page from the site, not as a saved file.", false);
}
