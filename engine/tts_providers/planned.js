'use strict';

/**
 * engine/tts_providers/planned.js: Built-In Silent-Cinema Mode ("none") &
 * Backward-Compatible Empty PLANNED_TTS_PROVIDERS Descriptor Array.
 *
 * All 7 first-class TTS providers (vieneu, chatterbox, omnivoice, qwen3-tts,
 * kokoro, f5-tts, elevenlabs) are implemented under engine/tts_providers/.
 */

const PLANNED_TTS_PROVIDERS = Object.freeze([]);

const NONE_TTS_PROVIDER = Object.freeze({
  id: 'none',
  aliases: [],
  name: 'Silent-Cinema (No TTS)',
  mode: 'offline',
  hardware: 'CPU only',
  languages: ['multi'],
  license: 'Apache-2.0 (Built-in)',
  recommended: 'smoke_test',
  implemented: true,
  requiresBridge: false,
  import_name: null,
  alt_import_names: [],
  missing_package: null,
  python_env_key: null,
  requirements_file: null,
  default_model: null,
  default_backend: 'none',
  capabilities: { tts: false, voice_cloning: false, voice_design: false, paralinguistic_tags: false, batch: false, onnx_cpu: false },
  setup_hint: 'Set "tts": false or "mode": "cinema_silent".',
  fix_command: null,
  fallback_suggestion: null,
  async synthesizeStoryboard() {
    console.log('[-] TTS provider set to "none" (silent-cinema) -> Skipping voice synthesis.');
    return null;
  }
});

module.exports = {
  PLANNED_TTS_PROVIDERS,
  NONE_TTS_PROVIDER
};
