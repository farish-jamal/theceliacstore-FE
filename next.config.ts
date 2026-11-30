import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    domains: [
      "randomuser.me",
      "logo.clearbit.com",
      "images.unsplash.com",
      "upload.wikimedia.org",
      "res.cloudinary.com",
      "i0.wp.com",
      "theceliacstore.com",
    ],
  },

  typescript: {
    ignoreBuildErrors: true,
  },

  eslint: {
    ignoreDuringBuilds: true,
  },

  async redirects() {
    return [
      {
        source: "/shop",
        destination: "/products",
        permanent: true,
      },
      {
        source: "/shop/page/:slug*",
        destination: "/products",
        permanent: true,
      },
      // Old WooCommerce / WordPress pages. Product, category and brand URLs are handled in
      // middleware.ts (lookup table from scripts/generate-woo-redirects.mjs).
      ...[
        ["/my-account/:path*", "/account"],
        ["/wishlist/:path*", "/account"],
        ["/checkout/:path*", "/cart"],
        ["/blog/:path*", "/blogs"],
        ["/category/:path*", "/blogs"],
        ["/about-us", "/about"],
        ["/contact/:path*", "/help"],
        ["/contact-us/:path*", "/help"],
        ["/faq", "/help"],
        ["/faqs", "/help"],
        ["/feed/:path*", "/"],
        ["/privacy-policy", "/privacy"],
        ["/refund_returns", "/refund"],
        ["/refund-policy", "/refund"],
        ["/terms-and-conditions", "/terms-condition"],
      ].map(([source, destination]) => ({ source, destination, permanent: true })),
    ];
  },
};

export default nextConfig;