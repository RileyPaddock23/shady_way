import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "ShadeWalk — Sun-Aware Walking Directions",
  description:
    "Walking directions that route you through building shade, modeled from OpenStreetMap 3D building data and live sun position.",
  keywords: [
    "walking directions",
    "shade",
    "sun position",
    "OpenStreetMap",
    "pedestrian routing",
    "shadier route",
  ],
  authors: [{ name: "ShadeWalk" }],
  icons: {
    icon: "https://z-cdn.chatglm.cn/z-ai/static/logo.svg",
  },
  openGraph: {
    title: "ShadeWalk — Sun-Aware Walking Directions",
    description:
      "Walking directions that prefer shadier routes using OpenStreetMap 3D building data and sun position modeling.",
    url: "https://chat.z.ai",
    siteName: "ShadeWalk",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "ShadeWalk — Sun-Aware Walking Directions",
    description:
      "Walking directions that prefer shadier routes using OpenStreetMap 3D building data and sun position modeling.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster />
      </body>
    </html>
  );
}
