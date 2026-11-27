/** @type {import('tailwindcss').Config} */
// Design tokens extracted from the Stitch pages (docs/stitch-inventory.md §2).
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Accessibility pass (Increment 4): the muted slate steps were nudged
        // darker so secondary text/icons meet WCAG AA contrast on the light
        // surfaces — same hierarchy, same hue, just legible.
        slate: {
          300: '#9fb0c4',
          400: '#5f6f87',
          500: '#56657d',
        },
        brand: {
          50: '#F0F7FF',
          100: '#E0EFFF',
          200: '#d4e7f8',
          500: '#0284C7',
          600: '#0369A1',
          700: '#075985',
        },
        primary: {
          DEFAULT: '#185699',
          hover: '#154C84',
          dark: '#0e437c',
        },
        canvas: '#EDF3F9',
        // Patient portal tokens (styles/patient-tokens.css). Only `pk-*` classes
        // use them, so the admin screens are unaffected.
        pk: {
          ink: 'var(--pk-ink)',
          text2: 'var(--pk-text-2)',
          nav: 'var(--pk-text-nav)',
          muted: 'var(--pk-muted)',
          'muted-large': 'var(--pk-muted-large)',
          disabled: 'var(--pk-disabled)',
          bg: 'var(--pk-bg)',
          surface: 'var(--pk-surface)',
          card: 'var(--pk-card)',
          fill: 'var(--pk-fill)',
          track: 'var(--pk-track)',
          hover: 'var(--pk-hover)',
          tint: 'var(--pk-tint)',
          'hero-from': 'var(--pk-hero-from)',
          'hero-to': 'var(--pk-hero-to)',
          'border-panel': 'var(--pk-border-panel)',
          border: 'var(--pk-border)',
          'border-ctrl': 'var(--pk-border-ctrl)',
          'border-active': 'var(--pk-border-active)',
          'border-input': 'var(--pk-border-input)',
          'border-hover': 'var(--pk-border-hover)',
          navy: 'var(--pk-navy)',
          link: 'var(--pk-link)',
          accent: 'var(--pk-accent)',
          'accent-from': 'var(--pk-accent-from)',
          'accent-icon': 'var(--pk-accent-icon)',
          peach: 'var(--pk-peach)',
          'peach-border': 'var(--pk-peach-border)',
          'success-bg': 'var(--pk-success-bg)',
          'success-fg': 'var(--pk-success-fg)',
        },
        surface: {
          base: '#F4F6F9',
          card: '#FFFFFF',
          border: '#E8ECF2',
        },
      },
      borderRadius: {
        'pk-panel': 'var(--pk-r-panel)',
        'pk-modal': 'var(--pk-r-modal)',
        'pk-card': 'var(--pk-r-card)',
        'pk-row': 'var(--pk-r-row)',
        'pk-input': 'var(--pk-r-input)',
      },
      maxWidth: {
        'pk-page': 'var(--pk-page-max)',
      },
      boxShadow: {
        'pk-menu': 'var(--pk-shadow-menu)',
        'pk-modal': 'var(--pk-shadow-modal)',
        'pk-cta': 'var(--pk-shadow-cta)',
        'soft-clay': '6px 6px 14px rgba(166, 180, 200, 0.25), -6px -6px 14px rgba(255, 255, 255, 0.85)',
        'soft-card': '0 8px 24px -4px rgba(27, 46, 94, 0.06), 0 2px 6px -1px rgba(27, 46, 94, 0.04)',
        'soft-hover': '0 12px 28px -4px rgba(27, 46, 94, 0.1), 0 4px 10px -2px rgba(27, 46, 94, 0.06)',
        // Floating panels (dropdowns/popovers): wide, low-opacity navy diffusion plus a tight contact shadow.
        'soft-popover': '0 18px 40px -8px rgba(27, 46, 94, 0.18), 0 4px 12px -2px rgba(27, 46, 94, 0.08)',
        'inset-tactile': 'inset 2px 2px 5px rgba(166, 180, 200, 0.25), inset -2px -2px 5px rgba(255, 255, 255, 0.9)',
        'tactile-card': '0 4px 24px -2px rgba(11, 28, 48, 0.07), 0 2px 8px -1px rgba(11, 28, 48, 0.03)',
      },
      fontFamily: {
        // Patient portal (docs/peeksee-ui-handoff): Inter via the --pk-font token.
        pk: ['var(--pk-font)'],
        sans: ['"Plus Jakarta Sans"', 'Inter', '-apple-system', 'BlinkMacSystemFont', 'sans-serif'],
        inter: ['Inter', '"Plus Jakarta Sans"', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
