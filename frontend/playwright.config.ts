import { defineConfig } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL || "http://127.0.0.1:8765";
const channel = process.env.PW_CHANNEL === "" ? undefined : (process.env.PW_CHANNEL || "chrome");

export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL,
    channel,
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
