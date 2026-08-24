'use strict';

const $ = (id) => document.getElementById(id);
const drop = $('drop');
const picker = $('picker');
const formatSel = $('format');
const bitrateSel = $('bitrate');
const bitrateField = $('bitrateField');
const monoBox = $('mono');
const convertBtn = $('convert');
const downloadAllBtn = $('downloadAll');
const clearBtn = $('clear');
const listCard = $('listCard');
const listEl = $('list');
const countEl = $('count');

const LOSSLESS = new Set(['wav', 'flac']);
/** @type {Array<{id:string, file:File, status:string, progress:number, jobId:string|null, error:string|null, outputName:string|null, size:number, el:HTMLElement, xhr:XMLHttpRequest|null}>} */
let items = [];
let seq = 0;
let busy = false;

/* ---------- utils ---------- */

const fmtBytes = (n) => {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- file input ---------- */

drop.addEventListener('click', () => picker.click());
drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); picker.click(); }
});
picker.addEventListener('change', () => { addFiles(picker.files); picker.value = ''; });

for (const type of ['dragenter', 'dragover']) {
  drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.add('over'); });
}
for (const type of ['dragleave', 'drop']) {
  drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.remove('over'); });
}
drop.addEventListener('drop', (e) => addFiles(e.dataTransfer?.files));
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

function addFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const file of files) {
    const item = {
      id: 'i' + ++seq,
      file,
      status: 'ready',
      progress: 0,
      jobId: null,
      error: null,
      outputName: null,
      size: 0,
      el: null,
      xhr: null,
    };
    items.push(item);
    renderItem(item);
  }
  syncUI();
}

/* ---------- rendering ---------- */

function renderItem(item) {
  const li = document.createElement('li');
  li.className = 'item';
  li.innerHTML = `
    <div class="item-top">
      <span class="name"></span>
      <span class="meta"></span>
      <button class="remove" type="button" title="ลบออกจากรายการ">✕</button>
    </div>
    <div class="bar"><i></i></div>
    <div class="item-bottom" hidden></div>`;
  li.querySelector('.name').textContent = item.file.name;
  li.querySelector('.remove').addEventListener('click', () => removeItem(item));
  item.el = li;
  listEl.appendChild(li);
  paint(item);
}

const LABEL = {
  ready: 'พร้อมแปลง',
  uploading: 'กำลังอัปโหลด',
  converting: 'กำลังแปลง',
  queued: 'เข้าคิว',
  done: 'เสร็จแล้ว',
  error: 'ผิดพลาด',
};

function paint(item) {
  const el = item.el;
  el.classList.toggle('is-done', item.status === 'done');
  el.classList.toggle('is-error', item.status === 'error');

  const meta = el.querySelector('.meta');
  meta.className = 'meta' + (item.status === 'done' ? ' done' : item.status === 'error' ? ' err' : '');
  if (item.status === 'ready') meta.textContent = `${LABEL.ready} · ${fmtBytes(item.file.size)}`;
  else if (item.status === 'done') meta.textContent = `${LABEL.done} · ${fmtBytes(item.size)}`;
  else if (item.status === 'error') meta.textContent = LABEL.error;
  else meta.textContent = `${LABEL[item.status]} ${item.progress}%`;

  el.querySelector('.bar > i').style.width =
    (item.status === 'done' ? 100 : item.status === 'error' ? 100 : item.progress) + '%';

  const bottom = el.querySelector('.item-bottom');
  if (item.status === 'done') {
    bottom.hidden = false;
    bottom.innerHTML = '';
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'none';
    audio.src = `/api/jobs/${item.jobId}/preview`;
    const link = document.createElement('a');
    link.className = 'dl';
    link.href = `/api/jobs/${item.jobId}/download`;
    link.textContent = '⬇ ดาวน์โหลด';
    bottom.append(audio, link);
  } else if (item.status === 'error') {
    bottom.hidden = false;
    bottom.innerHTML = '';
    const msg = document.createElement('span');
    msg.className = 'err-msg';
    msg.textContent = item.error || 'แปลงไฟล์ไม่สำเร็จ';
    bottom.append(msg);
  } else {
    bottom.hidden = true;
    bottom.innerHTML = '';
  }
}

