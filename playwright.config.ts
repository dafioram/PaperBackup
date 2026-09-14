import { defineConfig, devices } from "@playwright/test";

// Two projects on purpose: "chromium" runs headless for CI, and
// "chromium-headed" runs with a real visible browser window for local,
// manual verification (run with `npm run test:e2e:headed`). Camera-based
// scanning can't be exercised in an automated e2e run since it needs a
// live camera feed, but this suite drives the actual generate -> download
// -> re-upload -> decode flow through the real UI, which is what proves
// the DOM wiring (not just the core pipeline, already covered by the
// Vitest integration tests) actually works end to end.
export default defineConfig({
  testDir: "./test/e2e",
  timeout: 60_000,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
    permissions: ["camera"],
  },
  webServer: {
    command: "npm run preview -- --port 4173",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], headless: true },
    },
    {
      name: "chromium-headed",
      use: { ...devices["Desktop Chrome"], headless: false },
    },
  ],
});
