import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: mocks.createClient,
}));
vi.mock("@/lib/supabase/config", () => ({
  isAuthorizedEmail: (email: string | undefined) =>
    email?.toLowerCase() === process.env.AUTHORIZED_EMAIL?.toLowerCase(),
}));

import { GET, POST } from "./route";

const originalCronSecret = process.env.CRON_SECRET;
const originalAuthorizedEmail = process.env.AUTHORIZED_EMAIL;
const originalShotstackApiKey = process.env.SHOTSTACK_API_KEY;

function setupClient(user: { email: string } | null) {
  const limit = vi.fn().mockResolvedValue({ data: [], error: null });
  const order = vi.fn(() => ({ limit }));
  const select = vi.fn(() => ({ order }));
  mocks.createClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }),
    },
    from: vi.fn(() => ({ select })),
  });
}

function request(method: "GET" | "POST", headers?: HeadersInit, url = "/api/auto-pilot/daily") {
  return new Request(`http://localhost${url}`, { method, headers });
}

beforeEach(() => {
  delete process.env.CRON_SECRET;
  delete process.env.SHOTSTACK_API_KEY;
  process.env.AUTHORIZED_EMAIL = "owner@example.com";
  mocks.createClient.mockReset();
});

afterEach(() => {
  if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalCronSecret;
  if (originalAuthorizedEmail === undefined) {
    delete process.env.AUTHORIZED_EMAIL;
  } else {
    process.env.AUTHORIZED_EMAIL = originalAuthorizedEmail;
  }
  if (originalShotstackApiKey === undefined) {
    delete process.env.SHOTSTACK_API_KEY;
  } else {
    process.env.SHOTSTACK_API_KEY = originalShotstackApiKey;
  }
});

describe("/api/auto-pilot/daily authorization", () => {
  it("rejects cron requests without the secret, including legacy query tokens", async () => {
    const response = await GET(
      request("GET", undefined, "/api/auto-pilot/daily?token=legacy-secret"),
    );

    expect(response.status).toBe(401);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it("accepts Vercel cron requests with the configured bearer secret", async () => {
    process.env.CRON_SECRET = "test-cron-secret";
    setupClient(null);

    const response = await GET(
      request("GET", { authorization: "Bearer test-cron-secret" }),
    );

    expect(response.status).toBe(200);
    expect(mocks.createClient).toHaveBeenCalledOnce();
  });

  it("allows manual requests only for the configured user", async () => {
    setupClient({ email: "owner@example.com" });

    const response = await POST(request("POST"));

    expect(response.status).toBe(200);
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
  });

  it("rejects unauthenticated manual requests", async () => {
    setupClient(null);

    const response = await POST(request("POST"));

    expect(response.status).toBe(401);
  });
});
