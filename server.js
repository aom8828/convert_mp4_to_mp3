'use strict';

const express = require('express');
const multer = require('multer');
const ffmpegPath = require('ffmpeg-static');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 4096;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 2;
const JOB_TTL_MS = 60 * 60 * 1000; // เก็บไฟล์ผลลัพธ์ไว้ 1 ชั่วโมง

const WORK_DIR = path.join(os.tmpdir(), 'video2sound');
fs.mkdirSync(WORK_DIR, { recursive: true });

// รูปแบบเสียงที่รองรับ (ทุก encoder ตรวจแล้วว่ามีใน ffmpeg-static)
const FORMATS = {
  mp3: { ext: 'mp3', codec: 'libmp3lame', mime: 'audio/mpeg', lossy: true },
  m4a: { ext: 'm4a', codec: 'aac', mime: 'audio/mp4', lossy: true },
  opus: { ext: 'opus', codec: 'libopus', mime: 'audio/ogg', lossy: true },
  ogg: { ext: 'ogg', codec: 'libvorbis', mime: 'audio/ogg', lossy: true },
  wav: { ext: 'wav', codec: 'pcm_s16le', mime: 'audio/wav', lossy: false },
  flac: { ext: 'flac', codec: 'flac', mime: 'audio/flac', lossy: false },
};
const BITRATES = new Set(['96', '128', '160', '192', '256', '320']);

/** @type {Map<string, object>} */
const jobs = new Map();
const queue = [];
let running = 0;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, WORK_DIR),
    filename: (_req, file, cb) =>
      cb(null, crypto.randomUUID() + path.extname(file.originalname).slice(0, 16)),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

function safeUnlink(p) {
  if (p) fs.promises.unlink(p).catch(() => {});
}

function cleanupJob(job) {
  safeUnlink(job.inputPath);
  safeUnlink(job.outputPath);
  jobs.delete(job.id);
}

/** อ่านความยาว + เช็คว่ามีแทร็กเสียงจริงไหม โดยอ่าน stderr ของ ffmpeg */
function probe(inputPath) {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-nostdin', '-i', inputPath],
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (_err, _stdout, stderr = '') => {
        const dur = /Duration:\s*(\d+):(\d{2}):(\d{2})\.(\d+)/.exec(stderr);
        const duration = dur
          ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) + Number('0.' + dur[4])
          : 0;
        resolve({
          duration,
          hasAudio: /Stream #\d+:\d+.*: Audio:/.test(stderr),
          readable: /Duration:/.test(stderr) || /Stream #/.test(stderr),
        });
      },
    );
  });
}

function buildArgs(job) {
  const fmt = FORMATS[job.format];
  const args = ['-hide_banner', '-nostdin', '-y', '-i', job.inputPath, '-vn', '-sn', '-dn', '-map', '0:a:0'];
  args.push('-c:a', fmt.codec);
  if (fmt.lossy) args.push('-b:a', job.bitrate + 'k');
  if (job.mono) args.push('-ac', '1');
  args.push('-progress', 'pipe:1', '-nostats', job.outputPath);
  return args;
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    if (!jobs.has(job.id) || job.status === 'canceled') continue;
    running++;
    runJob(job).finally(() => {
      running--;
      pump();
    });
  }
}

function runJob(job) {
  return new Promise((resolve) => {
    job.status = 'converting';
    const proc = spawn(ffmpegPath, buildArgs(job), { stdio: ['ignore', 'pipe', 'pipe'] });
    job.proc = proc;

    let stdoutBuf = '';
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop();
      for (const line of lines) {
        const [key, value] = line.trim().split('=');
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const seconds = Number(value) / (key === 'out_time_us' ? 1e6 : 1e3);
          if (job.duration > 0 && Number.isFinite(seconds)) {
            job.progress = Math.max(job.progress, Math.min(99, Math.round((seconds / job.duration) * 100)));
          }
        }
      }
    });

    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    proc.on('error', (err) => {
      job.status = 'error';
      job.error = 'เรียก ffmpeg ไม่สำเร็จ: ' + err.message;
      resolve();
    });

    proc.on('close', (code) => {
      job.proc = null;
      safeUnlink(job.inputPath);
      job.inputPath = null;
      if (job.status === 'canceled') return resolve();
      if (code === 0 && fs.existsSync(job.outputPath)) {
        job.status = 'done';
        job.progress = 100;
        job.size = fs.statSync(job.outputPath).size;
        job.finishedAt = Date.now();
      } else {
        job.status = 'error';
        job.error = 'แปลงไฟล์ไม่สำเร็จ: ' + (stderrTail.trim().split('\n').pop() || 'ffmpeg exit ' + code);
        safeUnlink(job.outputPath);
      }
      resolve();
    });
  });
}

