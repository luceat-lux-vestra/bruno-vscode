import { describe, expect, it } from 'vitest';
import { anyTestFailed } from './result-status';

describe('runner failure classification', () => {
  it.each(['testResults', 'assertionResults', 'preRequestTestResults', 'postResponseTestResults'])(
    'retains recorded %s failures after cancellation',
    (key) => {
      expect(anyTestFailed({ status: 'cancelled', [key]: [{ status: 'fail' }] })).toBe(true);
      expect(anyTestFailed({ status: 'cancelled', [key]: [{ status: 'pass' }] })).toBe(false);
    }
  );

  it('retains completed failures and request errors without treating an empty cancellation as failed', () => {
    expect(anyTestFailed({ status: 'completed', assertionResults: [{ status: 'fail' }] })).toBe(true);
    expect(anyTestFailed({ status: 'error' })).toBe(true);
    expect(anyTestFailed({ status: 'cancelled' })).toBe(false);
    expect(anyTestFailed({ status: 'completed', testResults: [{ status: 'pass' }] })).toBe(false);
  });
});
