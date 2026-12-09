import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  images: {
    unoptimized: true,
  },
  output: "export",
  transpilePackages: ["@atgallery/atproto", "@atgallery/domain", "@atgallery/lexicons"],
};

export default nextConfig;
