import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// The built files are embedded into the p0s binary.
export default defineConfig({
  plugins: [react(), tailwindcss()],
});
