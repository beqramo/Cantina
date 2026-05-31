import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n.ts');

import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Ensure the watermark font ships with the upload-image serverless function,
  // otherwise sharp/Pango has no font and renders tofu boxes on Vercel.
  outputFileTracingIncludes: {
    '/api/upload-image': ['./src/app/api/upload-image/watermark-font.ttf'],
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'firebasestorage.googleapis.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'storage.googleapis.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: '**.firebasestorage.app',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'firebasestorage.app',
        pathname: '/**',
      },
    ],
  },
};

export default withNextIntl(nextConfig);
