import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // The deployment record and question documents live at the project root.
  outputFileTracingRoot: new URL("..", import.meta.url).pathname,
  experimental: {},
};

export default config;
