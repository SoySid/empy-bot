import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FFMPEG_PATH } from "../src/config/ffmpeg.js";
import { probeDurationSeconds } from "../src/services/audio-sticker.service.js";
import {
  VIDEO_COMPRESS_TARGET_BYTES,
  VIDEO_COMPRESS_THRESHOLD_BYTES,
  compressHeavyVideoIfNeeded,
} from "../src/services/video-compress.service.js";

function generateHeavyTestVideo(durationSec = 10): Buffer {
  const outPath = path.join(os.tmpdir(), `empy_vc_src_${Date.now()}.mp4`);
  try {
    // Ruido aleatorio + 1080p con CRF bajo para garantizar un archivo > 15 MB fácilmente compresible
    execFileSync(
      FFMPEG_PATH,
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=1280x720:rate=30:duration=${durationSec},noise=alls=20:allf=t+u`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "8",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        outPath,
      ],
      { windowsHide: true }
    );
    return fs.readFileSync(outPath);
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

async function runTests(): Promise<void> {
  console.log("1. Probando video liviano (< umbral 15 MB) -> pasa intacto sin recomprimir...");
  const lightBuf = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const t0 = Date.now();
  const lightRes = await compressHeavyVideoIfNeeded(lightBuf);
  const lightMs = Date.now() - t0;
  assert.equal(lightRes.compressed, false, "No debe comprimir buffers bajo el umbral");
  assert.equal(lightRes.buffer, lightBuf, "Debe retornar la misma referencia de buffer");
  assert.equal(lightRes.finalBytes, lightBuf.length);
  console.log(`   OK en ${lightMs}ms (intacto: ${(lightRes.finalBytes / (1024 * 1024)).toFixed(1)} MB)`);

  console.log("2. Probando video pesado (> 15 MB) -> compresión H.264 1-pasada...");
  const heavyBuf = generateHeavyTestVideo(8);
  assert.ok(
    heavyBuf.length > VIDEO_COMPRESS_THRESHOLD_BYTES,
    `El video sintético debe superar 15 MB (fue ${(heavyBuf.length / (1024 * 1024)).toFixed(1)} MB)`
  );
  const t1 = Date.now();
  const heavyRes = await compressHeavyVideoIfNeeded(heavyBuf);
  const heavyMs = Date.now() - t1;
  assert.equal(heavyRes.compressed, true, "Debe comprimir videos sobre el umbral");
  assert.equal(heavyRes.buffer.subarray(4, 8).toString("ascii"), "ftyp", "La salida debe ser un MP4 válido");
  assert.ok(
    heavyRes.finalBytes < heavyBuf.length * 0.9,
    "Debe reducir al menos un 10% del peso original"
  );
  assert.ok(
    heavyRes.finalBytes <= VIDEO_COMPRESS_TARGET_BYTES * 1.25,
    `El peso final (${(heavyRes.finalBytes / (1024 * 1024)).toFixed(1)} MB) debe acercarse al objetivo de 12 MB`
  );

  const checkTmp = path.join(os.tmpdir(), `empy_vc_check_${Date.now()}.mp4`);
  try {
    fs.writeFileSync(checkTmp, heavyRes.buffer);
    const outDur = await probeDurationSeconds(checkTmp);
    assert.ok(outDur !== null && outDur >= 7.5 && outDur <= 8.5, `Duración preservada (fue ${outDur}s)`);
  } finally {
    if (fs.existsSync(checkTmp)) fs.unlinkSync(checkTmp);
  }
  console.log(
    `   OK en ${heavyMs}ms: ${(heavyRes.originalBytes / (1024 * 1024)).toFixed(1)}MB -> ${(heavyRes.finalBytes / (1024 * 1024)).toFixed(1)}MB`
  );

  console.log("3. Probando fallback seguro con buffer inválido > 15 MB...");
  const corruptBuf = Buffer.alloc(VIDEO_COMPRESS_THRESHOLD_BYTES + 1024, 0xff);
  const corruptRes = await compressHeavyVideoIfNeeded(corruptBuf);
  assert.equal(corruptRes.compressed, false, "Buffer inválido no debe marcarse como comprimido");
  assert.equal(corruptRes.buffer, corruptBuf, "Debe devolver el buffer original ante error");
  console.log("   OK: fallback seguro verificado.");

  console.log("✅ Todos los tests de compresión de video pasaron.");
}

runTests().catch((err) => {
  console.error("❌ Test fallido:", err);
  process.exit(1);
});
