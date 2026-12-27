'use strict';

/**
 * engine/refsheet.js: 0-Dependency FFmpeg Multi-Reference Contact Sheet Builder.
 *
 * Composes 2 to 9 reference images (character sheets, location plates, props) into a
 * clean, text-free high-resolution contact sheet (1920x1080 for 16:9, 1080x1920 for 9:16)
 * on neutral #808080 gray using native FFmpeg scale/pad/xstack, and emits a deterministic
 * JSON slot coordinate map + ready-to-paste prompt_binding_snippet for single-first-frame
 * and multi-reference video generation models.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const lifecycle = require('./lifecycle');
const capabilities = require('./capabilities');

const MIN_IMAGES = 2;
const MAX_IMAGES = 9;
const NEUTRAL_BG_HEX = '#808080';
const PATH_TRAVERSAL_SEGMENT_REGEX = /(?:^|[\\/])\.\.(?:$|[\\/])/;

const ASPECT_PRESETS = Object.freeze({
  '16:9': Object.freeze({ width: 1920, height: 1080 }),
  '9:16': Object.freeze({ width: 1080, height: 1920 })
});

const GRID_LAYOUTS = Object.freeze({
  '16:9': Object.freeze({
    2: Object.freeze({ rows: 1, cols: 2 }),
    3: Object.freeze({ rows: 1, cols: 3 }),
    4: Object.freeze({ rows: 2, cols: 2 }),
    5: Object.freeze({ rows: 2, cols: 3 }),
    6: Object.freeze({ rows: 2, cols: 3 }),
    7: Object.freeze({ rows: 3, cols: 3 }),
    8: Object.freeze({ rows: 3, cols: 3 }),
    9: Object.freeze({ rows: 3, cols: 3 })
  }),
  '9:16': Object.freeze({
    2: Object.freeze({ rows: 2, cols: 1 }),
    3: Object.freeze({ rows: 3, cols: 1 }),
    4: Object.freeze({ rows: 2, cols: 2 }),
    5: Object.freeze({ rows: 3, cols: 2 }),
    6: Object.freeze({ rows: 3, cols: 2 }),
    7: Object.freeze({ rows: 3, cols: 3 }),
    8: Object.freeze({ rows: 3, cols: 3 }),
    9: Object.freeze({ rows: 3, cols: 3 })
  })
});

function createRefsheetError(code, message, { fixHint = null, nextStep = null } = {}) {
  const err = new Error(message);
  err.code = code;
  err.fix_hint = fixHint;
  err.next_step = nextStep || './videogen refsheet <img1> <img2> --aspect 16:9 --json';
  return err;
}

function hasUnsafePathTraversal(rawPath) {
  if (typeof rawPath !== 'string') return true;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return true;
  if (trimmed === '..' || PATH_TRAVERSAL_SEGMENT_REGEX.test(trimmed)) return true;
  return false;
}

/**
 * Parse a comma-separated list of image paths or labels cleanly.
 * @param {string|string[]|null|undefined} raw
 * @param {{ preserveEmpty?: boolean }} [options]
 * @returns {string[]}
 */
function parseCsvList(raw, { preserveEmpty = false } = {}) {
  let items;
  if (Array.isArray(raw)) {
    items = raw.map(item => String(item === null || item === undefined ? '' : item).trim());
  } else if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    items = raw.split(',').map(item => item.trim());
  } else {
    return [];
  }
  return preserveEmpty ? items : items.filter(Boolean);
}

/**
 * Format a path for structured output: return a workspace-relative POSIX path when inside
 * workspaceDir (usable directly by callers and Zero-Leak safe), falling back to home-path
 * masking only for paths outside workspaceDir.
 * @param {string} targetPath
 * @param {string} [workspaceDir]
 * @returns {string}
 */
function formatDisplayPath(targetPath, workspaceDir = config.WORKSPACE_DIR) {
  const resolvedTarget = path.resolve(String(targetPath || ''));
  const resolvedWs = path.resolve(String(workspaceDir || config.WORKSPACE_DIR));
  const rel = path.relative(resolvedWs, resolvedTarget).replace(/\\/g, '/');
  if (rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)) {
    return rel;
  }
  return capabilities.maskPathValue(resolvedTarget);
}

/**
 * Resolve deterministic grid dimensions and per-cell size for a given image count and aspect ratio.
 * @param {number} count
 * @param {string} [aspect='16:9']
 * @returns {{ aspect: string, width: number, height: number, rows: number, cols: number, cellWidth: number, cellHeight: number }}
 */