app.post('/api/jobs', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        error: tooBig ? `ไฟล์ใหญ่เกิน ${MAX_UPLOAD_MB} MB` : 'อัปโหลดไม่สำเร็จ: ' + err.message,
      });
    }
    if (!req.file) return res.status(400).json({ error: 'ไม่พบไฟล์ที่อัปโหลด' });

    const format = String(req.body.format || 'mp3').toLowerCase();
    const bitrate = String(req.body.bitrate || '192');
    const mono = String(req.body.mono) === 'true';

    if (!FORMATS[format] || !BITRATES.has(bitrate)) {
      safeUnlink(req.file.path);
      return res.status(400).json({ error: 'ตัวเลือกรูปแบบหรือบิตเรตไม่ถูกต้อง' });
    }

    const info = await probe(req.file.path);
    if (!info.readable) {
      safeUnlink(req.file.path);
      return res.status(400).json({ error: 'อ่านไฟล์นี้ไม่ได้ (อาจไม่ใช่ไฟล์วิดีโอ/เสียง)' });
    }
    if (!info.hasAudio) {
      safeUnlink(req.file.path);
      return res.status(400).json({ error: 'ไฟล์นี้ไม่มีแทร็กเสียง' });
    }

    const id = crypto.randomUUID();
    const base = path.basename(req.file.originalname, path.extname(req.file.originalname)) || 'audio';
    const job = {
      id,
      format,
      bitrate,
      mono,
      duration: info.duration,
      inputPath: req.file.path,
      outputPath: path.join(WORK_DIR, id + '.' + FORMATS[format].ext),
      outputName: base + '.' + FORMATS[format].ext,
      originalName: req.file.originalname,
      status: 'queued',
      progress: 0,
      error: null,
      size: 0,
      createdAt: Date.now(),
    };
    jobs.set(id, job);
    queue.push(job);
    pump();

    res.status(202).json({ id, duration: job.duration, outputName: job.outputName, status: job.status });
  });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้ (อาจหมดอายุแล้ว)' });
  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    error: job.error,
    size: job.size,
    duration: job.duration,
    outputName: job.outputName,
  });
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done') return res.status(404).json({ error: 'ยังไม่มีไฟล์ผลลัพธ์' });
  res.type(FORMATS[job.format].mime);
  res.download(job.outputPath, job.outputName);
});

// สตรีมสำหรับฟังตัวอย่างในหน้าเว็บ (ไม่บังคับดาวน์โหลด)
app.get('/api/jobs/:id/preview', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done') return res.status(404).end();
  res.type(FORMATS[job.format].mime);
  fs.createReadStream(job.outputPath).pipe(res);
});

app.delete('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  job.status = 'canceled';
  if (job.proc) job.proc.kill('SIGKILL');
  cleanupJob(job);
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => {
  res.json({ maxUploadMb: MAX_UPLOAD_MB, formats: Object.keys(FORMATS), bitrates: [...BITRATES] });
});

setInterval(() => {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (now - job.createdAt > JOB_TTL_MS && job.status !== 'converting') cleanupJob(job);
  }
}, 5 * 60 * 1000).unref();

app.listen(PORT, () => {
  console.log(`✅ Video → Sound พร้อมใช้งานที่ http://localhost:${PORT}`);
  console.log(`   ffmpeg: ${ffmpegPath}`);
  console.log(`   ไฟล์ชั่วคราว: ${WORK_DIR} (ลบอัตโนมัติ)`);
});
