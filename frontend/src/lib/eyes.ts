/** Clinical eye codes: OD (oculus dexter) is the patient's RIGHT eye,
 *  OS (oculus sinister) is the LEFT eye. Every eye label in the UI comes
 *  from here so the mapping can't drift between screens. */
export type EyeCode = 'od' | 'os';

export const EYE_SIDE: Record<EyeCode, 'Right' | 'Left'> = { od: 'Right', os: 'Left' };

/** "Right Eye" / "Left Eye". */
export function eyeName(eye: EyeCode): string {
  return `${EYE_SIDE[eye]} Eye`;
}
