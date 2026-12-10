import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  createClient: vi.fn(),
  generateContent: vi.fn(),
  generateImage: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: mocks.generateContent };
  },
}));
vi.mock("openai", () => ({
  default: class {
    images = { generate: mocks.generateImage };
  },
}));
vi.mock("@/lib/ai/gemini", () => ({
  GEMINI_MODEL: "test-model",
  retryGeminiGeneration: (generate: () => Promise<unknown>) => generate(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: mocks.createAdminClient,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: mocks.createClient,
}));
vi.mock("@/lib/supabase/config", () => ({
  isAuthorizedEmail: (email: string | undefined) =>
    email?.toLowerCase() === process.env.AUTHORIZED_EMAIL?.toLowerCase(),
}));

import { GET, POST } from "./route";

const environmentKeys = [
  "CRON_SECRET",
  "AUTHORIZED_EMAIL",
  "GEMINI_API_KEY",
  "ELEVENLABS_API_KEY",
  "OPENAI_API_KEY",
  "SHOTSTACK_API_KEY",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
] as const;
const originalEnvironment = Object.fromEntries(
  environmentKeys.map((key) => [key, process.env[key]]),
);

function request(
  method: "GET" | "POST",
  headers?: HeadersInit,
  url = "/api/auto-pilot/daily",
) {
  return new Request(`http://localhost${url}`, { method, headers });
}

function setupClient(user: { email: string } | null) {
  mocks.createClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }),
    },
  });
}

function setupPipeline() {
  const limit = vi.fn().mockResolvedValue({
    data: [{ title: "A recommended adventure", view_count: 100 }],
    error: null,
  });
  const order = vi.fn(() => ({ limit }));
  const select = vi.fn(() => ({ order }));
  const upload = vi.fn().mockResolvedValue({ error: null });
  const createSignedUrl = vi.fn((path: string) =>
    Promise.resolve({
      data: { signedUrl: `https://media.test/${path}` },
      error: null,
    }),
  );
  mocks.createAdminClient.mockReturnValue({
    from: vi.fn(() => ({ select })),
    storage: {
      from: vi.fn(() => ({ upload, createSignedUrl })),
    },
  });
  mocks.generateContent.mockResolvedValue({
    text: "A complete little story for today's adventure.",
  });
  mocks.generateImage.mockResolvedValue({
    data: [{ url: "https://image.test/daily.png" }],
  });
  mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("elevenlabs.io")) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    if (url === "https://image.test/daily.png") {
      return new Response(new Uint8Array([4, 5, 6]), { status: 200 });
    }
    if (url.includes("api.shotstack.io")) {
      return Response.json({
        response: { id: "render-123", status: "queued" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
}

beforeEach(() => {
  for (const key of environmentKeys) delete process.env[key];
  process.env.AUTHORIZED_EMAIL = "owner@example.com";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.ELEVENLABS_API_KEY = "test-elevenlabs-key";
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.SHOTSTACK_API_KEY = "test-shotstack-key";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  mocks.createAdminClient.mockReset();
  mocks.createClient.mockReset();
  mocks.generateContent.mockReset();
  mocks.generateImage.mockReset();
  mocks.fetch.mockReset();
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of environmentKeys) {
    const value = originalEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("/api/auto-pilot/daily authorization", () => {
  it("rejects cron requests without the secret, including legacy query tokens", async () => {
    const response = await GET(
      request("GET", undefined, "/api/auto-pilot/daily?token=legacy-secret"),
    );

    expect(response.status).toBe(401);
    expect(mocks.createAdminClient).not.toHaveBeenCalled();
  });

  it("submits a Shotstack render for an authenticated cron request", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    setupPipeline();

    const response = await GET(
      request("GET", { authorization: "Bearer test-cron-secret" }),
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      status: "rendering",
      renderId: "render-123",
      renderStatus: "queued",
    });
    expect(mocks.generateContent).toHaveBeenCalledOnce();
    expect(mocks.generateImage).toHaveBeenCalledOnce();
  });

  it("allows manual requests only for the configured user", async () => {
    setupClient({ email: "owner@example.com" });
    setupPipeline();

    const response = await POST(request("POST"));

    expect(response.status).toBe(202);
    expect(mocks.createClient).toHaveBeenCalledOnce();
  });

  it("rejects unauthenticated manual requests", async () => {
    setupClient(null);

    const response = await POST(request("POST"));

    expect(response.status).toBe(401);
    expect(mocks.createAdminClient).not.toHaveBeenCalled();
  });

  it("returns the failing step when Shotstack rejects the render", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    setupPipeline();
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes("api.shotstack.io")) {
        return new Response("Invalid timeline", { status: 422 });
      }
      if (String(input).includes("elevenlabs.io")) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response(new Uint8Array([4, 5, 6]), { status: 200 });
    });

    const response = await GET(
      request("GET", { authorization: "Bearer test-cron-secret" }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      step: "render",
      message: expect.stringContaining("Shotstack returned 422"),
    });
  });
});
