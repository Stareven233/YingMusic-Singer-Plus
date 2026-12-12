import { Hono } from "hono";
import { serveStatic } from "@hono/bun";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const app = new Hono();
const toolsDir = import.meta.dir;
const sessionsDir = path.join(toolsDir, ".temp");
const audioExtensions = new Set([
  ".wav", ".flac", ".mp3", ".m4a", ".mp4", ".3gp", ".ogg", ".opus",
  ".webm", ".mka", ".mkv", ".aac", ".wma", ".caf", ".aiff",
]);

await mkdir(sessionsDir, { recursive: true });

app.get("/", serveStatic({ root: toolsDir, path: "/segment_builder.html" }));
app.get("/segment_builder.css", serveStatic({ root: toolsDir, path: "/segment_builder.css" }));
app.get("/segment_builder.js", serveStatic({ root: toolsDir, path: "/segment_builder.js" }));
app.get("/favicon.ico", (context) => context.body(null, 204));

app.get("/api/audio/:sessionId", async (context) => {
  const sessionId = context.req.param("sessionId");
  const extension = context.req.query("extension")?.toLowerCase();
  if (!extension || !audioExtensions.has(extension)) return context.json({ error: "音频会话无效，请重新载入歌曲" }, 404);
  const target = sessionPath(sessionId, extension);
  try {
    const audio = await readFile(target);
    const rangeHeader = context.req.header("range");
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Content-Type": audioMimeType(extension),
    });
    if (!rangeHeader) {
      headers.set("Content-Length", String(audio.length));
      return new Response(audio, { headers });
    }

    const range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!range || audio.length === 0) {
      headers.set("Content-Range", `bytes */${audio.length}`);
      return new Response(null, { status: 416, headers });
    }

    const suffixLength = range[1] ? null : Number(range[2]);
    const start = suffixLength === null ? Number(range[1]) : Math.max(0, audio.length - suffixLength);
    const requestedEnd = range[2] && suffixLength === null ? Number(range[2]) : audio.length - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= audio.length || requestedEnd < start) {
      headers.set("Content-Range", `bytes */${audio.length}`);
      return new Response(null, { status: 416, headers });
    }

    const end = Math.min(requestedEnd, audio.length - 1);
    const chunk = audio.subarray(start, end + 1);
    headers.set("Content-Length", String(chunk.length));
    headers.set("Content-Range", `bytes ${start}-${end}/${audio.length}`);
    return new Response(chunk, { status: 206, headers });
  } catch {
    return context.json({ error: "音频会话已失效，请重新载入歌曲" }, 404);
  }
});

app.post("/api/audio", async (context) => {
  const form = await context.req.formData();
  const audio = form.get("audio");
  if (!(audio instanceof File)) return context.json({ error: "未收到音频文件" }, 400);

  const extension = path.extname(audio.name).toLowerCase();
  if (!audioExtensions.has(extension)) return context.json({ error: `不支持的音频格式 ${extension}` }, 400);

  const sessionId = randomUUID();
  const target = sessionPath(sessionId, extension);
  await writeFile(target, Buffer.from(await audio.arrayBuffer()));
  return context.json({ sessionId, extension, url: `/api/audio/${sessionId}?extension=${encodeURIComponent(extension)}`, name: path.basename(audio.name) });
});

app.post("/api/cut", async (context) => {
  const payload = await context.req.json<{ sessionId: string; extension: string; start: number; end: number }>();
  if (!Number.isFinite(payload.start) || !Number.isFinite(payload.end) || payload.start < 0 || payload.end <= payload.start) {
    return context.json({ error: "分段起止时间无效" }, 400);
  }

  const extension = payload.extension?.toLowerCase();
  if (!extension || !audioExtensions.has(extension)) return context.json({ error: "音频会话无效，请重新载入歌曲" }, 404);
  const source = sessionPath(payload.sessionId, extension);
  const output = path.join(sessionsDir, `${randomUUID()}${extension}`);
  try {
    await runFfmpeg(cutArguments(source, output, payload.start, payload.end));
    return new Response(await readFile(output), {
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Audio-Extension": path.extname(output),
      },
    });
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  } finally {
    await rm(output, { force: true });
  }
});

