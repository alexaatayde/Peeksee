import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../stores/auth';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('auth store', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    useAuth.setState({ user: null, status: 'signedOut', sessionExpired: false });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('login stores the user on success', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ user: { id: 3, email: 'hw@peeksee.local', fullName: 'Jean Grey', role: 'healthworker' } }),
    );
    await useAuth.getState().login('hw@peeksee.local', 'secret-123');
    expect(useAuth.getState().status).toBe('signedIn');
    expect(useAuth.getState().user?.fullName).toBe('Jean Grey');
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/login',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
  });

  it('login surfaces API error messages and stays signed out', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ error: { code: 'PENDING_APPROVAL', message: 'Account is pending approval' } }, 403),
    );
    await expect(useAuth.getState().login('x@y.zz', 'password-1')).rejects.toThrow('Account is pending approval');
    expect(useAuth.getState().status).toBe('signedOut');
  });

  it('a 401 from the API marks the session expired and clears the user', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401));
    await useAuth.getState().fetchMe();
    expect(useAuth.getState().status).toBe('signedOut');
    expect(useAuth.getState().sessionExpired).toBe(true);
  });

  it('logout clears the user even if the request fails', async () => {
    useAuth.setState({
      user: { id: 1, email: 'a@b.c', fullName: 'A', phone: null, role: 'admin', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });
    vi.mocked(fetch).mockRejectedValueOnce(new Error('network down'));
    await useAuth.getState().logout();
    expect(useAuth.getState().user).toBeNull();
    expect(useAuth.getState().status).toBe('signedOut');
  });

  it('a stale fetchMe 401 cannot clobber a fresh login (race guard)', async () => {
    // fetchMe starts and hangs…
    let resolveMe: (r: Response) => void = () => undefined;
    vi.mocked(fetch).mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveMe = resolve)),
    );
    const probe = useAuth.getState().fetchMe();

    // …meanwhile the user logs in successfully.
    useAuth.setState({
      user: { id: 3, email: 'hw@x.y', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });

    // The stale probe now resolves with 401 — the session must survive.
    resolveMe(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }), { status: 401 }));
    await probe;
    expect(useAuth.getState().status).toBe('signedIn');
    expect(useAuth.getState().user?.email).toBe('hw@x.y');
  });
});
