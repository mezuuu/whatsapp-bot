import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import webpmux from 'node-webpmux';
import {
  buildEncodingProfiles,
  convertVideoToSticker,
  detectStaticVideo,
  extractVideoAudioOpus
} from '../src/stickerConverter.js';

const execFileAsync = promisify(execFile);

async function inspectWebp(buf) {
  const img = new webpmux.Image();
  await img.load(buf);
  const frames = img.frames || [];
  const totalDelayMs = frames.reduce((acc, f) => acc + (f.delay || 0), 0);
  const avgFps = totalDelayMs > 0 ? (frames.length * 1000) / totalDelayMs : 0;
  return {
    hasAnim: Boolean(img.hasAnim),
    hasExif: Boolean(img.exif),
    width: img.width,
    height: img.height,
    frameCount: frames.length,
    avgFps,
    bytes: buf.length
  };
}

test('buildEncodingProfiles locks moving videos to 30 FPS and avoids upscaling low-res inputs', () => {
  const moving = buildEncodingProfiles({ isStatic: false, duration: 10, width: 320, height: 240 });
  assert.ok(moving.length >= 4);
  for (const p of moving) {
    assert.equal(p.fps, 30);
    assert.ok(p.resolution <= 320, `Should not upscale 320px input, got ${p.resolution}`);
  }

  const staticLong = buildEncodingProfiles({ isStatic: true, duration: 10, width: 512, height: 512 });
  assert.ok(staticLong.every((p) => p.fps === 1));

  const staticShort = buildEncodingProfiles({ isStatic: true, duration: 1, width: 512, height: 512 });
  assert.ok(staticShort.every((p) => p.fps === 2));
});

test('static audio-only video is detected as static and encoded with minimal frames (~1 FPS)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-static-test-'));
  const sampleMp4 = path.join(tmpDir, 'static_audio.mp4');
  try {
    // Generate a 6s static-image + audio MP4 (360x360, H.264 30fps + AAC)
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=#224488:s=360x360:r=30:d=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-vf', "drawbox=x=80:y=80:w=200:h=200:color=white@0.8:t=fill",
      '-c:v', 'libx264', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      sampleMp4
    ]);

    const isStatic = await detectStaticVideo(sampleMp4, 6);
    assert.equal(isStatic, true, 'Static picture + audio MP4 should be detected as static');

    const mp4Buf = await fs.readFile(sampleMp4);
    const logs = [];
    const [stickerBuf, audio] = await Promise.all([
      convertVideoToSticker(mp4Buf, 'Static Test', tmpDir, { log: (m) => logs.push(m) }),
      extractVideoAudioOpus(mp4Buf, tmpDir)
    ]);

    const info = await inspectWebp(stickerBuf);
    assert.equal(info.hasAnim, true);
    assert.equal(info.hasExif, true);
    assert.ok(info.bytes <= 950 * 1024);
    assert.ok(info.frameCount <= 10, `Expected minimal frames for 6s static video, got ${info.frameCount}`);
    assert.ok(info.width <= 360 && info.height <= 360, 'Should not upscale 360px static video');
    assert.ok(audio && audio.audioBuffer.length > 0 && audio.seconds >= 5);
    assert.ok(logs.some((l) => l.includes('static 1fps')), `Expected static 1fps log, got: ${logs}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('low-res 15 FPS moving video is forced to 30 FPS without upscaling and fits <= 950 KB', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-motion-test-'));
  const sampleMp4 = path.join(tmpDir, 'moving_lowres.mp4');
  try {
    // Generate a 4s 240x240 15fps moving video with rich motion
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=240x240:rate=15:duration=4',
      '-c:v', 'libx264', '-crf', '26', '-pix_fmt', 'yuv420p',
      sampleMp4
    ]);

    const isStatic = await detectStaticVideo(sampleMp4, 4);
    assert.equal(isStatic, false, 'Moving video should NOT be classified as static');

    const mp4Buf = await fs.readFile(sampleMp4);
    const logs = [];
    const stickerBuf = await convertVideoToSticker(mp4Buf, 'Motion 30fps', tmpDir, {
      log: (m) => logs.push(m)
    });

    const info = await inspectWebp(stickerBuf);
    assert.equal(info.hasAnim, true);
    assert.equal(info.hasExif, true);
    assert.ok(info.bytes <= 950 * 1024, `Sticker exceeded 950 KB: ${info.bytes}`);
    assert.ok(info.width <= 240 && info.height <= 240, `Should not upscale 240px video, got ${info.width}x${info.height}`);
    assert.ok(
      info.avgFps >= 27 && info.avgFps <= 33,
      `Expected ~30 FPS output, got ${info.avgFps.toFixed(1)} FPS (${info.frameCount} frames)`
    );
    assert.ok(logs.some((l) => l.includes('motion 30fps')), `Expected motion 30fps log, got: ${logs}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
