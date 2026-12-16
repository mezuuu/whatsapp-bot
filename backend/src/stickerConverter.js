import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import webpmux from 'node-webpmux';

const execFileAsync = promisify(execFile);

const FIXED_AUTHOR = 'Mezuu.dev';
const MAX_VIDEO_SECONDS = 30;
const MAX_WEBP_BYTES = 950 * 1024;
const FORCED_MOTION_FPS = 30;
const STATIC_PROBE_SIZE = 64;
const STATIC_PROBE_FPS = 2;
const STATIC_PROBE_MAX_SECONDS = 12;
const STATIC_MEAN_DIFF_THRESHOLD = 2.5;
const STATIC_PIXEL_DELTA_THRESHOLD = 14;
const STATIC_CHANGED_RATIO_THRESHOLD = 0.015;
const FFMPEG_VIDEO_THREADS = '4';
const FFMPEG_LIGHT_THREADS = '2';

/**
 * Builds a WhatsApp-compliant EXIF chunk containing pack name and fixed author "Mezuu.dev".
 * @param {string} packName
 * @returns {Buffer}
 */
function createStickerExifBuffer(packName) {
  const metadata = {
    'sticker-pack-id': `mezuu.dev.${randomUUID()}`,
    'sticker-pack-name': packName,
    'sticker-pack-publisher': FIXED_AUTHOR
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  const jsonBuffer = Buffer.from(JSON.stringify(metadata), 'utf8');
  exifAttr.writeUInt32LE(jsonBuffer.length, 14);
  return Buffer.concat([exifAttr, jsonBuffer]);
}

/**
 * Injects WhatsApp EXIF metadata into a WebP buffer.
 * @param {Buffer} webpBuffer
 * @param {string} packName
 * @returns {Promise<Buffer>}
 */
export async function addStickerExif(webpBuffer, packName) {
  const img = new webpmux.Image();
  await img.load(webpBuffer);
  img.exif = createStickerExifBuffer(packName);
  return img.save(null);
}

/**
 * Ensures the temporary directory exists and runs a callback with unique file paths, cleaning up afterward.
 * @template T
 * @param {string} tmpDir
 * @param {string} inputExt
 * @param {string} outputExt
 * @param {(paths: { inputPath: string, outputPath: string }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTempFiles(tmpDir, inputExt, outputExt, fn) {
  await fs.mkdir(tmpDir, { recursive: true });
  const id = randomUUID();
  const inputPath = join(tmpDir, `${id}_in.${inputExt}`);
  const outputPath = join(tmpDir, `${id}_out.${outputExt}`);

  try {
    return await fn({ inputPath, outputPath });
  } finally {
    await Promise.allSettled([fs.unlink(inputPath), fs.unlink(outputPath)]);
  }
}

/**
 * Converts an image buffer (JPG/PNG/WebP) to a 512x512 static WebP sticker with EXIF metadata.
 * @param {Buffer} imageBuffer
 * @param {string} packName
 * @param {string} tmpDir
 * @returns {Promise<Buffer>}
 */
export async function convertImageToSticker(imageBuffer, packName, tmpDir) {
  return withTempFiles(tmpDir, 'img', 'webp', async ({ inputPath, outputPath }) => {
    await fs.writeFile(inputPath, imageBuffer);

    await execFileAsync('ffmpeg', [
      '-y',
      '-threads', FFMPEG_LIGHT_THREADS,
      '-i', inputPath,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba',
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '4',
      '-q:v', '80',
      outputPath
    ]);

    const rawWebp = await fs.readFile(outputPath);
    return addStickerExif(rawWebp, packName);
  });
}

/**
 * Probes video streams, dimensions, audio presence, and duration in seconds.
 * @param {string} inputPath
 * @returns {Promise<{ hasAudio: boolean, duration: number, width: number, height: number }>}
 */
async function probeVideoMeta(inputPath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,width,height:format=duration',
    '-of', 'json',
    inputPath
  ]);

  const parsed = JSON.parse(stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const width = Number(videoStream?.width || 0);
  const height = Number(videoStream?.height || 0);
  const rawDuration = Number(parsed.format?.duration || 0);
  const duration = Math.min(MAX_VIDEO_SECONDS, Math.max(1, Math.round(rawDuration || 3)));

  return { hasAudio, duration, width, height };
}

/**
 * Detects whether a video has essentially no visual motion (e.g. static picture + audio)
 * by comparing downscaled grayscale frames. Fails open (returns false) on any error.
 * @param {string} inputPath
 * @param {number} duration
 * @returns {Promise<boolean>}
 */
