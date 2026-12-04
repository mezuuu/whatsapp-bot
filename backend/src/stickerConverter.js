import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import webpmux from 'node-webpmux';

const execFileAsync = promisify(execFile);

const FIXED_AUTHOR = 'Mezuu.dev';
const MAX_VIDEO_SECONDS = 10;
const MAX_WEBP_BYTES = 950 * 1024;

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
      '-i', inputPath,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba',
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', '80',
      outputPath
    ]);

    const rawWebp = await fs.readFile(outputPath);
    return addStickerExif(rawWebp, packName);
  });
}

/**
 * Encodes a video file into an animated WebP sticker within WhatsApp's size limits.
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {{ fps: number, quality: number, maxSeconds: number, resolution: number }} opts
 */
async function encodeAnimatedWebp(inputPath, outputPath, { fps, quality, maxSeconds, resolution }) {
  await execFileAsync('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-t', String(maxSeconds),
    '-vf', `fps=${fps},scale=${resolution}:${resolution}:force_original_aspect_ratio=decrease,setsar=1`,
    '-vcodec', 'libwebp',
    '-loop', '0',
    '-an',
    '-vsync', '0',
    '-preset', 'default',
    '-compression_level', '6',
    '-q:v', String(quality),
    outputPath
  ]);
}

/**
 * Converts a video buffer (MP4/GIF) to an animated WebP sticker with EXIF metadata.
 * @param {Buffer} videoBuffer
 * @param {string} packName
 * @param {string} tmpDir
 * @returns {Promise<Buffer>}
 */
export async function convertVideoToSticker(videoBuffer, packName, tmpDir) {
  return withTempFiles(tmpDir, 'mp4', 'webp', async ({ inputPath, outputPath }) => {
    await fs.writeFile(inputPath, videoBuffer);

    // Keep 30 FPS first and reduce resolution before lowering the frame rate.
    const profiles = [
      { fps: 30, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 512 },
      { fps: 30, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 480 },
      { fps: 30, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 448 },
      { fps: 30, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
      { fps: 24, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
      { fps: 20, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
      { fps: 15, quality: 50, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
      { fps: 12, quality: 35, maxSeconds: MAX_VIDEO_SECONDS, resolution: 416 },
      { fps: 10, quality: 35, maxSeconds: 6, resolution: 416 },
      { fps: 8, quality: 22, maxSeconds: 5, resolution: 384 }
    ];

    for (const profile of profiles) {
      await encodeAnimatedWebp(inputPath, outputPath, profile);
      const rawWebp = await fs.readFile(outputPath);
      const stickerWebp = await addStickerExif(rawWebp, packName);
      if (stickerWebp.length <= MAX_WEBP_BYTES) {
        return stickerWebp;
      }
    }

    throw new Error('Unable to encode video sticker within WhatsApp size limit');
  });
}

/**
 * Probes whether a video file contains an audio stream and returns its duration in seconds.
 * @param {string} inputPath
 * @returns {Promise<{ hasAudio: boolean, duration: number }>}
 */
async function probeVideoAudio(inputPath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type:format=duration',
    '-of', 'json',
    inputPath
  ]);

  const parsed = JSON.parse(stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const rawDuration = Number(parsed.format?.duration || 0);
  const duration = Math.min(MAX_VIDEO_SECONDS, Math.max(1, Math.round(rawDuration || 3)));

  return { hasAudio, duration };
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

    const { hasAudio, duration } = await probeVideoAudio(inputPath);
    if (!hasAudio) {
      return null;
    }

    await execFileAsync('ffmpeg', [
      '-y',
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
