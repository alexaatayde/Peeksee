import { useNavigate } from 'react-router-dom';
import logoUrl from '../assets/peeksee-logo.png';
import { Note } from '../components/admin/ui';
import { useAuth } from '../stores/auth';
import '../styles/admin.css';

/**
 * Shown to a Health Worker whose clinic role (Secretary or Doctor / Specialist)
 * has not been assigned. The server refuses every clinic API call for this
 * account (403 ROLE_NOT_ASSIGNED), so this screen is the whole portal until a
 * SuperAdmin assigns the role; that also signs the account out, and the next
 * sign-in opens the right portal.
 */
export function RoleNotAssigned() {
  const user = useAuth((s) => s.user);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();

  return (
    <div className="app" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <section className="modal" aria-labelledby="rna-h" style={{ boxShadow: '0 24px 60px rgba(11,37,69,.12)' }}>
        <img src={logoUrl} alt="Peeksee" style={{ height: 28, width: 'auto', alignSelf: 'flex-start' }} />
        <div>
          <h1 className="h1" id="rna-h" style={{ fontSize: 26 }}>
            Your clinic role hasn't been assigned yet
          </h1>
          <p className="sub">
            {user?.fullName ? `${user.fullName}, your` : 'Your'} Health Worker account is signed in, but a SuperAdmin still needs
            to assign you as <strong>Secretary</strong> or <strong>Doctor / Specialist</strong> before you can use the clinic portal.
          </p>
        </div>
        <Note tone="blue">Ask your PeekSee SuperAdmin to assign your role. Once they do, sign in again.</Note>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn" type="button" onClick={() => void logout().then(() => navigate('/login'))}>
            Log out
          </button>
        </div>
      </section>
    </div>
  );
}
