import Anthropic from "@anthropic-ai/sdk";
import ffmpeg from "fluent-ffmpeg";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import ffprobeInstaller from "@ffprobe-installer/ffprobe";
import { tmpdir } from "os";
import { join } from "path";
import { writeFile, readFile, unlink, mkdir, rm } from "fs/promises";
import { v4 as uuid } from "uuid";

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
ffmpeg.setFfprobePath(ffprobeInstaller.path);

async function extractFrames(videoBuffer: Buffer, frameCount = 8): Promise<string[]> {
  const tempDir = join(tmpdir(), "social-media-ai", uuid());
  const videoPath = join(tempDir, "video.mp4");

  await mkdir(tempDir, { recursive: true });
  await writeFile(videoPath, videoBuffer);

  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(videoPath)
        .screenshots({
          count: frameCount,
          folder: tempDir,
          filename: "frame-%i.jpg",
          size: "640x?",
        })
        .on("end", () => resolve())
        .on("error", reject);
    });

    const frames: string[] = [];
    for (let i = 1; i <= frameCount; i++) {
      try {
        const data = await readFile(join(tempDir, `frame-${i}.jpg`));
        frames.push(data.toString("base64"));
      } catch {
        // Frame may not exist for short videos
      }
    }
    return frames;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// Keep same signature as original gemini.ts so pipeline.ts needs minimal changes
export async function uploadVideo(
  videoBuffer: Buffer,
  mimeType: string
): Promise<{ uri: string; mimeType: string; buffer: Buffer }> {
  // No actual upload needed — return buffer for Claude analysis
  return { uri: "", mimeType, buffer: videoBuffer };
}

export async function analyzeVideo(
  fileUriOrBuffer: string | Buffer,
  mimeType: string,
  analysisPrompt: string,
  maxRetries = 3
): Promise<string> {
  // Accept either the old uri string (ignored) or buffer passed via uploadVideo result
  // pipeline.ts passes fileData which now contains buffer
  const buffer: Buffer = typeof fileUriOrBuffer === "string"
    ? Buffer.alloc(0)
    : fileUriOrBuffer;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const frames = await extractFrames(buffer);
      if (frames.length === 0) throw new Error("No frames could be extracted from video");

      const client = new Anthropic();
      const imageBlocks: Anthropic.ImageBlockParam[] = frames.map((frame) => ({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: frame },
      }));

      const response = await client.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        messages: [
          {
            role: "user",
            content: [
              ...imageBlocks,
              { type: "text", text: analysisPrompt },
            ],
          },
        ],
      });

      const text = response.content[0].type === "text" ? response.content[0].text : "";
      const hashIndex = text.indexOf("#");
      return hashIndex >= 0 ? text.substring(hashIndex) : text;
    } catch (error) {
      if (attempt < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      throw error;
    }
  }

  throw new Error("Video analysis failed after retries");
}
