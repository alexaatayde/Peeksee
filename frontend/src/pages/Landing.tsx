import { Link } from 'react-router-dom';
import { SITE_CONTAINER as container, SiteHeader } from '../components/SiteHeader';
import heroEye from '../assets/hero-eye.jpg';
import eyeSquare from '../assets/eye-square.webp';

/** Stitch landing page: hero + portal selection. Public. */
export function Landing() {
  return (
    // overflow-x-clip (not -hidden): hidden would turn this wrapper into a scroll container and stop the
    // sticky header from pinning to the viewport.
    <div className="bg-[#f8fafc] text-slate-800 antialiased relative min-h-screen flex flex-col justify-between overflow-x-clip">
      {/* Ambient Medical-Tech Background Glow (decorative) */}
      <div className="fixed inset-0 pointer-events-none -z-10 overflow-hidden" aria-hidden>
        <div className="absolute -top-32 left-1/3 w-[680px] h-[400px] bg-gradient-to-b from-sky-100/50 via-blue-50/30 to-transparent blur-3xl rounded-full" />
        <div className="absolute top-1/2 -right-24 w-[420px] h-[360px] bg-sky-100/30 blur-3xl rounded-full" />
        <div className="absolute bottom-10 left-10 w-[380px] h-[300px] bg-blue-50/40 blur-3xl rounded-full" />
      </div>

      {/* 1. TOP NAVIGATION / HEADER */}
      <SiteHeader>
        {/* Text 1.3× the previous 12px; outline → solid #185699 with white text/icon on hover */}
        <a
          className="inline-flex items-center gap-1.5 border border-[#185699] hover:bg-[#185699] text-[#185699] hover:text-white text-[15.6px] font-semibold py-2.5 px-[18px] rounded-full shadow-sm hover:shadow-md transition-all duration-200 active:scale-95 group min-h-[44px] whitespace-nowrap"
          href="#portals"
        >
          <span className="">Access Portals</span>
          {/* Arrow hidden under 380px, where it can't fit beside the 1.5× logo */}
          <svg className="hidden min-[380px]:block w-[18px] h-[18px] transition-transform group-hover:translate-x-0.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
            <path d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </a>
      </SiteHeader>

      {/* 2. HERO SECTION */}
      <section className={`${container} pt-10 md:pt-14 pb-14 md:pb-20 lg:pb-24`}>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-14 items-center">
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
              {/* Sized to the photo's native 1042×1600 ratio so it shows at 1× with no cropping */}
              <div className="relative w-full aspect-[1042/1600] rounded-2xl overflow-hidden bg-slate-100 flex items-center justify-center">
                {/* Clinical hero photo: a close-up of an eye */}
                <img
                  src={heroEye}
                  alt="Close-up of an eye during cataract screening"
                  className="absolute inset-0 w-full h-full object-cover"
                />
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
                {/* Native 969×666 ratio when stacked; beside the hero photo it fills the column height */}
                <div className="w-full aspect-[969/666] sm:aspect-auto sm:flex-1 sm:min-h-[220px] rounded-2xl overflow-hidden bg-slate-100 relative flex items-center justify-center">
                  {/* Small square: a closer eye detail shot */}
                  <img
                    src={eyeSquare}
                    alt="Close-up detail of an eye"
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. PORTAL CARDS */}
      {/* mt (on top of the hero's pb) sets the hero→portals separation: 136 / 192 / 240px total.
          md+ padding makes the band ~1.5× its previous height (565→845px at 1024, 526→806px at 1366). Top and
          bottom padding are equal (98 / 220px) so the content sits at the band's vertical centre; the totals
          (196 / 440px) are unchanged, so the band keeps its height. Phones get a smaller bump to avoid a screen of blank band.
          scroll-mt: below md the band stops just under the 70px sticky header; md+ uses a negative margin so a
          #portals jump lands with the heading ~80px below the header instead of on the empty top padding. */}
      <section className="w-full bg-[#edf3f9] border-t border-slate-200/80 py-[98px] md:py-[220px] mt-20 md:mt-28 lg:mt-36 scroll-mt-[69px] md:scroll-mt-[-70px]" id="portals">
        <div className={container}>
          {/* relative -top-*: nudges only the heading + intro upward visually; the box keeps its slot in
              the flow, so the cards, band padding and section height are unaffected. */}
          <div className="relative -top-3 md:-top-5 text-center max-w-2xl mx-auto mb-10 md:mb-12">
            <h2 className="text-2xl sm:text-3xl md:text-4xl font-extrabold text-slate-900 tracking-tight">
              Explore Our Dedicated Portals
            </h2>
            <p className="text-sm md:text-base text-slate-600 mt-3 font-normal leading-relaxed">
              Connecting RHU administrators, frontline health workers, and patients through specialized digital portals.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 lg:gap-8">
            {/* Admin Portal */}
            <div className="portal-card bg-white rounded-3xl p-5 border border-slate-200/90 shadow-sm flex flex-col justify-between transition-all duration-300 hover:-translate-y-1.5 hover:shadow-[0_20px_36px_-10px_rgba(15,23,42,0.08)]">
              <div>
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
        <div className={`${container} flex flex-col md:flex-row items-center justify-between gap-4 text-xs text-slate-500`}>
          <div className="flex items-center justify-center w-full text-center gap-3">
            <span className="font-medium text-slate-600">© 2026 Peeksee . All rights reserved.</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