function removeItem(item) {
  item.xhr?.abort();
  if (item.jobId && item.status !== 'done') {
    fetch(`/api/jobs/${item.jobId}`, { method: 'DELETE' }).catch(() => {});
  }
  items = items.filter((i) => i !== item);
  item.el.remove();
  syncUI();
}

function syncUI() {
  const total = items.length;
  const done = items.filter((i) => i.status === 'done').length;
  listCard.hidden = total === 0;
  countEl.textContent = total ? `(${done}/${total} เสร็จแล้ว)` : '';
  clearBtn.hidden = total === 0;
  downloadAllBtn.hidden = done < 2;
  const pending = items.some((i) => i.status === 'ready');
  convertBtn.disabled = busy || !pending;
  convertBtn.textContent = busy ? 'กำลังทำงาน…' : pending && total > 1 ? `แปลงไฟล์ (${items.filter((i) => i.status === 'ready').length})` : 'แปลงไฟล์';
}

formatSel.addEventListener('change', () => {
  bitrateField.classList.toggle('disabled', LOSSLESS.has(formatSel.value));
});

/* ---------- conversion ---------- */

convertBtn.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  syncUI();
  const opts = { format: formatSel.value, bitrate: bitrateSel.value, mono: monoBox.checked };
  for (const item of items.filter((i) => i.status === 'ready')) {
    if (!items.includes(item)) continue;
    try {
      await convert(item, opts);
    } catch (err) {
      item.status = 'error';
      item.error = err.message;
      paint(item);
    }
    syncUI();
  }
  busy = false;
  syncUI();
});

function convert(item, opts) {
  return new Promise((resolve, reject) => {
    const body = new FormData();
    body.append('format', opts.format);
    body.append('bitrate', opts.bitrate);
    body.append('mono', String(opts.mono));
    body.append('file', item.file);

    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    item.status = 'uploading';
    item.progress = 0;
    paint(item);

    xhr.open('POST', '/api/jobs');
    xhr.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable) return;
      // อัปโหลดนับเป็น 0–50% ของงานทั้งหมด
      item.progress = Math.round((e.loaded / e.total) * 50);
      paint(item);
    });
    xhr.addEventListener('error', () => reject(new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้')));
    xhr.addEventListener('abort', () => resolve());
    xhr.addEventListener('load', async () => {
      item.xhr = null;
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status !== 202) return reject(new Error(data.error || `เซิร์ฟเวอร์ตอบกลับ ${xhr.status}`));
      item.jobId = data.id;
      item.outputName = data.outputName;
      item.status = 'converting';
      item.progress = 50;
      paint(item);
      try {
        await poll(item);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    xhr.send(body);
  });
}

async function poll(item) {
  while (true) {
    await sleep(500);
    if (!items.includes(item)) return; // ถูกลบไปแล้ว
    const res = await fetch(`/api/jobs/${item.jobId}`);
    if (!res.ok) throw new Error('งานหมดอายุหรือถูกยกเลิก');
    const job = await res.json();
    if (job.status === 'error') throw new Error(job.error || 'แปลงไฟล์ไม่สำเร็จ');
    if (job.status === 'canceled') return;
    if (job.status === 'done') {
      item.status = 'done';
      item.progress = 100;
      item.size = job.size;
      paint(item);
      return;
    }
    // การแปลงนับเป็น 50–100%
    item.status = job.status === 'queued' ? 'queued' : 'converting';
    item.progress = 50 + Math.round((job.progress || 0) / 2);
    paint(item);
  }
}

/* ---------- bulk actions ---------- */

downloadAllBtn.addEventListener('click', async () => {
  for (const item of items.filter((i) => i.status === 'done')) {
    const a = document.createElement('a');
    a.href = `/api/jobs/${item.jobId}/download`;
    a.download = item.outputName || '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    await sleep(400); // เว้นจังหวะกันเบราว์เซอร์บล็อกดาวน์โหลดรวด
  }
});

clearBtn.addEventListener('click', () => {
  for (const item of [...items]) removeItem(item);
});
