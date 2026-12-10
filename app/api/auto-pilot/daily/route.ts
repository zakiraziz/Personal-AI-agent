import "server-only";
import { randomUUID } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { NextResponse } from "next/server";
import OpenAI from "openai";
import { createAdminClient } from "@/lib/supabase/admin";
import { isAuthorizedEmail } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";
import { GEMINI_MODEL, retryGeminiGeneration } from "@/lib/ai/gemini";

export const maxDuration = 300;

const mediaBucket = "private-media";
const mediaUrlLifetimeSeconds = 24 * 60 * 60;

type PipelineStep = "story" | "voice" | "image" | "asset-upload" | "render";

class PipelineError extends Error {
  constructor(
    readonly step: PipelineStep,
    message: string,
  ) {
    super(message);
    this.name = "PipelineError";
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function verifyCronToken(request: Request): boolean {
  const expectedSecret = process.env.CRON_SECRET?.trim();
  return Boolean(
    expectedSecret &&
      request.headers.get("authorization") === `Bearer ${expectedSecret}`,
  );
}

async function isAuthorizedUser(): Promise<boolean> {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error && error.name !== "AuthSessionMissingError") {
    throw new Error(`Could not verify the current session: ${error.message}`);
  }

  return Boolean(user && isAuthorizedEmail(user.email));
}

function unauthorizedResponse() {
  return NextResponse.json(
    { status: "error", message: "Unauthorized" },
    { status: 401 },
  );
}

function requireEnvironmentVariable(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function generateStory(topic: string): Promise<string> {
  try {
    const apiKey = requireEnvironmentVariable("GEMINI_API_KEY");
    const ai = new GoogleGenAI({ apiKey });
    const story = await retryGeminiGeneration(async () => {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: `Write an engaging, visual script for a one-minute cartoon video about: ${topic}. Keep it to about 120-150 spoken words.`,
      });
      return response.text?.trim();
    });

    if (!story) throw new Error("Gemini returned an empty story.");
    return story;
  } catch (error) {
    throw new PipelineError("story", getErrorMessage(error));
  }
}

async function generateVoiceover(story: string): Promise<Buffer> {
  try {
    const apiKey = requireEnvironmentVariable("ELEVENLABS_API_KEY");
    const response = await fetch(
      "https://api.elevenlabs.io/v1/text-to-speech/pNInz6obpgDQGcFmaJgB",
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: story,
          model_id: "eleven_turbo_v2_5",
        }),
        signal: AbortSignal.timeout(60_000),
      },
    );

    if (!response.ok) {
      const details = (await response.text()).slice(0, 1000);
      throw new Error(`ElevenLabs returned ${response.status}: ${details}`);
    }

    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length === 0) throw new Error("ElevenLabs returned empty audio.");
    return audio;
  } catch (error) {
    throw new PipelineError("voice", getErrorMessage(error));
  }
}

async function generateThumbnail(story: string): Promise<Buffer> {
  try {
    const openai = new OpenAI({
      apiKey: requireEnvironmentVariable("OPENAI_API_KEY"),
    });
    const result = await openai.images.generate({
      model: "dall-e-3",
      prompt: `Create a vivid, high-contrast cartoon illustration for this one-minute story. Do not include any text: ${story}`,
      size: "1024x1024",
    });
    const imageUrl = result.data?.[0]?.url;
    if (!imageUrl) throw new Error("OpenAI returned no image URL.");

    const response = await fetch(imageUrl, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`Could not download the generated image (${response.status}).`);
    }

    const image = Buffer.from(await response.arrayBuffer());
    if (image.length === 0) throw new Error("The generated image was empty.");
    return image;
  } catch (error) {
    throw new PipelineError("image", getErrorMessage(error));
  }
}

