const { execFileSync } = require('child_process');

/**
 * TypeSafe Jev (System One AI) Centralized Helper for VideoGen Engine
 * Flagship model: jev-latest (jev-1.13.0) via browser-jev CLI
 * Non-generative, fast semantic decisions (~60-70ms), 100% free output tokens.
 */

class JevHelper {
  /**
   * Screen prompt for safety, policy refusal risks, and sensitive keywords before submission.
   */
  static screenPrompt(promptText) {
    if (!promptText || typeof promptText !== 'string') return { safe: true, risk_score: 0 };
    try {
      const cleanPrompt = promptText.replace(/[\r\n\t]+/g, ' ').slice(0, 1000);
      const out = execFileSync('browser-jev', ['screen-prompt', cleanPrompt], {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore']
      });
      return JSON.parse(out.trim());
    } catch (err) {
      return { safe: true, risk_score: 0, error: err.message };
    }
  }

  /**
   * Classify page text / component text into one of several predefined typed states.
   * @param {string} text - Clean text from page or DOM component
   * @param {Record<string, string>} statesMap - Map of state_id -> semantic description
   * @returns {{ choice: string, confidence: number, probabilities: Record<string, number> }}
   */
  static classify(text, statesMap) {
    const keys = Object.keys(statesMap);
    if (!keys.length) return { choice: '', confidence: 0 };
    if (!text || typeof text !== 'string') return { choice: '', confidence: 0 };

    try {
      const cleanText = text.replace(/[\r\n\t]+/g, ' ').slice(0, 800);
      const statesJson = JSON.stringify(statesMap);
      const out = execFileSync('browser-jev', ['classify', '--text', cleanText, '--states', statesJson], {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore']
      });
      return JSON.parse(out.trim());
    } catch (err) {
      return { choice: '', confidence: 0, error: err.message };
    }
  }

  /**
   * Detect obstacles, modals, popups, captchas, rate limits, or confirmation warnings.
   * Safety invariant: CAPTCHA and human-verification gates are always mapped to action "halt"
   * and must never be solved, clicked through, waited out, or bypassed.
   * @param {string} text - Modal or page text
   * @returns {{ has_obstacle: boolean, obstacle_type?: string, action?: string, confidence?: number }}
   */
  static obstacle(text) {
    if (!text || typeof text !== 'string') return { has_obstacle: false };
    try {
      const cleanText = text.replace(/[\r\n\t]+/g, ' ').slice(0, 800);
      const out = execFileSync('browser-jev', ['obstacle', '--text', cleanText], {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore']
      });
      const parsed = JSON.parse(out.trim());
      if (parsed && parsed.has_obstacle) {
        const obsType = String(parsed.obstacle_type || '').toLowerCase();
        if (/(captcha|human|bot|challenge|verification|rate[_ -]?limit|429|credit)/i.test(obsType)) {
          parsed.action = 'halt';
        }
      }
      return parsed;
    } catch (err) {
      return { has_obstacle: false, error: err.message };
    }
  }

