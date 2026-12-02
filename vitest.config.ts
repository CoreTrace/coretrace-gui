import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  test: {
    setupFiles: ["./desktop/test-setup.ts"],
    include: ["desktop/**/*.test.{ts,tsx}"],
    environment: "jsdom",
  },
});
