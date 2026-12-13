import { useAuth } from '../stores/auth';
import { can, type Capability } from './capabilities';

/** Whether the signed-in account has `capability` (lib/capabilities.ts). UI only: the server re-checks. */
export function useCan(capability: Capability): boolean {
  const user = useAuth((s) => s.user);
  return can(user, capability);
}
