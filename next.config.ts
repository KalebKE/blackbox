import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Preserve the project's existing agent instructions during development.
  agentRules: false,
};

export default nextConfig;