function computeGridLayout(count, aspect = '16:9') {
  const normAspect = String(aspect || '16:9').trim();
  const preset = ASPECT_PRESETS[normAspect];
  if (!preset) {
    throw createRefsheetError(
      'REFSHEET_INVALID_ASPECT',
      `Unsupported --aspect "${aspect}". Supported aspects: 16:9, 9:16.`,
      { fixHint: 'Pass --aspect 16:9 (default, 1920x1080) or --aspect 9:16 (1080x1920).' }
    );
  }

  if (!Number.isInteger(count) || count < MIN_IMAGES || count > MAX_IMAGES) {
    throw createRefsheetError(
      'REFSHEET_INVALID_COUNT',
      `Expected between ${MIN_IMAGES} and ${MAX_IMAGES} input images (received ${count}).`,
      { fixHint: `Provide ${MIN_IMAGES} to ${MAX_IMAGES} image paths as positional arguments or via --images a.png,b.png,...` }
    );
  }

  const grid = GRID_LAYOUTS[normAspect][count];
  const cellWidth = Math.floor(preset.width / grid.cols);
  const cellHeight = Math.floor(preset.height / grid.rows);

  return {
    aspect: normAspect,
    width: preset.width,
    height: preset.height,
    rows: grid.rows,
    cols: grid.cols,
    cellWidth,
    cellHeight
  };
}

/**
 * Compute a clear human-readable spatial position label for slot (row, col) in a rows x cols grid.
 * @param {number} row
 * @param {number} col
 * @param {number} rows
 * @param {number} cols
 * @returns {string}
 */
function getPositionLabel(row, col, rows, cols) {
  if (rows === 1) {
    if (cols === 2) return col === 0 ? 'left' : 'right';
    if (cols === 3) return col === 0 ? 'left' : (col === 1 ? 'center' : 'right');
  }
  if (cols === 1) {
    if (rows === 2) return row === 0 ? 'top' : 'bottom';
    if (rows === 3) return row === 0 ? 'top' : (row === 1 ? 'middle' : 'bottom');
  }

  const vName = rows === 2
    ? (row === 0 ? 'top' : 'bottom')
    : (row === 0 ? 'top' : (row === 1 ? 'middle' : 'bottom'));

  const hName = cols === 2
    ? (col === 0 ? 'left' : 'right')
    : (col === 0 ? 'left' : (col === 1 ? 'center' : 'right'));

  if (vName === 'middle' && hName === 'center') {
    return 'center';
  }
  return `${vName}-${hName}`;
}

/**
 * Build a crisp 1-paragraph prompt binding snippet describing every slot's spatial location
 * and instructing video models not to reproduce any grid or panel border geometry.
 * @param {{ aspect: string, grid: { rows: number, cols: number }, slots: Array<{ position_label: string, label: string }> }} info
 * @returns {string}
 */
function buildPromptBindingSnippet({ aspect, grid, slots }) {
  const bindings = (slots || [])
    .map(slot => `${slot.position_label} = ${slot.label}`)
    .join('; ');
  return (
    `Reference sheet layout (${aspect}, ${grid.rows}x${grid.cols} grid): ${bindings}. ` +
    `Use the attached reference sheet strictly for character, prop, and location identity; ` +
    `do NOT render any grid, panel borders, or split-screen layout.`
  );
}

function defaultLabelFromPath(filePath, index) {
  const base = path.basename(String(filePath || ''), path.extname(String(filePath || '')));
  const cleaned = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || `Reference ${index}`;
}

function resolveDefaultOutputPath(resolvedInputs, aspect, workspaceDir) {
  const hash = crypto.createHash('sha256');
  hash.update(`${aspect}\n`);
  for (const p of resolvedInputs) {
    let sig = p;
    try {
      const st = fs.statSync(p);
      sig = `${p}:${st.size}:${Math.floor(st.mtimeMs)}`;
    } catch {}
    hash.update(`${sig}\n`);
  }
  const digest = hash.digest('hex').slice(0, 12);
  return path.join(workspaceDir, 'renders', 'refsheets', `refsheet_${digest}.png`);
}

function probeOutputImage(imagePath, execFn = lifecycle.runExecFileSync) {
  let raw;
  try {
    raw = execFn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_name',
      '-of', 'json',
      config.toWinPath(imagePath)
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeoutKind: 'ffprobe'
    });
  } catch (err) {
    throw createRefsheetError(
      'REFSHEET_VERIFY_FAILED',
      `ffprobe failed to verify composed contact sheet: ${capabilities.maskPathValue(err && err.message ? err.message : String(err))}`,
      { fixHint: 'Ensure ffmpeg and ffprobe are installed and accessible on PATH.' }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(String(raw || '{}'));
  } catch {
    throw createRefsheetError(
      'REFSHEET_VERIFY_FAILED',
      'ffprobe returned unreadable JSON metadata for composed contact sheet.'
    );
  }

  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
  const width = Number(stream && stream.width) || 0;
  const height = Number(stream && stream.height) || 0;
  if (width <= 0 || height <= 0) {
    throw createRefsheetError(
      'REFSHEET_VERIFY_FAILED',
      `Composed contact sheet has invalid dimensions (${width}x${height}).`
    );
  }
  return { width, height, codec: (stream && stream.codec_name) || null };
}

