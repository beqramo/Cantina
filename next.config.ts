import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n.ts');

import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Ensure the watermark font ships with every serverless function that
  // processes images, otherwise sharp/Pango has no font and renders tofu boxes
  // on Vercel.
  outputFileTracingIncludes: {
    '/api/upload-image': ['./src/lib/watermark-font.ttf'],
    '/api/dishes/request': ['./src/lib/watermark-font.ttf'],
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
