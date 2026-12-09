import { afterEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import type { Request } from "express";
import { COOKIE_NAME } from "@shared/const";
import * as db from "./db";
import { ENV } from "./_core/env";
import { sdk } from "./_core/sdk";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const originalSecret = ENV.cookieSecret;
const secret = "a-random-test-secret-at-least-32-bytes";
const request = (token: string) => ({ headers: { cookie: `${COOKIE_NAME}=${token}` } }) as Request;

afterEach(() => {
  ENV.cookieSecret = originalSecret;
  vi.restoreAllMocks();
});

describe("authentication safeguards", () => {
  it("rejects local password login without creating a session", async () => {
    const cookie = vi.fn();
    const caller = appRouter.createCaller({
      user: null,
      req: { headers: {} },
      res: { cookie },
    } as unknown as TrpcContext);
    await expect(caller.auth.login({ username: "admin", password: "admin123" })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(cookie).not.toHaveBeenCalled();
  });

  it("does not accept or issue sessions with the former fallback secret", async () => {
    ENV.cookieSecret = "";
    const token = await new SignJWT({ openId: "local-admin", appId: ENV.appId, name: "Admin" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("local-dev-jwt-secret-change-me"));
    await expect(sdk.verifySession(token)).resolves.toBeNull();
    await expect(sdk.createSessionToken("user", { name: "User" })).rejects.toThrow("not securely configured");
  });

  it("rejects legacy local sessions even if signed and a database account exists", async () => {
    ENV.cookieSecret = secret;
    const lookup = vi.spyOn(db, "getUserByOpenId");
    const token = await sdk.createSessionToken("local-admin", { name: "Admin" });
    await expect(sdk.authenticateRequest(request(token))).rejects.toThrow("Legacy local sessions are disabled");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("accepts an existing verified OAuth user without changing their role", async () => {
    ENV.cookieSecret = secret;
    const user = { id: 42, openId: "oauth-user", name: "User", email: "user@example.com", loginMethod: "oauth", role: "user" as const, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() };
    vi.spyOn(db, "getUserByOpenId").mockResolvedValue(user);
    const update = vi.spyOn(db, "upsertUser").mockResolvedValue();
    const token = await sdk.createSessionToken(user.openId, { name: user.name });
    await expect(sdk.authenticateRequest(request(token))).resolves.toEqual(user);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ openId: user.openId }));
    expect(update.mock.calls[0][0]).not.toHaveProperty("role");
  });

  it("does not authenticate a verified session when its account cannot be loaded", async () => {
    ENV.cookieSecret = secret;
    vi.spyOn(db, "getUserByOpenId").mockRejectedValue(new Error("database unavailable"));
    const token = await sdk.createSessionToken("oauth-user", { name: "User" });
    await expect(sdk.authenticateRequest(request(token))).rejects.toThrow("database unavailable");
  });
});
