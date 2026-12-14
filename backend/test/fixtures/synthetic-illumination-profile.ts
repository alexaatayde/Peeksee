/**
 * SYNTHETIC TEST FIXTURE — NOT VALIDATED VALUES.
 *
 * These numbers exist only to exercise the enforcement mechanics in tests
 * (ceilings, automatic cutoff, capture timeout). They were not measured, do
 * not come from any electrical or optical-safety validation, and must never
 * be copied into a real ILLUMINATION_SAFETY_PROFILE.
 */
export function syntheticIlluminationProfile() {
  return {
    schemaVersion: 1,
    hardware: { interfacePcbRevision: 'SYNTHETIC-TEST', irLed: 'SYNTHETIC-IR', whiteLed: 'SYNTHETIC-WHITE' },
    electricalValidation: { reportRef: 'SYNTHETIC-TEST-ONLY', date: '2000-01-01', validatedBy: 'test fixture' },
    opticalSafetyValidation: { standard: 'SYNTHETIC-TEST-ONLY', reportRef: 'SYNTHETIC-TEST-ONLY', date: '2000-01-01', validatedBy: 'test fixture' },
    independentHardwareCutoff: { mechanism: 'SYNTHETIC-TEST-ONLY', reportRef: 'SYNTHETIC-TEST-ONLY', date: '2000-01-01', validatedBy: 'test fixture' },
    limits: {
      ir: { maxDutyPct: 50, maxOnMs: 1000 },
      white: { maxDutyPct: 40, maxOnMs: 200 },
    },
  };
}
