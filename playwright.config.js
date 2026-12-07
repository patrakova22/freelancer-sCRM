import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 2,
  reporter: [["list"], ["./tests/helpers/summary-reporter.js"]],
  use: {
    browserName: "chromium", viewport: { width: 390, height: 844 },
    timezoneId: "Europe/Moscow", locale: "ru-RU", serviceWorkers: "block", trace: "retain-on-failure"
  },
  projects: [
    { name: "browser", testIgnore: "**/database*.spec.js" },
    { name: "database", testMatch: "**/database*.spec.js" }
  ]
});
