const assert = require('assert');
const cdp = require('../engine/cdp');
const tts = require('../engine/tts');

console.log('=== RUNNING AXI HELPERS TEST SUITE ===\n');

// Test 1: CDP captureDiagnosticScreenshot export
console.log('Test 1: CDP diagnostic screenshot function...');
assert.strictEqual(typeof cdp.captureDiagnosticScreenshot, 'function', 'captureDiagnosticScreenshot must be exported');
console.log('  [PASS] cdp.captureDiagnosticScreenshot is exported.');

// Test 2: TTS preflightElevenLabsQuota export and behavior
console.log('\nTest 2: TTS preflightElevenLabsQuota...');
assert.strictEqual(typeof tts.preflightElevenLabsQuota, 'function', 'preflightElevenLabsQuota must be exported');

const quotaResult = tts.preflightElevenLabsQuota([
  { shotId: 'shot_01', text: 'First shot voiceover' },
  { shotId: 'shot_02', text: 'Second shot voiceover' }
]);
assert.ok(quotaResult, 'Quota preflight must return result object');
assert.strictEqual(quotaResult.ok, true, 'Quota preflight must return ok');
assert.strictEqual(quotaResult.totalChars, 'First shot voiceover'.length + 'Second shot voiceover'.length);
console.log('  [PASS] preflightElevenLabsQuota calculates character count and handles quota audit gracefully.');

console.log('\n=== ALL AXI HELPERS TESTS PASSED ===\n');