app.post("/api/stitch", async (context) => {
  const form = await context.req.formData();
  const timelineText = form.get("timeline");
  if (typeof timelineText !== "string") return context.json({ error: "缺少片段时间轴" }, 400);

  try {
    const timeline = JSON.parse(timelineText) as { id: string; start: number; end: number; song_duration: number }[];
    if (!timeline.length) throw new Error("没有可拼接的片段");
    const inputs: string[] = [];
    const chunks: { id: string; start: number; end: number; input: number }[] = [];
    for (const item of timeline) {
      const file = form.get(item.id);
      if (!(file instanceof File)) throw new Error(`缺少推理结果 ${item.id}`);
      if (!Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < 0 || item.end <= item.start) {
        throw new Error(`片段 ${item.id} 的时间无效`);
      }
      const inputPath = path.join(sessionsDir, `${randomUUID()}${audioFileExtension(file.name)}`);
      await writeFile(inputPath, Buffer.from(await file.arrayBuffer()));
      inputs.push(inputPath);
      chunks.push({ ...item, input: inputs.length - 1 });
    }

    const duration = Math.max(...timeline.map((item) => item.song_duration), ...timeline.map((item) => item.end));
    const output = path.join(sessionsDir, `${randomUUID()}_stitched.wav`);
    try {
      await runFfmpeg(stitchArguments(inputs, chunks, duration, output));
      const audio = await readFile(output);
      return new Response(audio, { headers: { "Content-Type": "audio/wav" } });
    } finally {
      await Promise.all([...inputs, output].map((file) => rm(file, { force: true })));
    }
  } catch (error) {
    return context.json({ error: errorMessage(error) }, 400);
  }
});

app.onError((error, context) => context.json({ error: errorMessage(error) }, 500));

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 23336,
  fetch: app.fetch,
});
const url = `http://${server.hostname}:${server.port}`;
console.log(`YingMusic 分段工具已启动：${url}`);
if (process.platform === "win32") {
  spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", windowsHide: true, detached: true }).unref();
}

function sessionPath(sessionId: string, extension: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !audioExtensions.has(extension)) throw new Error("无效的音频会话");
  return path.join(sessionsDir, `${sessionId}${extension}`);
}

function audioFileExtension(filename: string): string {
  const extension = path.extname(filename).toLowerCase();
  return audioExtensions.has(extension) ? extension : ".wav";
}

function audioMimeType(extension: string): string {
  const mimeTypes: Record<string, string> = {
    ".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".ogg": "audio/ogg",
    ".opus": "audio/ogg", ".aac": "audio/aac", ".aiff": "audio/aiff",
  };
  return mimeTypes[extension] ?? "application/octet-stream";
}

function cutArguments(source: string, target: string, start: number, end: number): string[] {
  const extension = path.extname(target).toLowerCase();
  const codecs: Record<string, string[]> = {
    ".wav": ["-c:a", "pcm_s16le"],
    ".flac": ["-c:a", "flac"],
    ".mp3": ["-c:a", "libmp3lame", "-q:a", "2"],
    ".m4a": ["-c:a", "aac", "-b:a", "192k"],
    ".mp4": ["-c:a", "aac", "-b:a", "192k"],
    ".3gp": ["-c:a", "aac", "-b:a", "192k"],
    ".ogg": ["-c:a", "libvorbis", "-q:a", "5"],
    ".opus": ["-c:a", "libopus", "-b:a", "160k"],
    ".webm": ["-c:a", "libopus", "-b:a", "160k"],
    ".mka": ["-c:a", "libopus", "-b:a", "160k"],
    ".mkv": ["-c:a", "libopus", "-b:a", "160k"],
    ".aac": ["-c:a", "aac", "-b:a", "192k"],
    ".wma": ["-c:a", "wmav2", "-b:a", "192k"],
    ".caf": ["-c:a", "pcm_s16le"],
    ".aiff": ["-c:a", "pcm_s16be"],
  };
  const codec = codecs[extension];
  if (!codec) throw new Error(`暂不支持输出格式 ${extension}`);
  return ["-ss", start.toFixed(6), "-i", source, "-t", (end - start).toFixed(6), ...codec, target];
}

function stitchArguments(
  inputs: string[],
  chunks: { id: string; start: number; end: number; input: number }[],
  duration: number,
  output: string,
): string[] {
  const args = inputs.flatMap((input) => ["-i", input]);
  const filters = chunks.map((chunk) => {
    const delay = Math.round(chunk.start * 1000);
    return `[${chunk.input}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${delay}|${delay},apad=whole_dur=${duration.toFixed(6)}[a${chunk.input}]`;
  });
  const labels = chunks.map((chunk) => `[a${chunk.input}]`).join("");
  filters.push(`${labels}amix=inputs=${chunks.length}:duration=longest:normalize=0,atrim=duration=${duration.toFixed(6)}[out]`);
  return [...args, "-filter_complex", filters.join(";"), "-map", "[out]", "-c:a", "pcm_s16le", output];
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || "ffmpeg 执行失败")));
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
