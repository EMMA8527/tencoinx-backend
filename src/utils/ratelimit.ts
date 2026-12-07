import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

// Create a new Redis instance using Upstash REST URL and Token
// These environment variables should be defined in your .env file
export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || "",
  token: process.env.UPSTASH_REDIS_REST_TOKEN || "",
});

// Create a new ratelimiter, that allows 10 requests per 30 minutes
export const loginRateLimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(10, "30 m"),
  analytics: true,
  prefix: "@upstash/ratelimit/login",
});

// Create a new ratelimiter, that allows 5 requests per 10 minutes
export const otpRateLimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(5, "10 m"),
  analytics: true,
  prefix: "@upstash/ratelimit/otp",
});

// Create a new ratelimiter, that allows 10 requests per 20 minutes
export const verifyOTPWithAuthRateLimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(10, "20 m"),
  analytics: true,
  prefix: "@upstash/ratelimit/verify-otp",
});

// Create a new ratelimiter, that allows 10 requests per 20 minutes
export const generateOTPWithAuthRateLimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(10, "20 m"),
  analytics: true,
  prefix: "@upstash/ratelimit/generate-otp",
});

// Use X-Forwarded-For or a fallback IP if available, otherwise fallback to email for ratelimiting.
export const getIP = (request: Request) => {
  const ip = request.headers.get("client-ip") || request.headers.get("x-forwarded-for") || "127.0.0.1";
  return ip;
}
