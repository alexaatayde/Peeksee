import { Link } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';

/** Decided flow (no email on the Pi): the user asks an administrator for a
 *  temporary password; SuperAdmin/Admin fulfills it in user management (P4). */
export function ForgotPassword() {
  return (
    <AuthChrome portal="Peeksee">
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card text-center">
          <div className="flex items-center justify-center gap-2 mb-3">
            <img alt="Peeksee Logo" className="w-auto object-contain h-12" src="/logo_peeksee.svg" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1.5">Forgot password?</h1>
          <p className="text-sm text-slate-500 leading-relaxed mb-6">
            Password resets are handled by your administrator. Ask the SuperAdmin or an Admin at your facility to issue
            a temporary password for your account.
          </p>
          <Link
            to="/login"
            className="w-full px-4 bg-[#185699] hover:bg-[#0e437c] text-white text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 transition-colors min-h-[44px]"
          >
            <span className="material-symbols-outlined text-[18px]">arrow_back</span>
            <span>Back to Sign In</span>
          </Link>
        </div>
      </div>
    </AuthChrome>
  );
}
