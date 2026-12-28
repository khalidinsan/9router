"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";

export default function Navigation({ brandName = "9Router", logoUrl = null, authed = null, usageHref = null }) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const router = useRouter();

  // authed is null on the marketing page: keep the original "Get Started" CTA.
  const ctaLabel = authed === true ? "Dashboard" : authed === false ? "Login" : "Get Started";
  const ctaHref = authed === true ? "/dashboard" : authed === false ? "/login" : "/dashboard";

  return (
    <nav className="fixed top-0 z-50 w-full bg-[#1a1a1a]/95 border-b border-[#3a3a3a]">
      <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
        {/* Logo */}
        <button
          type="button"
          className="flex items-center gap-3 cursor-pointer bg-transparent border-none p-0"
          onClick={() => router.push("/")}
          aria-label="Navigate to home"
        >
          {logoUrl ? (
            <img src={logoUrl} alt={brandName} className="h-8 w-auto object-contain" />
          ) : (
            <div className="size-8 rounded bg-linear-to-br from-brand-500 to-brand-700 flex items-center justify-center text-white">
              <span className="material-symbols-outlined text-[20px]">hub</span>
            </div>
          )}
          <h2 className="text-white text-xl font-bold tracking-tight">{brandName}</h2>
        </button>

        {/* Desktop menu */}
        <div className="hidden md:flex items-center gap-8">
          {usageHref && (
            <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href={usageHref}>Usage</a>
          )}
          <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="#features">Features</a>
          <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="#how-it-works">How it Works</a>
          <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="https://github.com/decolua/9router#readme" target="_blank" rel="noopener noreferrer">Docs</a>
          <a className="text-white/70 hover:text-white text-sm font-medium transition-colors flex items-center gap-1" href="https://github.com/decolua/9router" target="_blank" rel="noopener noreferrer">
            GitHub <span className="material-symbols-outlined text-[14px]">open_in_new</span>
          </a>
        </div>

        {/* CTA + Mobile menu */}
        <div className="flex items-center gap-4">
          <button
            onClick={() => router.push(ctaHref)}
            className="hidden sm:flex h-9 items-center justify-center rounded-lg px-4 bg-primary hover:bg-primary-hover transition-all text-on-primary text-sm font-bold shadow-[var(--shadow-soft)]"
          >
            {ctaLabel}
          </button>
          <button
            type="button"
            className="md:hidden text-white p-2 -mr-2"
            aria-label={mobileMenuOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={mobileMenuOpen}
            aria-controls="landing-mobile-menu"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
          >
            <span className="material-symbols-outlined">{mobileMenuOpen ? "close" : "menu"}</span>
          </button>
        </div>
      </div>

      {/* Mobile menu dropdown */}
      {mobileMenuOpen && (
        <div id="landing-mobile-menu" className="md:hidden border-t border-[#3a3a3a] bg-[#1a1a1a]">
          <div className="flex flex-col gap-4 p-6">
            {usageHref && (
              <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href={usageHref} onClick={() => setMobileMenuOpen(false)}>Usage</a>
            )}
            <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="#features" onClick={() => setMobileMenuOpen(false)}>Features</a>
            <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="#how-it-works" onClick={() => setMobileMenuOpen(false)}>How it Works</a>
            <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="https://github.com/decolua/9router#readme" target="_blank" rel="noopener noreferrer">Docs</a>
            <a className="text-white/70 hover:text-white text-sm font-medium transition-colors" href="https://github.com/decolua/9router" target="_blank" rel="noopener noreferrer">GitHub</a>
            <button
              onClick={() => router.push(ctaHref)}
              className="h-9 rounded-lg bg-primary hover:bg-primary-hover text-on-primary text-sm font-bold"
            >
              {ctaLabel}
            </button>
          </div>
        </div>
      )}
    </nav>
  );
}

