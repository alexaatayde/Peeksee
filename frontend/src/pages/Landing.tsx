import { Link } from 'react-router-dom';
import { mockLabels, useMeta } from '../stores/meta';

/** Stitch landing page: hero + portal selection. Public. */
export function Landing() {
  const modes = useMeta((s) => s.modes);
  const labels = mockLabels(modes);

  return (
    <div className="bg-[#f8fafc] text-slate-800 antialiased relative min-h-screen flex flex-col justify-between overflow-x-hidden">
      {/* Ambient Medical-Tech Background Glow (decorative) */}
      <div className="fixed inset-0 pointer-events-none -z-10 overflow-hidden" aria-hidden>
        <div className="absolute -top-32 left-1/3 w-[680px] h-[400px] bg-gradient-to-b from-sky-100/50 via-blue-50/30 to-transparent blur-3xl rounded-full" />
        <div className="absolute top-1/2 -right-24 w-[420px] h-[360px] bg-sky-100/30 blur-3xl rounded-full" />
        <div className="absolute bottom-10 left-10 w-[380px] h-[300px] bg-blue-50/40 blur-3xl rounded-full" />
      </div>

      {/* 1. TOP NAVIGATION / HEADER */}
      <header className="w-full bg-white/80 backdrop-blur-md border-b border-slate-200/80 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-6 sm:px-8 py-4 flex items-center justify-between">
          <Link to="/" className="flex items-center gap-3 group" aria-label="Peeksee home">
            <img
              alt="Peeksee Logo"
              className="w-auto object-contain transition-transform group-hover:scale-105 h-16 max-h-16"
              src="/logo_peeksee.svg"
            />
          </Link>
          <div className="flex items-center gap-4">
            <a
              className="inline-flex items-center gap-1.5 border border-[#185699] hover:bg-slate-50 text-[#185699] text-xs font-semibold py-2 px-3.5 rounded-full shadow-sm hover:shadow-md transition-all duration-200 active:scale-95 group min-h-[44px]"
              href="#portals"
            >
              <span className="">Access Portals</span>
              <svg className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </a>
          </div>
        </div>
      </header>

      {/* 2. HERO SECTION */}
      <section className="w-full max-w-7xl mx-auto px-6 sm:px-8 pt-10 md:pt-16 pb-16 md:pb-24">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 md:gap-12 items-center">
          {/* Left Hero Column */}
          <div className="lg:col-span-6 flex flex-col items-start pr-0 lg:pr-4">
            <h1 className="text-3xl sm:text-4xl md:text-5xl lg:text-[46px] font-extrabold text-slate-900 tracking-tight leading-[1.18] mb-5">
              Bringing <span className="text-[#185699]">Early Cataract Screening</span> to Underserved Communities
            </h1>
            <p className="text-base sm:text-lg text-slate-600 font-normal leading-relaxed mb-8 max-w-xl">
              Empowering rural healthcare workers with portable, AI-assisted fundus imaging to prevent blindness and
              accelerate specialist referrals.
            </p>
            <div className="mb-9">
              <a
                className="inline-flex items-center gap-2.5 bg-[#185699] hover:bg-[#154c84] text-white font-medium py-3.5 px-8 rounded-full text-base shadow-md hover:shadow-lg transition-all transform hover:-translate-y-0.5 min-h-[44px]"
                href="#portals"
              >
                <span className="">Get Started</span>
                <span className="text-lg font-semibold">→</span>
              </a>
            </div>
            {/* Social proof (decorative counts; replaced by real aggregates in Phase 2) */}
            <div className="flex items-center gap-3 pt-2">
              <div className="flex -space-x-2.5 overflow-hidden" aria-hidden>
                {['Patient user', 'Clinician user', 'Doctor user'].map((alt) => (
                  <div
                    key={alt}
                    className="inline-block h-9 w-9 rounded-full ring-2 ring-white bg-gradient-to-br from-sky-100 to-indigo-100"
                    title={alt}
                  />
                ))}
                <div className="inline-flex h-9 w-9 items-center justify-center rounded-full ring-2 ring-white bg-sky-100 text-[#185699] text-xs font-bold">
                  +
                </div>
              </div>
              <p className="text-xs sm:text-sm font-medium text-slate-600">
                <span className="font-bold text-slate-900">Portable screening</span>&nbsp; for rural health centers
              </p>
            </div>
          </div>

          {/* Right Hero Visual */}
          <div className="lg:col-span-6 grid grid-cols-1 sm:grid-cols-12 gap-5 items-stretch">
            <div className="sm:col-span-7 bg-white rounded-3xl p-3 border border-slate-200/80 shadow-[0_20px_40px_-12px_rgba(15,23,42,0.12)] relative overflow-hidden flex flex-col">
              <div className="relative w-full h-[360px] sm:h-[430px] rounded-2xl overflow-hidden bg-slate-100 flex items-center justify-center">
                {/* Neutral placeholder for the clinical photo (decided: placeholders for now) */}
                <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 96 }}>
                  visibility
                </span>
                <div className="absolute inset-0 bg-gradient-to-t from-slate-950/70 via-transparent to-transparent" aria-hidden />
              </div>
            </div>
            <div className="sm:col-span-5 flex flex-col justify-between gap-5">
              <div className="bg-white rounded-3xl p-5 border border-slate-200/80 shadow-sm flex flex-col justify-center">
                <h3 className="text-lg font-bold text-slate-900 leading-snug">Closing The Screening Gap</h3>
                <p className="text-xs text-slate-500 mt-1 mb-4 leading-relaxed">
                  Empowering rural health centers with accessible, point-of-care early screening.
                </p>
                <a
                  className="inline-flex items-center gap-2 text-xs font-bold text-[#185699] hover:text-[#154c84] transition-colors group"
                  href="#how-it-works"
                >
                  <span className="w-6 h-6 rounded-full bg-sky-100 flex items-center justify-center text-[#185699] group-hover:scale-110 transition-transform">
                    <svg className="w-3 h-3 fill-current ml-0.5" viewBox="0 0 24 24">
                      <polygon points="5 3 19 12 5 21 5 3" />
                    </svg>
                  </span>
                  <span className="">How PeekSee Works</span>
                </a>
              </div>
              <div className="bg-white rounded-3xl p-3 border border-slate-200/80 shadow-sm flex-1 overflow-hidden flex flex-col">
                <div className="w-full h-[220px] rounded-2xl overflow-hidden bg-slate-100 relative flex items-center justify-center">
                  <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 72 }}>
                    ophthalmology
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. PORTAL CARDS */}
      <section className="w-full bg-[#edf3f9] border-t border-slate-200/80 py-16 md:py-24" id="portals">
        <div className="max-w-7xl mx-auto px-6 sm:px-8">
          <div className="text-center max-w-2xl mx-auto mb-12 md:mb-16">
            <h2 className="text-2xl sm:text-3xl md:text-4xl font-extrabold text-slate-900 tracking-tight">
              Explore Our Dedicated Portals
            </h2>
            <p className="text-sm md:text-base text-slate-600 mt-3 font-normal leading-relaxed">
              Connecting RHU administrators, frontline health workers, and patients through specialized digital portals.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 lg:gap-8 max-w-6xl mx-auto">
            {/* Admin Portal */}
            <div className="portal-card bg-white rounded-3xl p-5 border border-slate-200/90 shadow-sm flex flex-col justify-between transition-all duration-300 hover:-translate-y-1.5 hover:shadow-[0_20px_36px_-10px_rgba(15,23,42,0.08)]">
              <div>
                <div className="w-full h-56 rounded-2xl overflow-hidden bg-gradient-to-br from-slate-100 to-sky-50 relative flex items-center justify-center mb-5 border border-slate-100">
                  <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 88 }}>
                    admin_panel_settings
                  </span>
                  <div className="absolute inset-0 bg-slate-900/20" aria-hidden />
                </div>
                <div className="px-2 text-center">
                  <div className="flex items-center justify-center gap-2 mb-1">
                    <h3 className="text-xl font-bold text-slate-900">Admin Portal</h3>
                    <div className="flex items-center gap-1 text-slate-400">
                      <span className="material-symbols-outlined text-base">shield</span>
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed mb-4">
                    Provision accounts, assign role-based access levels, and manage credentials for Rural Health Workers
                    (RHWs), Barangay Health Workers (BHWs), and system operators.
                  </p>
                </div>
              </div>
              <div className="pt-6 px-2 text-center">
                <Link
                  to="/login/admin"
                  className="w-full bg-[#185699] hover:bg-[#154c84] text-white font-medium py-2.5 px-4 rounded-full text-center shadow-xs flex items-center justify-center gap-2 transition-all group min-h-[44px]"
                >
                  <span className="text-sm">Open portal</span>
                  <span className="text-base font-semibold transition-transform group-hover:translate-x-1">→</span>
                </Link>
              </div>
            </div>

            {/* Healthworker Portal (featured) */}
            <div className="portal-card bg-white rounded-3xl p-5 border border-sky-300/80 shadow-md ring-1 ring-sky-200/60 flex flex-col justify-between relative transition-all duration-300 hover:-translate-y-1.5 hover:shadow-[0_20px_36px_-10px_rgba(15,23,42,0.08)]">
              <div>
                <div className="w-full h-56 rounded-2xl overflow-hidden bg-gradient-to-br from-sky-50 to-blue-100 relative flex items-center justify-center mb-5 border border-slate-100">
                  <span className="material-symbols-outlined text-sky-200" style={{ fontSize: 88 }}>
                    stethoscope
                  </span>
                  <div className="absolute inset-0 bg-slate-900/15" aria-hidden />
                </div>
                <div className="px-2 text-center">
                  <div className="flex items-center justify-center gap-2 mb-1">
                    <h3 className="text-xl font-bold text-slate-900">Healthworker Portal</h3>
                    <div className="flex items-center gap-1 text-[#185699]">
                      <span className="material-symbols-outlined text-base">verified</span>
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed mb-4">
                    Streamlined fundus capture, deep learning evaluation, and seamless patient referral designed for
                    frontline care.
                  </p>
                </div>
              </div>
              <div className="pt-6 px-2 text-center">
                <Link
                  to="/login/healthworker"
                  className="w-full bg-[#185699] hover:bg-[#154c84] text-white font-medium py-2.5 px-4 rounded-full text-center shadow-sm flex items-center justify-center gap-2 transition-all group min-h-[44px]"
                >
                  <span className="text-sm">Open portal</span>
                  <span className="text-base font-semibold transition-transform group-hover:translate-x-1">→</span>
                </Link>
              </div>
            </div>

            {/* Patient Portal */}
            <div className="portal-card bg-white rounded-3xl p-5 border border-slate-200/90 shadow-sm flex flex-col justify-between transition-all duration-300 hover:-translate-y-1.5 hover:shadow-[0_20px_36px_-10px_rgba(15,23,42,0.08)]">
              <div>
                <div className="w-full h-56 rounded-2xl overflow-hidden bg-gradient-to-br from-blue-50 to-slate-100 relative flex items-center justify-center mb-5 border border-slate-100">
                  <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 88 }}>
                    person
                  </span>
                  <div className="absolute inset-0 bg-slate-900/15" aria-hidden />
                </div>
                <div className="px-2 text-center">
                  <div className="flex items-center mb-1 justify-center gap-2">
                    <h3 className="text-xl font-bold text-slate-900">Patient Portal</h3>
                    <div className="flex items-center gap-1 text-slate-400">
                      <span className="material-symbols-outlined text-base">person</span>
                    </div>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed mb-4">
                    View your cataract screening results, download reports, and track specialist referrals.
                  </p>
                </div>
              </div>
              <div className="pt-6 px-2 text-center">
                <Link
                  to="/login/patient"
                  className="w-full bg-[#185699] hover:bg-[#154c84] text-white font-medium py-2.5 px-4 rounded-full text-center shadow-xs flex items-center justify-center gap-2 transition-all group min-h-[44px]"
                >
                  <span className="text-sm">Open portal</span>
                  <span className="text-base font-semibold transition-transform group-hover:translate-x-1">→</span>
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. GLOBAL COMPLIANCE FOOTER */}
      <footer className="w-full border-t border-slate-200 bg-white py-6" id="compliance">
        <div className="max-w-7xl mx-auto px-6 sm:px-8 flex flex-col md:flex-row items-center justify-between gap-4 text-xs text-slate-500">
          <div className="flex items-center justify-center w-full text-center gap-3">
            <span className="font-medium text-slate-600">© 2026 Peeksee . All rights reserved.</span>
            {labels.length > 0 && (
              <span className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-3 py-1">
                {labels.join(' · ')}
              </span>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
