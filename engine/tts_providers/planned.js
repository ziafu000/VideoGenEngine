'use strict';

/**
 * engine/tts_providers/planned.js: Metadata-Only Descriptors for Upcoming PR-3 TTS
 * Engines (omnivoice, qwen3-tts, kokoro) and Built-In Silent-Cinema Mode ("none").
 *
 * Keeps a single source of truth inside engine/tts_providers/ consumed by
 * engine/capabilities.js, engine/plan.js, and engine/storyboard_validator.js.
 */

const PLANNED_TTS_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'omnivoice',
    aliases: [],
    name: 'OmniVoice (600+ Languages)',
    mode: 'local-gpu',
    hardware: 'CUDA >=6 GB VRAM',
    languages: ['multi'],
    license: 'Apache-2.0',
    recommended: 'planned_multilingual',
    implemented: false,
    requiresBridge: false,
    import_name: 'omnivoice',
    alt_import_names: [],
    missing_package: 'omnivoice',
    python_env_key: 'OMNIVOICE_PYTHON',
    requirements_file: 'requirements/omnivoice.txt',
    default_model: null,
    default_backend: 'auto',
    capabilities: { tts: true, voice_cloning: true, paralinguistic_tags: false, batch: true, onnx_cpu: false },
    setup_hint: 'Upcoming opt-in adapter (not yet runnable; deps reserved in requirements/omnivoice.txt, OMNIVOICE_PYTHON).',
    fix_command: 'Switch voice.provider to "chatterbox", "vieneu", or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts chatterbox, --tts vieneu, --tts f5-tts, or --tts none'
  }),
  Object.freeze({
    id: 'qwen3-tts',
    aliases: [],
    name: 'Qwen3-TTS (Voice Design)',
    mode: 'local-gpu',
    hardware: 'CUDA >=8 GB VRAM',
    languages: ['multi'],
    license: 'Apache-2.0',
    recommended: 'planned_voice_design',
    implemented: false,
    requiresBridge: false,
    import_name: 'qwen_tts',
    alt_import_names: [],
    missing_package: 'qwen-tts',
    python_env_key: 'QWEN3_TTS_PYTHON',
    requirements_file: 'requirements/qwen3-tts.txt',
    default_model: null,
    default_backend: 'auto',
    capabilities: { tts: true, voice_cloning: true, paralinguistic_tags: false, batch: true, onnx_cpu: false },
    setup_hint: 'Upcoming opt-in adapter (not yet runnable; deps reserved in requirements/qwen3-tts.txt, QWEN3_TTS_PYTHON).',
    fix_command: 'Switch voice.provider to "chatterbox", "vieneu", or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts chatterbox, --tts vieneu, --tts f5-tts, or --tts none'
  }),
  Object.freeze({
    id: 'kokoro',
    aliases: [],
    name: 'Kokoro-82M (Lightweight CPU/GPU)',
    mode: 'local-cpu',
    hardware: 'CPU-friendly (optional CUDA)',
    languages: ['en', 'multi'],
    license: 'Apache-2.0',
    recommended: 'planned_cpu_lightweight',
    implemented: false,
    requiresBridge: false,
    import_name: 'kokoro',
    alt_import_names: [],
    missing_package: 'kokoro',
    python_env_key: 'KOKORO_PYTHON',
    requirements_file: 'requirements/kokoro.txt',
    default_model: null,
    default_backend: 'auto',
    capabilities: { tts: true, voice_cloning: false, paralinguistic_tags: false, batch: true, onnx_cpu: true },
    setup_hint: 'Upcoming native CPU adapter (not yet runnable; runtime currently aliases to f5-tts; deps reserved in requirements/kokoro.txt).',
    fix_command: 'Switch voice.provider to "chatterbox", "vieneu", or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts chatterbox, --tts vieneu, --tts f5-tts, or --tts none'
  })
]);

const NONE_TTS_PROVIDER = Object.freeze({
  id: 'none',
  aliases: [],
  name: 'Silent-Cinema (No TTS)',
  mode: 'offline',
  hardware: 'CPU only',
  languages: ['multi'],
  license: 'MIT (Built-in)',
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
  capabilities: { tts: false, voice_cloning: false, paralinguistic_tags: false, batch: false, onnx_cpu: false },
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