  /**
   * Fail-closed circuit-breaker classifier for CAPTCHA, human verification, rate limits,
   * flow-credit-banner exhaustion, and policy refusals.
   *
   * Safety invariant: NEVER recommends solving, clicking through, waiting out, or bypassing
   * any CAPTCHA or human-verification gate; always returns action "halt" with immediate=true.
   *
   * @param {string | { text?: string, domSignals?: { hasCaptchaIframe?: boolean, hasCaptchaElement?: boolean, hasCreditBanner?: boolean, creditBannerText?: string, warnLabel?: string, httpStatus?: number } }} input
   * @param {{ useJev?: boolean, obstacleFn?: (text: string) => any }} [options]
   * @returns {{ triggered: boolean, immediate: boolean, reason: string | null, action: 'halt' | 'count_refusal' | 'none', detail: string, source: 'dom' | 'heuristic' | 'jev' | 'none' }}
   */
  static detectCircuitBreakerSignal(input, options = {}) {
    const isObj = Boolean(input && typeof input === 'object');
    const rawText = isObj ? String(input.text || '') : String(input || '');
    const text = rawText.replace(/[\r\n\t]+/g, ' ').trim();
    const dom = (isObj && input.domSignals && typeof input.domSignals === 'object') ? input.domSignals : {};

    // Ignore passive privacy-policy footer ("Protected by reCAPTCHA...") when scanning page text
    const textWithoutPassiveRecaptchaFooter = text
      .replace(/\bprotected\s+by\s+recaptcha\b/gi, '')
      .replace(/được\s+bảo\s+vệ\s+bởi\s+recaptcha\b/gi, '')
      .trim();

    // 1. Immediate halt: CAPTCHA / anti-bot gate (DOM signals first, then text)
    if (dom.hasCaptchaIframe || dom.hasCaptchaElement) {
      return {
        triggered: true,
        immediate: true,
        reason: 'captcha',
        action: 'halt',
        detail: text || 'Active CAPTCHA / anti-bot challenge detected in DOM',
        source: 'dom'
      };
    }

    const captchaTextRe = /\b(captcha|hcaptcha|turnstile|arkose|funcaptcha|anti[- ]?bot|bot\s+challenge|security\s+challenge|complete\s+(?:the\s+)?(?:captcha|challenge)|solve\s+(?:the\s+)?(?:captcha|puzzle)|i['’]?m\s+not\s+a\s+robot|i\s+am\s+not\s+a\s+robot|select\s+all\s+(?:images|squares)\s+with)\b|tôi\s+không\s+phải\s+là\s+người\s+máy|xác\s+thực\s+captcha|chọn\s+tất\s+cả\s+hình\s+ảnh/i;
    const activeRecaptchaRe = /\brecaptcha\b/i;
    if (textWithoutPassiveRecaptchaFooter && (
      captchaTextRe.test(textWithoutPassiveRecaptchaFooter) ||
      activeRecaptchaRe.test(textWithoutPassiveRecaptchaFooter)
    )) {
      return {
        triggered: true,
        immediate: true,
        reason: 'captcha',
        action: 'halt',
        detail: text.slice(0, 240),
        source: 'heuristic'
      };
    }

    // 2. Immediate halt: Human-verification prompt
    const humanVerifyRe = /\b(verify\s+(?:that\s+)?you(?:'re|\s+are)\s+human|human\s+verification|confirm\s+you(?:'re|\s+are)\s+human|prove\s+you(?:'re|\s+are)\s+human|are\s+you\s+a\s+robot|verify\s+your\s+identity|unusual\s+traffic\s+from\s+your|detected\s+unusual\s+traffic|checking\s+your\s+browser\s+before\s+accessing)\b|\bjust\s+a\s+moment(?:\.\.\.|…)|xác\s+minh\s+bạn\s+là\s+(?:con\s+)?người|xác\s+nhận\s+bạn\s+là\s+(?:con\s+)?người|bạn\s+có\s+phải\s+là\s+người\s+máy|xác\s+minh\s+danh\s+tính|lưu\s+lượng\s+truy\s+cập\s+bất\s+thường/i;
    if (text && humanVerifyRe.test(text)) {
      return {
        triggered: true,
        immediate: true,
        reason: 'human_verification',
        action: 'halt',
        detail: text.slice(0, 240),
        source: 'heuristic'
      };
    }

    // 3. Immediate halt: flow-credit-banner / credit exhaustion
    const creditBannerText = String(dom.creditBannerText || '').replace(/[\r\n\t]+/g, ' ').trim();
    const warnLabel = String(dom.warnLabel || '').replace(/[\r\n\t]+/g, ' ').trim();
    const warnLower = warnLabel.toLowerCase();
    const warnCreditHit = Boolean(warnLabel && (warnLower.includes('tín dụng') || warnLower.includes('credit')));
    const creditTextRe = /flow-credit-banner|\b(out\s+of\s+credits|not\s+enough\s+credits|insufficient\s+credits|no\s+credits\s+remaining|0\s+credits\s+remaining|credit\s+limit\s+reached)\b|hết\s+tín\s+dụng|không\s+đủ\s+tín\s+dụng|đã\s+dùng\s+hết\s+tín\s+dụng/i;
    if (dom.hasCreditBanner || creditBannerText.length > 0 || warnCreditHit) {
      const detail = creditBannerText || warnLabel || text || 'flow-credit-banner active';
      return {
        triggered: true,
        immediate: true,
        reason: 'flow_credit_banner',
        action: 'halt',
        detail: detail.slice(0, 240),
        source: 'dom'
      };
    }
    if (text && creditTextRe.test(text)) {
      return {
        triggered: true,
        immediate: true,
        reason: 'flow_credit_banner',
        action: 'halt',
        detail: text.slice(0, 240),
        source: 'heuristic'
      };
    }

    // 4. Immediate halt: Rate limit / HTTP 429 / quota-throttle
    if (Number(dom.httpStatus) === 429) {
      return {
        triggered: true,
        immediate: true,
        reason: 'rate_limit',
        action: 'halt',
        detail: text || 'HTTP 429 Too Many Requests',
        source: 'dom'
      };
    }
    const rateLimitRe = /\b(rate[- ]?limit(?:ed|ing)?|too\s+many\s+requests|http\s*429|status\s*429|error\s*429|quota[- ]?throttl(?:e|ed|ing)|request\s+limit\s+reached|rate\s+quota\s+exceeded|temporarily\s+throttled|slow\s+down.*requests)\b|quá\s+nhiều\s+yêu\s+cầu|giới\s+hạn\s+tốc\s+độ|giới\s+hạn\s+yêu\s+cầu|vượt\s+quá\s+giới\s+hạn/i;
    if (text && rateLimitRe.test(text)) {
      return {
        triggered: true,
        immediate: true,
        reason: 'rate_limit',
        action: 'halt',
        detail: text.slice(0, 240),
        source: 'heuristic'
      };
    }

    // 5. Counted refusal: Policy refusal / content safety violation
    const lowerText = text.toLowerCase();
    const isUpscaleToast = lowerText.includes('đang tăng') || lowerText.includes('độ phân giải') || lowerText.includes('upscaling') || lowerText.includes('quá trình này có thể mất');
    const policyRefusalRe = /\b(policy\s+violation|violates?\s+(?:our\s+)?(?:safety\s+|content\s+|usage\s+)?polic(?:y|ies)|community\s+guidelines|safety\s+guidelines|content\s+policy|prompt\s+(?:was\s+)?(?:refused|blocked|rejected)|against\s+our\s+policies|unsafe\s+content|cannot\s+generate\s+this|unable\s+to\s+generate\s+due\s+to\s+policy)\b|vi\s+phạm\s+chính\s+sách|từ\s+chối\s+câu\s+lệnh|không\s+tuân\s+thủ\s+chính\s+sách|vi\s+phạm\s+nguyên\s+tắc\s+cộng\s+đồng|bị\s+chặn\s+do\s+chính\s+sách/i;
    if (text && !isUpscaleToast && policyRefusalRe.test(text)) {
      return {
        triggered: true,
        immediate: false,
        reason: 'policy_refusal',
        action: 'count_refusal',
        detail: text.slice(0, 240),
        source: 'heuristic'
      };
    }

    // 6. Optional TypeSafe Jev semantic obstacle classification fallback
    if (textWithoutPassiveRecaptchaFooter && !isUpscaleToast && options.useJev !== false) {
      const obstacleFn = typeof options.obstacleFn === 'function' ? options.obstacleFn : JevHelper.obstacle;
      let obs = null;
      try {
        obs = obstacleFn(textWithoutPassiveRecaptchaFooter);
      } catch {
        obs = null;
      }
      if (obs && obs.has_obstacle) {
        const obsType = String(obs.obstacle_type || '').trim().toLowerCase();
        if (/(captcha|bot[_ -]?check|anti[_ -]?bot|security[_ -]?challenge)/i.test(obsType)) {
          return {
            triggered: true,
            immediate: true,
            reason: 'captcha',
            action: 'halt',
            detail: text.slice(0, 240),
            source: 'jev'
          };
        }
        if (/(human|verify[_ -]?human|identity[_ -]?check)/i.test(obsType)) {
          return {
            triggered: true,
            immediate: true,
            reason: 'human_verification',
            action: 'halt',
            detail: text.slice(0, 240),
            source: 'jev'
          };
        }
        if (/(rate[_ -]?limit|429|too[_ -]?many|throttl)/i.test(obsType)) {
          return {
            triggered: true,
            immediate: true,
            reason: 'rate_limit',
            action: 'halt',
            detail: text.slice(0, 240),
            source: 'jev'
          };
        }
        if (/(credit|flow[_ -]?credit[_ -]?banner|quota[_ -]?exhausted)/i.test(obsType)) {
          return {
            triggered: true,
            immediate: true,
            reason: 'flow_credit_banner',
            action: 'halt',
            detail: text.slice(0, 240),
            source: 'jev'
          };
        }
        if (/(policy|refusal|safety|guidelines)/i.test(obsType)) {
          return {
            triggered: true,
            immediate: false,
            reason: 'policy_refusal',
            action: 'count_refusal',
            detail: text.slice(0, 240),
            source: 'jev'
          };
        }
      }
    }

    return {
      triggered: false,
      immediate: false,
      reason: null,
      action: 'none',
      detail: '',
      source: 'none'
    };
  }

  /**
   * Verify if an expected condition is satisfied by the current text.
   * @param {string} text - Page text
   * @param {string} expected - Expected outcome description
   * @returns {{ verified: boolean, confidence: number, has_error: boolean }}
   */
  static verify(text, expected) {
    if (!text) return { verified: false, confidence: 0 };
    try {
      const cleanText = text.replace(/[\r\n\t]+/g, ' ').slice(0, 800);
      const out = execFileSync('browser-jev', ['verify', '--text', cleanText, '--expected', String(expected)], {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore']
      });
      return JSON.parse(out.trim());
    } catch (err) {
      return { verified: false, confidence: 0, error: err.message };
    }
  }

  /**
   * Select best matching UI element by intent.
   * @param {Array<{ id?: string, text?: string, tag?: string, role?: string }>} elements
   * @param {string} intent - Desired target action or element
   */
  static select(elements, intent) {
    if (!elements || !elements.length) return null;
    try {
      const elJson = JSON.stringify(elements.slice(0, 20));
      const out = execFileSync('browser-jev', ['select', '--elements', elJson, '--intent', String(intent)], {
        encoding: 'utf8',
        timeout: 6000,
        stdio: ['pipe', 'pipe', 'ignore']
      });
      return JSON.parse(out.trim());
    } catch (err) {
      return null;
    }
  }
}

module.exports = JevHelper;