/**
 * Build a multi-reference contact sheet from 2..9 input images using native FFmpeg scale/pad/xstack.
 *
 * @param {object} options
 * @param {string[]} [options.images] - Array of 2..9 input image file paths
 * @param {string|string[]} [options.labels] - Optional CSV or array of per-slot labels
 * @param {string} [options.aspect='16:9'] - '16:9' (1920x1080) or '9:16' (1080x1920)
 * @param {string|null} [options.out=null] - Optional output PNG path
 * @param {string} [options.workspaceDir] - Workspace root for resolving relative paths & default output
 * @param {Function} [options.execFn] - Optional subprocess executor override for unit tests
 * @returns {object} Structured REFSHEET_OK result
 */
function buildRefsheet(options = {}) {
  const workspaceDir = path.resolve(options.workspaceDir || config.WORKSPACE_DIR);
  const execFn = typeof options.execFn === 'function' ? options.execFn : lifecycle.runExecFileSync;
  const rawImages = Array.isArray(options.images) ? options.images : parseCsvList(options.images);
  const labels = parseCsvList(options.labels, { preserveEmpty: true });
  const aspect = options.aspect ? String(options.aspect).trim() : '16:9';

  // Validate aspect & image count up front
  const layout = computeGridLayout(rawImages.length, aspect);

  // Validate every input path for path traversal, existence, regular file & readability
  const resolvedInputs = [];
  for (let i = 0; i < rawImages.length; i++) {
    const raw = String(rawImages[i] || '').trim();
    if (hasUnsafePathTraversal(raw)) {
      throw createRefsheetError(
        'REFSHEET_UNSAFE_PATH',
        `Unsafe input path at slot ${i + 1}: "${capabilities.maskPathValue(raw)}" (path traversal or null byte rejected).`,
        { fixHint: 'Pass clean relative or absolute image file paths without ".." segments.' }
      );
    }

    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceDir, raw);
    if (!fs.existsSync(resolved)) {
      throw createRefsheetError(
        'REFSHEET_INPUT_NOT_FOUND',
        `Input image not found at slot ${i + 1}: "${capabilities.maskPathValue(raw)}".`,
        { fixHint: 'Verify every input image path exists before running ./videogen refsheet.' }
      );
    }

    let st;
    try {
      st = fs.statSync(resolved);
    } catch (err) {
      throw createRefsheetError(
        'REFSHEET_INVALID_INPUT',
        `Cannot stat input image at slot ${i + 1}: ${err.message}`
      );
    }

    if (!st.isFile() || st.size <= 0) {
      throw createRefsheetError(
        'REFSHEET_INVALID_INPUT',
        `Input at slot ${i + 1} must be a non-empty regular image file: "${capabilities.maskPathValue(raw)}".`,
        { fixHint: 'Pass valid image files (PNG/JPEG/WebP), not directories or empty files.' }
      );
    }

    try {
      fs.accessSync(resolved, fs.constants.R_OK);
    } catch {
      throw createRefsheetError(
        'REFSHEET_INVALID_INPUT',
        `Input image at slot ${i + 1} is not readable: "${capabilities.maskPathValue(raw)}".`
      );
    }

    resolvedInputs.push(resolved);
  }

  // Validate & resolve output path
  let resolvedOut;
  if (options.out !== undefined && options.out !== null && String(options.out).trim() !== '') {
    const rawOut = String(options.out).trim();
    if (hasUnsafePathTraversal(rawOut)) {
      throw createRefsheetError(
        'REFSHEET_UNSAFE_PATH',
        `Unsafe --out path: "${capabilities.maskPathValue(rawOut)}" (path traversal or null byte rejected).`,
        { fixHint: 'Specify an output path without ".." traversal segments (e.g. renders/refsheets/sheet.png).' }
      );
    }
    resolvedOut = path.isAbsolute(rawOut) ? path.resolve(rawOut) : path.resolve(workspaceDir, rawOut);
  } else {
    resolvedOut = resolveDefaultOutputPath(resolvedInputs, layout.aspect, workspaceDir);
  }

  try {
    lifecycle.assertSafeWriteTarget(resolvedOut);
  } catch (err) {
    throw createRefsheetError(
      'REFSHEET_UNSAFE_PATH',
      capabilities.maskPathValue(err.message),
      { fixHint: 'Choose a non-symlink output path inside your workspace or temp directory.' }
    );
  }

  const outDir = path.dirname(resolvedOut);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
    try {
      lifecycle.assertSafeWriteTarget(resolvedOut);
    } catch (err) {
      throw createRefsheetError('REFSHEET_UNSAFE_PATH', capabilities.maskPathValue(err.message));
    }
  }

  // Compute slots & FFmpeg filter_complex graph (scale + overlay onto #808080 cell to flatten RGBA alpha, then xstack + outer pad)
  const slots = [];
  const filterChains = [];
  const xstackInputs = [];
  const xstackCoords = [];

  for (let i = 0; i < resolvedInputs.length; i++) {
    const row = Math.floor(i / layout.cols);
    const col = i % layout.cols;
    const x = col * layout.cellWidth;
    const y = row * layout.cellHeight;
    const posLabel = getPositionLabel(row, col, layout.rows, layout.cols);
    const label = (labels[i] && labels[i].trim())
      ? labels[i].trim()
      : defaultLabelFromPath(resolvedInputs[i], i + 1);

    slots.push({
      index: i + 1,
      row,
      col,
      x,
      y,
      width: layout.cellWidth,
      height: layout.cellHeight,
      position_label: posLabel,
      label,
      source_path: formatDisplayPath(resolvedInputs[i], workspaceDir)
    });

    filterChains.push(
      `color=c=${NEUTRAL_BG_HEX}:s=${layout.cellWidth}x${layout.cellHeight}:d=1,trim=end_frame=1,setsar=1,format=rgb24[bg${i}]`,
      `[${i}:v]format=rgba,scale=${layout.cellWidth}:${layout.cellHeight}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[fg${i}]`,
      `[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2:shortest=1:format=rgb,setsar=1,format=rgb24[s${i}]`
    );
    xstackInputs.push(`[s${i}]`);
    xstackCoords.push(`${x}_${y}`);
  }

  // Compose via native xstack with neutral gray fill for empty trailing cells (zero baked-in text)
  filterChains.push(
    `${xstackInputs.join('')}xstack=inputs=${resolvedInputs.length}:layout=${xstackCoords.join('|')}:fill=${NEUTRAL_BG_HEX},` +
    `pad=${layout.width}:${layout.height}:0:0:color=${NEUTRAL_BG_HEX},format=rgb24[outv]`
  );
  const filterComplex = filterChains.join(';');

  const outExt = path.extname(resolvedOut).toLowerCase();
  const useExplicitPng = !outExt || outExt === '.png';
  const tmpExt = useExplicitPng ? '.png' : outExt;
  const tmpPath = `${resolvedOut}.tmp.${process.pid}.${Date.now()}${tmpExt}`;

  const ffmpegArgs = ['-nostdin', '-y', '-v', 'error'];
  for (const inputPath of resolvedInputs) {
    ffmpegArgs.push('-i', config.toWinPath(inputPath));
  }
  ffmpegArgs.push(
    '-filter_complex', filterComplex,
    '-map', '[outv]',
    '-frames:v', '1',
    '-update', '1'
  );
  if (useExplicitPng) {
    ffmpegArgs.push('-f', 'image2', '-c:v', 'png');
  }
  ffmpegArgs.push(config.toWinPath(tmpPath));

  try {
    try {
      execFn('ffmpeg', ffmpegArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutKind: 'ffmpeg'
      });
    } catch (err) {
      const stderrText = err && err.stderr ? String(err.stderr).trim() : '';
      const msg = stderrText || (err && err.message ? err.message : String(err));
      throw createRefsheetError(
        'REFSHEET_FFMPEG_FAILED',
        `FFmpeg failed to compose contact sheet: ${capabilities.maskPathValue(msg)}`,
        { fixHint: 'Verify all inputs are valid decodable images and ffmpeg is installed.' }
      );
    }

    const probed = probeOutputImage(tmpPath, execFn);
    if (probed.width !== layout.width || probed.height !== layout.height) {
      throw createRefsheetError(
        'REFSHEET_VERIFY_FAILED',
        `Expected ${layout.width}x${layout.height} output, got ${probed.width}x${probed.height}.`
      );
    }

    fs.renameSync(tmpPath, resolvedOut);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  const grid = { rows: layout.rows, cols: layout.cols };
  const promptBindingSnippet = buildPromptBindingSnippet({
    aspect: layout.aspect,
    grid,
    slots
  });

  return {
    ok: true,
    code: 'REFSHEET_OK',
    output_path: formatDisplayPath(resolvedOut, workspaceDir),
    aspect: layout.aspect,
    width: layout.width,
    height: layout.height,
    grid,
    slots,
    prompt_binding_snippet: promptBindingSnippet
  };
}

module.exports = {
  buildRefsheet,
  computeGridLayout,
  getPositionLabel,
  buildPromptBindingSnippet,
  parseCsvList,
  formatDisplayPath,
  hasUnsafePathTraversal,
  MIN_IMAGES,
  MAX_IMAGES,
  NEUTRAL_BG_HEX,
  ASPECT_PRESETS,
  GRID_LAYOUTS
};
