"use client";

import Link from "next/link";

export default function HeroSection({
  badge = "v1.0 is now live",
  title = "One Endpoint for",
  highlight = "All AI Providers",
  description = "AI endpoint proxy with web dashboard - A JavaScript port of CLIProxyAPI. Works seamlessly with Claude Code, OpenAI Codex, Cline, RooCode, and other CLI tools.",
  primary = { label: "Get Started", href: "/dashboard", icon: "rocket_launch" },
  secondary = { label: "View on GitHub", href: "https://github.com/decolua/9router", icon: "code" },
}) {
  return (
    <section className="relative pt-32 pb-20 px-6 min-h-[90vh] flex flex-col items-center justify-center overflow-hidden">
      {/* Glow effect */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[1000px] h-[500px] pointer-events-none" style={{ background: "radial-gradient(closest-side, color-mix(in srgb, var(--color-primary) 10%, transparent), transparent)" }}></div>

      <div className="relative z-10 max-w-4xl w-full text-center flex flex-col items-center gap-8">
        {/* Version badge */}
        <div className="inline-flex items-center gap-2 rounded-full border border-[#3a3a3a] bg-[#262626]/50 px-3 py-1 text-xs font-medium text-primary">
          <span className="flex h-2 w-2 rounded-full bg-primary animate-pulse"></span>
          {badge}
        </div>

        {/* Main heading */}
        <h1 className="text-5xl md:text-7xl font-black leading-[1.1] tracking-tight">
          {title} <br />
          <span className="text-primary">{highlight}</span>
        </h1>

        {/* Description */}
        <p className="text-lg md:text-xl text-white/60 max-w-2xl mx-auto font-light">
          {description}
        </p>

        {/* CTA Buttons */}
        <div className="flex flex-wrap items-center justify-center gap-4 w-full">
          <Link
            href={primary.href}
            className="h-12 px-8 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-base font-bold transition-all shadow-[var(--shadow-soft)] flex items-center gap-2"
          >
            <span className="material-symbols-outlined">{primary.icon}</span>
            {primary.label}
          </Link>
          <a
            href={secondary.href}
            target="_blank"
            rel="noopener noreferrer"
            className="h-12 px-8 rounded-lg border border-[#3a3a3a] bg-[#262626] hover:bg-[#3a3a3a] text-white text-base font-bold transition-all flex items-center gap-2"
          >
            <span className="material-symbols-outlined">{secondary.icon}</span>
            {secondary.label}
          </a>
        </div>
      </div>
    </section>
  );
}