export async function detectStaticVideo(inputPath, duration) {
  const sampleSeconds = Math.min(Math.max(duration || 3, 2), STATIC_PROBE_MAX_SECONDS);
  const frameBytes = STATIC_PROBE_SIZE * STATIC_PROBE_SIZE;

  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-v', 'error',
        '-threads', FFMPEG_LIGHT_THREADS,
        '-i', inputPath,
        '-t', String(sampleSeconds),
        '-an',
        '-vf', `fps=${STATIC_PROBE_FPS},scale=${STATIC_PROBE_SIZE}:${STATIC_PROBE_SIZE}:flags=fast_bilinear,format=gray`,
        '-f', 'rawvideo',
        'pipe:1'
      ],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
    );

    const frameCount = Math.floor(stdout.length / frameBytes);
    if (frameCount < 2) {
      return true;
    }

    let maxMeanDiff = 0;
    let maxChangedRatio = 0;

    const compareFrames = (offsetA, offsetB) => {
      let sumDiff = 0;
      let changedPixels = 0;
      for (let p = 0; p < frameBytes; p += 1) {
        const d = Math.abs(stdout[offsetA + p] - stdout[offsetB + p]);
        sumDiff += d;
        if (d > STATIC_PIXEL_DELTA_THRESHOLD) {
          changedPixels += 1;
        }
      }
      const meanDiff = sumDiff / frameBytes;
      const changedRatio = changedPixels / frameBytes;
      if (meanDiff > maxMeanDiff) maxMeanDiff = meanDiff;
      if (changedRatio > maxChangedRatio) maxChangedRatio = changedRatio;
    };

    for (let i = 1; i < frameCount; i += 1) {
      compareFrames((i - 1) * frameBytes, i * frameBytes);
      compareFrames(0, i * frameBytes);
      if (
        maxMeanDiff > STATIC_MEAN_DIFF_THRESHOLD ||
        maxChangedRatio > STATIC_CHANGED_RATIO_THRESHOLD
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Builds deduplicated encoding profiles that never upscale low-resolution inputs:
 * - Static / audio-only videos use low FPS (1-2 fps) to keep frames minimal and fast.
 * - Moving videos are strictly locked to 30 FPS and adapt quality/resolution to fit <= 950 KB.
 * @param {{ isStatic: boolean, duration: number, width: number, height: number }} meta
 * @returns {Array<{ fps: number, quality: number, maxSeconds: number, resolution: number }>}
 */
export function buildEncodingProfiles({ isStatic, duration, width, height }) {
  const maxSrcDim = Math.max(Number(width) || 0, Number(height) || 0);
  const clampRes = (target) => {
    const capped = maxSrcDim > 0 ? Math.min(target, maxSrcDim) : target;
    return Math.max(128, Math.floor(capped / 2) * 2);
  };

  const staticFps = duration < 2 ? 2 : 1;
  const rawProfiles = isStatic
    ? [
        { fps: staticFps, quality: 75, maxSeconds: MAX_VIDEO_SECONDS, resolution: 512 },
        { fps: staticFps, quality: 55, maxSeconds: MAX_VIDEO_SECONDS, resolution: 448 },
        { fps: staticFps, quality: 40, maxSeconds: MAX_VIDEO_SECONDS, resolution: 384 },
        { fps: staticFps, quality: 28, maxSeconds: MAX_VIDEO_SECONDS, resolution: 320 }
      ]
    : [
        { fps: FORCED_MOTION_FPS, quality: 55, maxSeconds: MAX_VIDEO_SECONDS, resolution: 512 },
        { fps: FORCED_MOTION_FPS, quality: 42, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
        { fps: FORCED_MOTION_FPS, quality: 32, maxSeconds: MAX_VIDEO_SECONDS, resolution: 352 },
        { fps: FORCED_MOTION_FPS, quality: 24, maxSeconds: MAX_VIDEO_SECONDS, resolution: 288 },
        { fps: FORCED_MOTION_FPS, quality: 18, maxSeconds: MAX_VIDEO_SECONDS, resolution: 240 },
        { fps: FORCED_MOTION_FPS, quality: 14, maxSeconds: MAX_VIDEO_SECONDS, resolution: 200 },
        { fps: FORCED_MOTION_FPS, quality: 24, maxSeconds: 15, resolution: 256 },
        { fps: FORCED_MOTION_FPS, quality: 20, maxSeconds: 8, resolution: 224 }
      ];

  const deduped = [];
  const seen = new Set();
  for (const p of rawProfiles) {
    const resolution = clampRes(p.resolution);
    const key = `${p.fps}:${p.quality}:${resolution}:${p.maxSeconds}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...p, resolution });
  }
  return deduped;
}

/**
 * Encodes a video file into an animated WebP sticker within WhatsApp's size limits.
 * Uses compression_level 3 and capped threads for fast, thermal-safe ARM64 encoding.
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {{ fps: number, quality: number, maxSeconds: number, resolution: number }} opts
 */
async function encodeAnimatedWebp(inputPath, outputPath, { fps, quality, maxSeconds, resolution }) {
  await execFileAsync('ffmpeg', [
    '-y',
    '-threads', FFMPEG_VIDEO_THREADS,
    '-i', inputPath,
    '-t', String(maxSeconds),
    '-vf', `fps=${fps},scale=${resolution}:${resolution}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1`,
    '-vcodec', 'libwebp',
    '-loop', '0',
    '-an',
    '-fps_mode', 'passthrough',
    '-preset', 'default',
    '-compression_level', '3',
    '-q:v', String(quality),
    outputPath
  ]);
}

/**
 * Converts a video buffer (MP4/GIF) to an animated WebP sticker with EXIF metadata.
 * - Forces 30 FPS for all moving videos.
 * - Automatically shrinks frame count (1-2 FPS) for static / audio-only videos.
 * @param {Buffer} videoBuffer
 * @param {string} packName
 * @param {string} tmpDir
 * @param {{ log?: (msg: string, level?: string) => void }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function convertVideoToSticker(videoBuffer, packName, tmpDir, opts = {}) {
  return withTempFiles(tmpDir, 'mp4', 'webp', async ({ inputPath, outputPath }) => {
    const startedAt = Date.now();
    await fs.writeFile(inputPath, videoBuffer);

    const meta = await probeVideoMeta(inputPath);
    const isStatic = await detectStaticVideo(inputPath, meta.duration);
    const profiles = buildEncodingProfiles({ isStatic, ...meta });

    let idx = 0;
    let passes = 0;
    while (idx < profiles.length) {
      const profile = profiles[idx];
      passes += 1;
      await encodeAnimatedWebp(inputPath, outputPath, profile);
      const rawWebp = await fs.readFile(outputPath);
      const stickerWebp = await addStickerExif(rawWebp, packName);

      if (stickerWebp.length <= MAX_WEBP_BYTES) {
        if (typeof opts.log === 'function') {
          const kb = Math.round(stickerWebp.length / 1024);
          const ms = Date.now() - startedAt;
          const mode = isStatic ? `static ${profile.fps}fps` : `motion ${profile.fps}fps`;
          opts.log(
            `Sticker video selesai (${mode}, ${profile.resolution}px q${profile.quality}, ${passes} pass, ${kb} KB, ${ms}ms)`,
            'info'
          );
        }
        return stickerWebp;
      }

      if (idx === profiles.length - 1) {
        break;
      }

      // Skip intermediate profiles when output significantly overshoots the 950 KB ceiling.
      const overshoot = stickerWebp.length / MAX_WEBP_BYTES;
      const step = overshoot > 2.8 ? 3 : overshoot > 1.7 ? 2 : 1;
      idx = Math.min(profiles.length - 1, idx + step);
    }

    throw new Error('Unable to encode video sticker within WhatsApp size limit');
  });
}

/**
 * Extracts and encodes the audio track from a video buffer to WhatsApp-compatible Ogg Opus (mono).
 * Returns null if the video has no audio stream.
 * @param {Buffer} videoBuffer
 * @param {string} tmpDir
 * @returns {Promise<{ audioBuffer: Buffer, seconds: number } | null>}
 */
export async function extractVideoAudioOpus(videoBuffer, tmpDir) {
  return withTempFiles(tmpDir, 'mp4', 'ogg', async ({ inputPath, outputPath }) => {
    await fs.writeFile(inputPath, videoBuffer);

    const { hasAudio, duration } = await probeVideoMeta(inputPath);
    if (!hasAudio) {
      return null;
    }

    await execFileAsync('ffmpeg', [
      '-y',
      '-threads', FFMPEG_LIGHT_THREADS,
      '-i', inputPath,
      '-t', String(MAX_VIDEO_SECONDS),
      '-vn',
      '-c:a', 'libopus',
      '-b:a', '32k',
      '-ac', '1',
      '-ar', '48000',
      '-avoid_negative_ts', 'make_zero',
      outputPath
    ]);

    const audioBuffer = await fs.readFile(outputPath);
    return { audioBuffer, seconds: duration };
  });
}
