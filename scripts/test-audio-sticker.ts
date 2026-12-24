import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proto } from "@whiskeysockets/baileys";
import sharp from "sharp";
import { FFMPEG_PATH } from "../src/config/ffmpeg.js";
import {
  AUDIO_STICKER_MIME,
  AudioStickerError,
  MAX_ANIMATED_STICKER_WEBP_BYTES,
  MAX_STICKER_WEBP_BYTES,
  STICKER_MAX_DURATION_SEC,
  attachAudioToStickerMessage,
  extractAudioStickerFromFile,
  extractAudioStickerFromVideo,
  installAudioStickerEncoderPatch,
  parseMediaByteLength,
  probeDurationSeconds,
} from "../src/services/audio-sticker.service.js";
import { createAnimatedSticker } from "../src/services/sticker.service.js";

interface WireField {
  field: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const b = buf[pos++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  throw new Error("Varint truncado");
}

function readWireFields(buf: Uint8Array): WireField[] {
  const out: WireField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const tagNum = Number(tag.value);
    const field = tagNum >>> 3;
    const wireType = tagNum & 7;
    if (wireType === 0) {
      const val = readVarint(buf, pos);
      pos = val.next;
      out.push({ field, wireType, varint: val.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const n = Number(len.value);
      out.push({ field, wireType, bytes: buf.subarray(pos, pos + n) });
      pos += n;
    } else if (wireType === 1) {
      out.push({ field, wireType, bytes: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      out.push({ field, wireType, bytes: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`Wire type no soportado: ${wireType}`);
    }
  }
  return out;
}

function generateTestVideo(
  withAudio: boolean,
  durationSec = 3,
  options?: {
    stereo44k?: boolean;
    highRes?: boolean;
    size?: string;
    rate?: number;
    highEntropy?: boolean;
  }
): Buffer {
  const outPath = path.join(os.tmpdir(), `empy_sa_test_${Date.now()}_${withAudio ? "av" : "v"}_${durationSec}.mp4`);
  try {
    const size = options?.size ?? (options?.highRes ? "640x640" : "480x480");
    const rate = options?.rate ?? 24;
    const baseSource = `testsrc2=size=${size}:rate=${rate}:duration=${durationSec}`;
    const videoSource = options?.highEntropy
      ? `${baseSource},noise=alls=35:allf=t+u`
      : baseSource;

    const args = withAudio
      ? [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          videoSource,
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:sample_rate=${options?.stereo44k ? 44100 : 48000}:duration=${durationSec}`,
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          ...(options?.stereo44k ? ["-ac", "2"] : []),
          "-shortest",
          outPath,
        ]
      : [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `testsrc=size=320x240:rate=15:duration=${durationSec}`,
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-an",
          outPath,
        ];
    execFileSync(FFMPEG_PATH, args, { windowsHide: true });
    return fs.readFileSync(outPath);
  } finally {
    if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  }
}

async function assertFullCanvasWebp(webpBuffer: Buffer, label: string): Promise<void> {
  const meta = await sharp(webpBuffer, { animated: true }).metadata();
  const width = meta.width;
  const height = meta.pageHeight || meta.height;
  assert.equal(width, 512, `${label}: ancho debe ser 512 (fue ${width})`);
  assert.equal(height, 512, `${label}: alto debe ser 512 (fue ${height})`);

  const { data } = await sharp(webpBuffer, { page: 0 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const samplePoints: Array<[number, number]> = [
    [0, 0],
    [511, 0],
    [0, 511],
    [511, 511],
    [256, 0],
    [256, 511],
    [0, 256],
    [511, 256],
  ];

  for (const [x, y] of samplePoints) {
    const alpha = data[(y * 512 + x) * 4 + 3];
    assert.equal(
      alpha,
      255,
      `${label}: borde transparente detectado en (${x},${y}) alpha=${alpha}`
    );
  }
}

async function runTests(): Promise<void> {
  console.log("1. Probando !sa con video largo (15s 640x640 + estéreo 44.1kHz -> recorte <= 10s, WebP <= 500KB, OGG <= 60KB)...");
  const longAvVideo = generateTestVideo(true, 15, { stereo44k: true, highRes: true });
  const t0 = Date.now();
  const prepared = await extractAudioStickerFromVideo(longAvVideo, 15);
  const elapsedMs = Date.now() - t0;

  assert.equal(prepared.webpBuffer.toString("ascii", 0, 4), "RIFF");
  assert.equal(prepared.webpBuffer.toString("ascii", 8, 12), "WEBP");
  assert.ok(prepared.webpBuffer.includes(Buffer.from("EXIF")), "El WebP debe incluir chunk EXIF");
  assert.ok(
    prepared.webpBuffer.length <= MAX_STICKER_WEBP_BYTES,
    `El WebP debe pesar <= 500 KB (fue ${(prepared.webpBuffer.length / 1024).toFixed(1)} KB)`
  );

  const meta = await sharp(prepared.webpBuffer, { animated: true }).metadata();
  await assertFullCanvasWebp(prepared.webpBuffer, "!sa 15s");
  const totalWebpMs = (meta.delay || []).reduce((acc, d) => acc + d, 0);
  const effectiveFps = (meta.pages || 0) / (totalWebpMs / 1000);
  assert.ok(
    totalWebpMs >= 9000 && totalWebpMs <= 10050,
    `Duración visual del WebP (${totalWebpMs}ms) debe quedar recortada cerca del máximo (~9.8s, <= 10s)`
  );
  assert.ok(
    effectiveFps >= 8,
    `El WebP debe mantener fluidez aceptable (>= 8 fps en testsrc2 10s, fue ${effectiveFps.toFixed(1)} fps)`
  );

  assert.equal(prepared.audioBuffer.toString("ascii", 0, 4), "OggS");
  assert.ok(
    prepared.audioBuffer.length > 0 && prepared.audioBuffer.length <= 60 * 1024,
    `El OGG debe pesar <= 60 KB (fue ${(prepared.audioBuffer.length / 1024).toFixed(1)} KB)`
  );
  assert.ok(prepared.seconds >= 9 && prepared.seconds <= STICKER_MAX_DURATION_SEC);

  const oggTmp = path.join(os.tmpdir(), `empy_ogg_check_${Date.now()}.ogg`);
  fs.writeFileSync(oggTmp, prepared.audioBuffer);
  const probedOggSec = await probeDurationSeconds(oggTmp);
  fs.unlinkSync(oggTmp);
  assert.ok(
    probedOggSec !== null && probedOggSec >= 9.0 && probedOggSec <= 10.0,
    `La duración real del OGG (${probedOggSec}s) debe ser <= 10.0s`
  );

  console.log(
    `   OK en ${elapsedMs}ms: WebP=${(prepared.webpBuffer.length / 1024).toFixed(1)}KB (${totalWebpMs}ms @ ${effectiveFps.toFixed(1)}fps), OGG=${(prepared.audioBuffer.length / 1024).toFixed(1)}KB (${probedOggSec?.toFixed(2)}s), dur=${prepared.seconds}s`
  );

  console.log("1b. Probando !s (createAnimatedSticker) con video de 15s -> recorte <= 10s y WebP <= 950KB...");
  const sWebp = await createAnimatedSticker(longAvVideo, 15);
  assert.equal(sWebp.toString("ascii", 0, 4), "RIFF");
  assert.equal(sWebp.toString("ascii", 8, 12), "WEBP");
  assert.ok(sWebp.includes(Buffer.from("EXIF")), "El WebP de !s debe incluir EXIF");
  assert.ok(
    sWebp.length <= MAX_ANIMATED_STICKER_WEBP_BYTES,
    `El WebP de !s debe pesar <= 950 KB (fue ${(sWebp.length / 1024).toFixed(1)} KB)`
  );
  const sMeta = await sharp(sWebp, { animated: true }).metadata();
  await assertFullCanvasWebp(sWebp, "!s 15s");
  const sTotalMs = (sMeta.delay || []).reduce((acc, d) => acc + d, 0);
  assert.ok(
    sTotalMs >= 9000 && sTotalMs <= 10050,
    `Duración visual de !s (${sTotalMs}ms) debe quedar recortada al máximo (~9.8s, <= 10s)`
  );
  console.log(`   OK !s: WebP=${(sWebp.length / 1024).toFixed(1)}KB (${sTotalMs}ms)`);

  console.log("1c. Probando videos vertical (9:16) y horizontal (16:9) -> 512x512 completo sin bordes transparentes...");
  for (const [aspectLabel, size] of [
    ["9:16", "360x640"],
    ["16:9", "640x360"],
  ] as const) {
    const aspectVid = generateTestVideo(true, 8, { size });
    const aspectSticker = await extractAudioStickerFromVideo(aspectVid, 8);
    assert.ok(
      aspectSticker.webpBuffer.length <= MAX_STICKER_WEBP_BYTES,
      `${aspectLabel}: WebP debe pesar <= 500 KB`
    );
    await assertFullCanvasWebp(aspectSticker.webpBuffer, `!sa ${aspectLabel}`);
    console.log(
      `   OK ${aspectLabel}: WebP=${(aspectSticker.webpBuffer.length / 1024).toFixed(1)}KB 512x512 sin padding`
    );
  }

  console.log("1d. Probando video corto 3s @ 30fps -> alta fluidez (>= 20 fps) y WebP <= 500KB...");
  const smoothVid = generateTestVideo(true, 3, { rate: 30, size: "480x480" });
  const smoothSticker = await extractAudioStickerFromVideo(smoothVid, 3);
  assert.ok(
    smoothSticker.webpBuffer.length <= MAX_STICKER_WEBP_BYTES,
    `3s @ 30fps: WebP debe pesar <= 500 KB (fue ${(smoothSticker.webpBuffer.length / 1024).toFixed(1)} KB)`
  );
  await assertFullCanvasWebp(smoothSticker.webpBuffer, "!sa 3s 30fps");
  const smoothMeta = await sharp(smoothSticker.webpBuffer, { animated: true }).metadata();
  const smoothMs = (smoothMeta.delay || []).reduce((acc, d) => acc + d, 0);
  const smoothFps = (smoothMeta.pages || 0) / (smoothMs / 1000);
  assert.ok(
    smoothFps >= 20,
    `3s @ 30fps debe lograr >= 20 fps (fue ${smoothFps.toFixed(1)} fps)`
  );
  console.log(
    `   OK 3s @ 30fps: WebP=${(smoothSticker.webpBuffer.length / 1024).toFixed(1)}KB (${smoothMs}ms @ ${smoothFps.toFixed(1)}fps)`
  );

  console.log("1e. Probando video de alta entropía 10s @ 30fps -> presets de respaldo mantienen WebP <= 950KB...");
  const noisyVid = generateTestVideo(true, 10, {
    rate: 30,
    highRes: true,
    highEntropy: true,
  });
  const noisySticker = await createAnimatedSticker(noisyVid, 10);
  assert.ok(
    noisySticker.length <= MAX_ANIMATED_STICKER_WEBP_BYTES,
    `Alta entropía 10s: WebP debe pesar <= 950 KB (fue ${(noisySticker.length / 1024).toFixed(1)} KB)`
  );
  await assertFullCanvasWebp(noisySticker, "!s alta entropía 10s");
  console.log(`   OK alta entropía 10s: WebP=${(noisySticker.length / 1024).toFixed(1)}KB`);

  console.log("1h. Probando !s corto 2.0s @ 60fps -> techo limpio 30fps (>= 28 fps) y WebP <= 950KB...");
  const fps60Vid = generateTestVideo(true, 2, { rate: 60, size: "512x512" });
  const fps60Sticker = await createAnimatedSticker(fps60Vid, 2);
  assert.ok(
    fps60Sticker.length <= MAX_ANIMATED_STICKER_WEBP_BYTES,
    `!s 2s @ 60fps: WebP debe pesar <= 950 KB (fue ${(fps60Sticker.length / 1024).toFixed(1)} KB)`
  );
  await assertFullCanvasWebp(fps60Sticker, "!s 2s 60fps");
  const fps60Meta = await sharp(fps60Sticker, { animated: true }).metadata();
  const fps60Ms = (fps60Meta.delay || []).reduce((acc, d) => acc + d, 0);
  const fps60Effective = (fps60Meta.pages || 0) / (fps60Ms / 1000);
  assert.ok(
    fps60Effective >= 28 && fps60Effective <= 31,
    `!s 2s @ 60fps debe quedar limitado al techo limpio de 30 fps (fue ${fps60Effective.toFixed(1)} fps)`
  );
  console.log(
    `   OK !s 2s @ 60fps: WebP=${(fps60Sticker.length / 1024).toFixed(1)}KB (${fps60Ms}ms @ ${fps60Effective.toFixed(1)}fps)`
  );

  console.log("1i. Probando !s medio 4.8s @ 30fps -> alta nitidez y fluidez (>= 22 fps) y WebP <= 950KB...");
  const medVid = generateTestVideo(true, 4.8, { rate: 30, size: "512x512" });
  const medSticker = await createAnimatedSticker(medVid, 4.8);
  assert.ok(
    medSticker.length <= MAX_ANIMATED_STICKER_WEBP_BYTES,
    `!s 4.8s @ 30fps: WebP debe pesar <= 950 KB (fue ${(medSticker.length / 1024).toFixed(1)} KB)`
  );
  await assertFullCanvasWebp(medSticker, "!s 4.8s 30fps");
  const medMeta = await sharp(medSticker, { animated: true }).metadata();
  const medMs = (medMeta.delay || []).reduce((acc, d) => acc + d, 0);
  const medEffective = (medMeta.pages || 0) / (medMs / 1000);
  assert.ok(
    medEffective >= 22,
    `!s 4.8s @ 30fps debe lograr >= 22 fps (fue ${medEffective.toFixed(1)} fps)`
  );
  console.log(
    `   OK !s 4.8s @ 30fps: WebP=${(medSticker.length / 1024).toFixed(1)}KB (${medMs}ms @ ${medEffective.toFixed(1)}fps)`
  );

  console.log("1f. Probando video largo (35s 1080p) vía extractAudioStickerFromFile -> pre-recorte proxy + <= 500KB + OGG <= 60KB...");
  const longHdPath = path.join(os.tmpdir(), `empy_sa_longhd_${Date.now()}.mp4`);
  try {
    execFileSync(
      FFMPEG_PATH,
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30:duration=35",
        "-f",
        "lavfi",
        "-i",
        "anoisesrc=color=pink:sample_rate=48000:duration=35",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        longHdPath,
      ],
      { windowsHide: true }
    );
    const tLong = Date.now();
    const longRes = await extractAudioStickerFromFile(longHdPath, 35);
    const longMs = Date.now() - tLong;
    assert.ok(longRes.webpBuffer.length <= MAX_STICKER_WEBP_BYTES, "35s HD: WebP <= 500KB");
    assert.ok(longRes.audioBuffer.length <= 60 * 1024, "35s HD: OGG <= 60KB");
    assert.ok(longRes.seconds <= STICKER_MAX_DURATION_SEC, "35s HD: duración <= 10s");
    console.log(
      `   OK 35s HD en ${longMs}ms: WebP=${(longRes.webpBuffer.length / 1024).toFixed(1)}KB, OGG=${(longRes.audioBuffer.length / 1024).toFixed(1)}KB`
    );
  } finally {
    if (fs.existsSync(longHdPath)) fs.unlinkSync(longHdPath);
  }

  console.log("1g. Probando parseMediaByteLength (number, string, bigint, Long)...");
  assert.equal(parseMediaByteLength(12345), 12345);
  assert.equal(parseMediaByteLength("987654"), 987654);
  assert.equal(parseMediaByteLength(555n), 555);
  assert.equal(parseMediaByteLength({ toNumber: () => 25000000 }), 25000000);
  assert.equal(parseMediaByteLength(undefined), 0);
  console.log("   OK parseMediaByteLength verificado.");

  console.log("2. Probando rechazo de video sin audio...");
  const silentVideo = generateTestVideo(false);
  let gotNoAudio = false;
  try {
    await extractAudioStickerFromVideo(silentVideo, 2);
  } catch (err) {
    if (err instanceof AudioStickerError && err.code === "NO_AUDIO_TRACK") {
      gotNoAudio = true;
    } else {
      throw err;
    }
  }
  assert.equal(gotNoAudio, true, "Debe lanzar AudioStickerError(NO_AUDIO_TRACK)");
  console.log("   OK: video mudo rechazado con NO_AUDIO_TRACK");

  console.log("3. Probando codificación protobuf (field 134 -> 1 -> 26 -> 24/25/26)...");
  installAudioStickerEncoderPatch();

  const stickerMsg = proto.Message.StickerMessage.create({
    url: "https://mmg.whatsapp.net/o1/v/t24/sticker.enc",
    directPath: "/o1/v/t24/sticker.enc",
    mimetype: "image/webp",
    isAnimated: true,
    width: 512,
    height: 512,
    fileLength: prepared.webpBuffer.length,
    mediaKey: crypto.randomBytes(32),
    fileSha256: crypto.randomBytes(32),
    fileEncSha256: crypto.randomBytes(32),
  });

  const audioMsg = proto.Message.AudioMessage.create({
    url: "https://mmg.whatsapp.net/o1/v/t24/audio.enc",
    directPath: "/o1/v/t24/audio.enc",
    mimetype: AUDIO_STICKER_MIME,
    ptt: false,
    seconds: prepared.seconds,
    fileLength: prepared.audioBuffer.length,
    mediaKey: crypto.randomBytes(32),
    fileSha256: crypto.randomBytes(32),
    fileEncSha256: crypto.randomBytes(32),
  });

  attachAudioToStickerMessage(stickerMsg, audioMsg, "🔊");

  const outer = proto.Message.create({
    stickerMessage: stickerMsg,
    messageContextInfo: {
      messageSecret: crypto.randomBytes(32),
    },
  });

  const verifyEncodedSoundSticker = (encoded: Uint8Array, label: string) => {
    const topFields = readWireFields(encoded);
    assert.ok(
      !topFields.some((f) => f.field === 26),
      `${label}: no debe llevar stickerMessage suelto en top-level`
    );
    const f134 = topFields.find((f) => f.field === 134 && f.wireType === 2 && f.bytes);
    assert.ok(f134?.bytes, `${label}: debe tener field 134 (audioStickerMessage)`);

    const fpmFields = readWireFields(f134.bytes);
    const f1 = fpmFields.find((f) => f.field === 1 && f.wireType === 2 && f.bytes);
    assert.ok(f1?.bytes, `${label}: field 134 debe contener field 1 (Message)`);

    const innerMsgFields = readWireFields(f1.bytes);
    const f26 = innerMsgFields.find((f) => f.field === 26 && f.wireType === 2 && f.bytes);
    assert.ok(f26?.bytes, `${label}: inner Message debe contener field 26 (StickerMessage)`);

    const stickerFields = readWireFields(f26.bytes);
    const decodedSticker = proto.Message.StickerMessage.decode(f26.bytes);
    assert.equal(decodedSticker.mimetype, "image/webp");
    assert.equal(decodedSticker.isAnimated, true);

    const f24 = stickerFields.find((f) => f.field === 24 && f.wireType === 0);
    assert.equal(f24?.varint, 0n, `${label}: StickerMessage.24 (premium) debe ser 0`);

    const f25 = stickerFields.find((f) => f.field === 25 && f.wireType === 2 && f.bytes);
    assert.equal(Buffer.from(f25!.bytes!).toString("utf8"), "🔊");

    const audioField = stickerFields.find((f) => f.field === 26 && f.wireType === 2 && f.bytes);
    assert.ok(audioField?.bytes, `${label}: StickerMessage debe contener field 26 (AudioMessage)`);

    const decodedAudio = proto.Message.AudioMessage.decode(audioField.bytes);
    assert.equal(decodedAudio.mimetype, AUDIO_STICKER_MIME);
    assert.equal(decodedAudio.ptt, false);
    assert.equal(decodedAudio.seconds, prepared.seconds);
  };

  // Top-level encode
  const topBytes = proto.Message.encode(outer).finish();
  verifyEncodedSoundSticker(topBytes, "TopLevel");
  const topFields = readWireFields(topBytes);
  assert.ok(
    topFields.some((f) => f.field === 35),
    "TopLevel debe conservar messageContextInfo (field 35)"
  );

  // DeviceSentMessage nested encode (usa writer externo)
  const dsm = proto.Message.create({
    deviceSentMessage: {
      destinationJid: "123456@g.us",
      message: outer,
    },
  });
  const dsmBytes = proto.Message.encode(dsm).finish();
  const dsmFields = readWireFields(dsmBytes);
  const f31 = dsmFields.find((f) => f.field === 31 && f.wireType === 2 && f.bytes);
  assert.ok(f31?.bytes, "DeviceSentMessage debe estar en field 31");
  const dsmInner = readWireFields(f31.bytes).find((f) => f.field === 2 && f.wireType === 2 && f.bytes);
  assert.ok(dsmInner?.bytes, "DeviceSentMessage.message debe estar en field 2");
  verifyEncodedSoundSticker(dsmInner.bytes, "DeviceSentMessage");

  // Sticker normal sin parchear no se altera
  const plainSticker = proto.Message.create({
    stickerMessage: { mimetype: "image/webp", isAnimated: false },
  });
  const plainBytes = proto.Message.encode(plainSticker).finish();
  const plainFields = readWireFields(plainBytes);
  assert.ok(plainFields.some((f) => f.field === 26), "Sticker normal mantiene field 26");
  assert.ok(!plainFields.some((f) => f.field === 134), "Sticker normal no agrega field 134");

  console.log("   OK: TopLevel, DeviceSentMessage y sticker normal verificados byte a byte.");
  console.log("✅ Todos los tests de audio-sticker pasaron.");
}

runTests().catch((err) => {
  console.error("❌ Test fallido:", err);
  process.exit(1);
});
