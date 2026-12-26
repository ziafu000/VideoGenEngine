'use strict';

/**
 * engine/tts.js: Multi-Engine TTS Coordinator (Backward-Compatible Facade).
 *
 * Delegates all TTS provider registration, routing (`vieneu`, `chatterbox`, `omnivoice`,
 * `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `auto`, custom `registerTtsProvider()`),
 * caching, and structured missing-dependency errors to the modular `engine/tts_providers/`
 * registry while preserving 100% of legacy exports and call signatures.
 */

const ttsProviders = require('./tts_providers');
const helpers = require('./tts_providers/helpers');
const vieneuProvider = require('./tts_providers/vieneu');
const chatterboxProvider = require('./tts_providers/chatterbox');
const omnivoiceProvider = require('./tts_providers/omnivoice');
const qwen3TtsProvider = require('./tts_providers/qwen3_tts');
const kokoroProvider = require('./tts_providers/kokoro');
const f5Provider = require('./tts_providers/f5');
const elevenlabsProvider = require('./tts_providers/elevenlabs');

async function generateAllVoices(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  return await ttsProviders.synthesizeStoryboard(storyboardData, targetShotIds, sbPath, options);
}

module.exports = {
  // Modular TTS Provider Registry exports
  registerTtsProvider: ttsProviders.registerTtsProvider,
  unregisterTtsProvider: ttsProviders.unregisterTtsProvider,
  getTtsProvider: ttsProviders.getTtsProvider,
  listTtsProviders: ttsProviders.listTtsProviders,
  resolveTtsProvider: ttsProviders.resolveTtsProvider,
  resolveTtsProviderDetail: ttsProviders.resolveTtsProviderDetail,
  ttsProviderRequiresBridge: ttsProviders.ttsProviderRequiresBridge,
  buildMissingTtsDepError: ttsProviders.buildMissingTtsDepError,
  isTtsMissingDepError: ttsProviders.isTtsMissingDepError,

  // Synthesis entrypoints
  generateAllVoices,
  generateAllVoicesVieNeu: vieneuProvider.generateAllVoicesVieNeu,
  generateAllVoicesChatterbox: chatterboxProvider.generateAllVoicesChatterbox,
  generateAllVoicesOmniVoice: omnivoiceProvider.generateAllVoicesOmniVoice,
  generateAllVoicesQwen3Tts: qwen3TtsProvider.generateAllVoicesQwen3Tts,
  generateAllVoicesKokoro: kokoroProvider.generateAllVoicesKokoro,
  generateAllVoicesF5: f5Provider.generateAllVoicesF5,
  generateAllVoicesElevenLabs: elevenlabsProvider.generateAllVoicesElevenLabs,

  // Shared helpers (backward-compatible exports)
  cleanDialogueText: helpers.cleanDialogueText,
  computeRefAudioFingerprint: helpers.computeRefAudioFingerprint,
  computeTtsShotHash: helpers.computeTtsShotHash,
  shouldSkipCachedTts: helpers.shouldSkipCachedTts,
  assertUniqueAudioHashes: helpers.assertUniqueAudioHashes,
  getShotVoiceoverText: helpers.getShotVoiceoverText,
  isContinuationSubCut: helpers.isContinuationSubCut,
  isNonSpokenMarker: helpers.isNonSpokenMarker,
  buildMasterClauseAudio: helpers.buildMasterClauseAudio,

  // ElevenLabs legacy exports
  getElevenLabsClient: elevenlabsProvider.getElevenLabsClient,
  handleObstacles: elevenlabsProvider.handleObstacles,
  normalizeElevenLabsHistoryText: elevenlabsProvider.normalizeElevenLabsHistoryText,
  matchElevenLabsHistoryItem: elevenlabsProvider.matchElevenLabsHistoryItem,
  generateClip: elevenlabsProvider.generateClip,
  resolveElevenLabsProfile: elevenlabsProvider.resolveElevenLabsProfile,
  preflightElevenLabsQuota: elevenlabsProvider.preflightElevenLabsQuota,
  DEFAULT_PROFILES: elevenlabsProvider.DEFAULT_PROFILES,

  // F5-TTS legacy default exports
  DEFAULT_F5_REF_AUDIO: f5Provider.DEFAULT_F5_REF_AUDIO,
  DEFAULT_F5_REF_TEXT: f5Provider.DEFAULT_F5_REF_TEXT
};
