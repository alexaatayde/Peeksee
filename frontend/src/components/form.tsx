import { forwardRef, useState, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';

/** Stitch auth-style floating-label pill input. */
interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  requiredMark?: boolean;
  error?: string;
  id: string;
}

export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field(
  { label, requiredMark = true, error, id, className = '', ...rest },
  ref,
) {
  return (
    <div className="relative">
      <label
        htmlFor={id}
        className="absolute -top-2.5 left-3.5 bg-white px-1.5 text-xs font-medium text-slate-700 z-10"
      >
        {label} {requiredMark && <span className="text-rose-500 font-semibold">*</span>}
      </label>
      <input
        id={id}
        ref={ref}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className={`w-full px-4 bg-transparent border text-sm text-slate-800 placeholder-slate-400 focus:outline-none focus:border-[#185699] focus:ring-1 focus:ring-[#185699] transition-all font-medium rounded-full py-2.5 min-h-[44px] ${
          error ? 'border-rose-400' : 'border-slate-300'
        } ${className}`}
        {...rest}
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 pl-4 text-xs font-medium text-rose-600">
          {error}
        </p>
      )}
    </div>
  );
});

/** Password field with the Stitch visibility toggle. */
export function PasswordField(props: FieldProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Field {...props} type={visible ? 'text' : 'password'} className="pr-12" />
      {/* Pinned to the 44px input row (not the wrapper) so it stays centred when an error line shows below */}
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        className="absolute right-1.5 top-0 h-[44px] w-10 rounded-full text-slate-400 hover:text-slate-600 flex items-center justify-center transition-colors"
      >
        <span className="material-symbols-outlined text-[18px]" aria-hidden>
          {visible ? 'visibility_off' : 'visibility'}
        </span>
      </button>
    </div>
  );
}

/** Stitch auth-style floating-label select. */
interface SelectFieldProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label: string;
  requiredMark?: boolean;
  error?: string;
  id: string;
  children: ReactNode;
}

export function SelectField({ label, requiredMark = true, error, id, className = '', children, ...rest }: SelectFieldProps) {
  return (
    <div className="relative">
      <label htmlFor={id} className="absolute -top-2.5 left-3.5 bg-white px-1.5 text-[11px] font-semibold text-slate-700 z-10">
        {label} {requiredMark && <span className="text-rose-500 font-bold">*</span>}
      </label>
      <select
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className={`w-full px-4 pr-10 bg-transparent border text-sm text-slate-900 focus:outline-none focus:border-[#185699] focus:ring-1 focus:ring-[#185699] transition-all font-medium rounded-full py-2.5 min-h-[44px] appearance-none cursor-pointer ${
          error ? 'border-rose-400' : 'border-slate-300'
        } ${className}`}
        {...rest}
      >
        {children}
      </select>
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 pl-4 text-xs font-medium text-rose-600">
          {error}
        </p>
      )}
    </div>
  );
}

/** Stitch primary button (auth pages: pill, white text on #185699). */
interface SubmitButtonProps {
  children: ReactNode;
  loading?: boolean;
  disabled?: boolean;
  type?: 'submit' | 'button';
  onClick?: () => void;
}

export function SubmitButton({ children, loading = false, disabled = false, type = 'submit', onClick }: SubmitButtonProps) {
  const isDisabled = disabled || loading;
  return (
    <button
      type={type}
      disabled={isDisabled}
      onClick={onClick}
      className="w-full px-4 bg-[#185699] hover:bg-[#0e437c] disabled:bg-slate-400 disabled:cursor-not-allowed text-white text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 mt-3 transition-colors min-h-[44px] cursor-pointer disabled:cursor-not-allowed"
    >
      {loading ? (
        <span aria-hidden className="inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-white/40 border-t-white" />
      ) : null}
      {/* Flex wrapper so label text and a trailing/leading icon sit centred on one line with a gap */}
      <span className="inline-flex items-center justify-center gap-2 leading-none">{children}</span>
    </button>
  );
}
