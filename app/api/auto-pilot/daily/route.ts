import "server-only";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isAuthorizedEmail } from "@/lib/supabase/config";

function verifyCronToken(req: Request): boolean {
  const expectedSecret = process.env.CRON_SECRET;
  return Boolean(
    expectedSecret &&
      req.headers.get("authorization") === `Bearer ${expectedSecret}`,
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

async function runDailyPipelineResponse() {
  try {
    return NextResponse.json(await runDailyPipeline());
  } catch (error: any) {
    console.error("Daily route error:", error);
    return NextResponse.json(
      { status: "error", message: error.message || "Daily route failed" },
      { status: 500 },
    );
  }
}

// ============================================
// HELPER: Shotstack Video Rendering
// ============================================
async function renderWithShotstack(imageUrl: string, audioBase64: string) {
  const shotstackApiKey = process.env.SHOTSTACK_API_KEY;

  if (!shotstackApiKey) {
    console.error("SHOTSTACK_API_KEY not configured");
    return { renderId: "", status: "error", renderUrl: "" };
  }

  try {
    const renderUrl = `https://api.shotstack.io/v1/renders?key=${shotstackApiKey}`;

    const timeline = {
      "timeline": {
        "background": "#000000",
        "tracks": [
          {
            "clips": [
              {
                "asset": {
                  "type": "image",
                  "src": imageUrl,
                  "effect": "kenburns"
                },
                "duration": 5
              },
              {
                "asset": {
                  "type": "audio",
                  "src": `data:audio/mp3;base64,${audioBase64}`
                },
                "duration": 5
              }
            ]
          }
        ]
      }
    };

    const response = await fetch(renderUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(timeline),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Shotstack API error: ${response.status} - ${errorText}`);
    }

    const renderData = await response.json();
    return { renderId: renderData.id || "", status: renderData.status || "pending", renderUrl: renderData.url || "" };
  } catch (error: any) {
    console.error("Shotstack rendering error:", error);
    return { renderId: "", status: "error", renderUrl: "" };
  }
}

async function generateStoryWithGemini(topic: string): Promise<{ story: string }> {
  return { story: `A fun cartoon adventure about ${topic}.` };
}

async function generateVoiceover(_story: string): Promise<{ audioUrl: string }> {
  return { audioUrl: "" };
}

async function generateThumbnail(_story: string): Promise<{ imageUrl: string }> {
  return { imageUrl: "" };
}

async function downloadRenderedVideo(_renderId: string): Promise<Buffer> {
  return Buffer.alloc(0);
}

// ============================================
// MAIN DAILY PIPELINE FUNCTION
// ============================================
async function runDailyPipeline() {
  try {
    // Step 1: Fetch top videos from YouTube_videos table
    const { createClient } = await import("@/lib/supabase/server");
    const supabase = await createClient();
    
    const { data: topVideos, error: supaError } = await supabase
      .from("youtube_videos")
      .select("title, view_count")
      .order("view_count", { ascending: false })
      .limit(5);
    
    const recommendedTopic = topVideos?.[0]?.title || "Adventure stories about friendship";
    
    // Step 2: Generate story using Gemini
    const storyResult = await generateStoryWithGemini(recommendedTopic);
    const story = storyResult.story || "A young adventurer discovers a magical secret.";
    
    // Step 4: Generate voiceover using ElevenLabs
    const voiceResult = await generateVoiceover(story);
    const audioUrl = voiceResult.audioUrl;
    
    // Convert audioUrl to base64 for Shotstack
    let audioBase64 = "";
    if (audioUrl && audioUrl.startsWith("data:audio/mp3;base64,")) {
      audioBase64 = audioUrl.substring("data:audio/mp3;base64,".length);
    }
    
    // Step 5: Generate thumbnail using DALL-E 3
    const thumbResult = await generateThumbnail(story);
    const imageUrl = thumbResult.imageUrl;
    
    // Step 6: Render video with Shotstack
    const renderResult = await renderWithShotstack(imageUrl, audioBase64);
    
    // Step 7: Download the rendered video
    let videoBuffer: Buffer;
    if (renderResult.renderId && renderResult.status !== "error") {
      try {
        videoBuffer = await downloadRenderedVideo(renderResult.renderId);
      } catch (pollError) {
        console.error("Failed to download rendered video:", pollError);
        videoBuffer = Buffer.alloc(0);
      }
    } else {
      videoBuffer = Buffer.alloc(0);
    }
    
    // Step 8: Upload to YouTube using existing helper
    let youtubeUrl = "";
    let youtubeMessage = "";
    
    if (videoBuffer && videoBuffer.length > 0) {
      try {
        const formData = new FormData();
        formData.append(
          "videoFile",
          new Blob([new Uint8Array(videoBuffer)], { type: "video/mp4" }),
          "daily-story.mp4"
        );
        formData.append("title", recommendedTopic || "Daily Story");
        formData.append("description", `Automated daily story: ${story.substring(0, 200)}...`);
        formData.append("tags", "nobita,doraemon,anime,daily story");
        formData.append("privacyStatus", "private");
        
        const uploadRes = await fetch("/api/youtube/upload", {
          method: "POST",
          body: formData,
        });
        
        if (uploadRes.ok) {
          const uploadData = await uploadRes.json();
          youtubeUrl = uploadData.url || "";
          youtubeMessage = `Video uploaded successfully! Watch at: ${youtubeUrl}`;
        } else {
          const errorData = await uploadRes.json();
          youtubeMessage = `YouTube upload failed: ${errorData.error || "Unknown error"}`;
        }
      } catch (uploadError: any) {
        youtubeMessage = `YouTube upload error: ${uploadError.message || "Unknown error"}`;
      }
    } else {
      youtubeMessage = "No video generated - Shotstack render failed or timed out";
    }
    
    return {
      status: "completed",
      recommendedTopic,
      story,
      audioUrl,
      imageUrl,
      videoBufferLength: videoBuffer?.length || 0,
      youtubeUrl,
      youtubeMessage,
      message: youtubeMessage
    };
  } catch (error: any) {
    console.error("Daily pipeline error:", error);
    return {
      status: "error",
      message: error.message || "Daily pipeline failed"
    };
  }
}

// ============================================
// MAIN HANDLER
// ============================================
export async function GET(request: Request) {
  if (!verifyCronToken(request)) return unauthorizedResponse();
  return runDailyPipelineResponse();
}

export async function POST(request: Request) {
  try {
    if (!verifyCronToken(request) && !(await isAuthorizedUser())) {
      return unauthorizedResponse();
    }
  } catch (error: any) {
    console.error("Daily route authorization error:", error);
    return NextResponse.json(
      { status: "error", message: error.message || "Could not verify authorization" },
      { status: 500 },
    );
  }

  return runDailyPipelineResponse();
}

// ============================================
// HELPER: Shotstack Video Rendering
// ============================================