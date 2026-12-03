declare global {
  // True in a release: the package build defines it, and esbuild then leaves the test knobs
  // and the stand-in Agents out of the bundle. Unset when Primum runs from source.
  var PRIMUM_RELEASE: true | undefined;
}

export type TestKnob = 'HOLD_MS' | 'SAMPLE_MS' | 'UPDATE_MS' | 'UPDATE_WAIT_MS' | 'VERSION' | 'DOWNLOADS' | 'INSTALLER' | 'USER_PATH_KEY';

// True in a test server: PRIMUM_TEST_MODULES=1, and never in a release. It turns the knobs on
// and registers the stand-in Agents.
export function testing(): boolean {
  return !globalThis.PRIMUM_RELEASE && process.env['PRIMUM_TEST_MODULES'] === '1';
}

// `PRIMUM_TEST_<name>`, which a test sets to shorten a wait or to stand in for the outside.
// It counts only in a test server. PRIMUM_RELEASE is read here too, because esbuild folds no
// constant through the call to testing(), and the name must not stay in a release bundle.
export function testKnob(name: TestKnob): string | undefined {
  return !globalThis.PRIMUM_RELEASE && testing() ? process.env[`PRIMUM_TEST_${name}`] : undefined;
}

// A knob that holds a wait in milliseconds, or `real` when it holds none.
export function testMs(name: TestKnob, real: number): number {
  const test = Number(testKnob(name));
  return Number.isInteger(test) && test > 0 ? test : real;
}