async function uploadMedia(
  path: string,
  content: Buffer,
  contentType: string,
): Promise<string> {
  try {
    const admin = createAdminClient();
    const { error: uploadError } = await admin.storage
      .from(mediaBucket)
      .upload(path, new Uint8Array(content), { contentType, upsert: false });

    if (uploadError) throw uploadError;

    const { data, error: signedUrlError } = await admin.storage
      .from(mediaBucket)
      .createSignedUrl(path, mediaUrlLifetimeSeconds);

    if (signedUrlError) throw signedUrlError;
    if (!data.signedUrl) throw new Error("Supabase returned no signed media URL.");
    return data.signedUrl;
  } catch (error) {
    throw new PipelineError("asset-upload", getErrorMessage(error));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function submitRender(imageUrl: string, audioUrl: string) {
  try {
    const apiKey = requireEnvironmentVariable("SHOTSTACK_API_KEY");
    const response = await fetch("https://api.shotstack.io/edit/v1/render", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        timeline: {
          background: "#000000",
          tracks: [
            {
              clips: [
                {
                  asset: { type: "image", src: imageUrl, effect: "zoomIn" },
                  start: 0,
                  length: 60,
                },
              ],
            },
            {
              clips: [
                {
                  asset: { type: "audio", src: audioUrl },
                  start: 0,
                  length: "end",
                },
              ],
            },
          ],
        },
        output: { format: "mp4", resolution: "hd" },
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!response.ok) {
      const details = (await response.text()).slice(0, 1000);
      throw new Error(`Shotstack returned ${response.status}: ${details}`);
    }

    const body: unknown = await response.json();
    const responseBody =
      isRecord(body) && isRecord(body.response) ? body.response : body;
    if (!isRecord(responseBody) || typeof responseBody.id !== "string") {
      throw new Error("Shotstack response did not contain a render ID.");
    }

    return {
      renderId: responseBody.id,
      renderStatus:
        typeof responseBody.status === "string"
          ? responseBody.status
          : "queued",
    };
  } catch (error) {
    throw new PipelineError("render", getErrorMessage(error));
  }
}

async function getRecommendedTopic(): Promise<string> {
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("youtube_videos")
      .select("title, view_count")
      .order("view_count", { ascending: false })
      .limit(1);

    if (error) throw error;
    return data?.[0]?.title || "Adventure stories about friendship";
  } catch (error) {
    console.warn(
      "Could not load a topic from YouTube videos; using the default topic:",
      getErrorMessage(error),
    );
    return "Adventure stories about friendship";
  }
}

async function runDailyPipeline() {
  const topic = await getRecommendedTopic();
  const story = await generateStory(topic);
  const audio = await generateVoiceover(story);
  const image = await generateThumbnail(story);
  const mediaId = randomUUID();
  const audioUrl = await uploadMedia(
    `auto-pilot/${mediaId}.mp3`,
    audio,
    "audio/mpeg",
  );
  const imageUrl = await uploadMedia(
    `auto-pilot/${mediaId}.png`,
    image,
    "image/png",
  );
  const render = await submitRender(imageUrl, audioUrl);

  return {
    status: "rendering",
    message: "Video render submitted to Shotstack.",
    topic,
    renderId: render.renderId,
    renderStatus: render.renderStatus,
  };
}

async function runDailyPipelineResponse() {
  try {
    return NextResponse.json(await runDailyPipeline(), { status: 202 });
  } catch (error) {
    const step = error instanceof PipelineError ? error.step : "pipeline";
    const message = getErrorMessage(error);
    console.error(`Daily pipeline failed at ${step}: ${message}`);
    return NextResponse.json(
      { status: "error", step, message },
      { status: 500 },
    );
  }
}

export async function GET(request: Request) {
  if (!verifyCronToken(request)) return unauthorizedResponse();
  return runDailyPipelineResponse();
}

export async function POST(request: Request) {
  try {
    if (!verifyCronToken(request) && !(await isAuthorizedUser())) {
      return unauthorizedResponse();
    }
  } catch (error) {
    const message = getErrorMessage(error);
    console.error("Daily route authorization error:", message);
    return NextResponse.json(
      { status: "error", message: "Could not verify authorization." },
      { status: 500 },
    );
  }

  return runDailyPipelineResponse();
}
