/**
 * A faster replacement for scratch-parser's unpack -> parse -> validate chain.
 *
 * scratch-parser inflates project.json with pako on the main thread, decodes it
 * with JSZip's hand-written UTF-8 loop, parses it with @turbowarp/json (after a
 * regex pass over the entire string), recompiles all four AJV schemas on every
 * load, and validates every element of every list against `scalarVal`. On a
 * project with a large project.json that is seconds of blocking work before a
 * single costume is requested.
 *
 * This module keeps the same `(input, isSprite, callback)` contract as
 * scratch-parser, but:
 *  - inflates with the platform's DecompressionStream when it is available,
 *  - decodes with TextDecoder in one pass,
 *  - uses native JSON.parse unless the text actually contains a backspace
 *    escape (the one thing scratch-parser's parser knows how to fix),
 *  - compiles the schemas once and drops the per-element list validation,
 *  - still falls back to sb3fix when validation fails, exactly as
 *    scratch-parser does.
 *
 * `VirtualMachine#setFastProjectLoading` decides which validator loadProject
 * uses; with it off scratch-parser is used unchanged.
 */
const JSZip = require('@turbowarp/jszip');
const log = require('../util/log');
const unpack = require('scratch-parser/lib/unpack');
const parse = require('scratch-parser/lib/parse');

/**
 * JSZip's compression id for a deflated entry.
 * @const {string}
 */
const DEFLATE_MAGIC = '\x08\x00';

const PROJECT_JSON_RE = /^([^/]*\/)?project\.json$/;
const SPRITE_JSON_RE = /^([^/]*\/)?sprite\.json$/;

// scratch-parser's schemas are shared objects: editing the list definition in
// place would also change validation on the scratch-parser path. Work on
// private copies so the two validators stay independent.
const clone = value => JSON.parse(JSON.stringify(value));

const ajv = require('ajv')();
const sb2Definitions = clone(require('scratch-parser/lib/sb2_definitions.json'));
const sb3Definitions = clone(require('scratch-parser/lib/sb3_definitions.json'));
const sb3ListDefinition = sb3Definitions.definitions && sb3Definitions.definitions.list;
if (sb3ListDefinition && Array.isArray(sb3ListDefinition.items) && sb3ListDefinition.items[1]) {
    // A list's contents are just JSON scalars. Walking every item is the single
    // most expensive part of validating a big project and checks nothing that
    // the VM would not already tolerate.
    delete sb3ListDefinition.items[1].items;
}
ajv.addSchema(sb2Definitions);
ajv.addSchema(sb3Definitions);

const validators = {
    3: {
        project: ajv.compile(clone(require('scratch-parser/lib/sb3_schema.json'))),
        sprite: ajv.compile(clone(require('scratch-parser/lib/sprite3_schema.json')))
    },
    2: {
        project: ajv.compile(clone(require('scratch-parser/lib/sb2_schema.json'))),
        sprite: ajv.compile(clone(require('scratch-parser/lib/sprite2_schema.json')))
    }
};

const validateOnce = function (isSprite, input, callback) {
    const kind = isSprite ? 'sprite' : 'project';
    const validate3 = validators[3][kind];
    if (validate3(input)) {
        input.projectVersion = 3;
        return callback(null, input);
    }

    const validate2 = validators[2][kind];
    if (validate2(input)) {
        input.projectVersion = 2;
        return callback(null, input);
    }

    callback({
        validationError: 'Could not parse as a valid SB2 or SB3 project.',
        sb3Errors: validate3.errors,
        sb2Errors: validate2.errors
    });
};

const validateWithFix = function (isSprite, input, callback) {
    validateOnce(isSprite, input, (error, result) => {
        if (!error) {
            callback(null, result);
            return;
        }
        try {
            // eslint-disable-next-line global-require
            const sb3fix = require('@turbowarp/sb3fix');
            const fixed = sb3fix.fixJSON(input, {platform: 'turbowarp'});
            validateOnce(isSprite, fixed, (fixedError, fixedResult) => {
                callback(fixedError ? error : null, fixedResult);
            });
        } catch (sb3fixError) {
            callback(error);
        }
    });
};

const parseProject = function (input, callback) {
    const hasBackspaceEscape = typeof input === 'string' &&
        (input.indexOf('\\b') !== -1 || input.indexOf('\\u0008') !== -1);
    if (typeof input === 'string' && !hasBackspaceEscape) {
        try {
            return callback(null, JSON.parse(input));
        } catch (e) {
            // Fall through for non-standard JSON supported by scratch-parser.
        }
    }
    return parse(input, callback);
};

/**
 * Is this a zip (sb3/sprite3), by its first two bytes?
 * @param {*} input Project data.
 * @returns {boolean} True if it starts with the zip signature.
 */
const looksLikeZip = function (input) {
    if (typeof input === 'string') return false;
    let bytes = null;
    if (input instanceof ArrayBuffer) {
        bytes = new Uint8Array(input, 0, Math.min(2, input.byteLength));
    } else if (ArrayBuffer.isView(input)) {
        bytes = new Uint8Array(input.buffer, input.byteOffset, Math.min(2, input.byteLength));
    }
    // 'PK'
    return !!bytes && bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
};

const unpackJson = function (input, isSprite, callback) {
    const bytes = input instanceof ArrayBuffer ?
        new Uint8Array(input) :
        new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    callback(null, [new TextDecoder().decode(bytes), null]);
};

/**
 * Read a zip entry as text using JSZip's own inflate and UTF-8 decode.
 * @param {object} entry A JSZip entry.
 * @returns {Promise<string>} The entry's text.
 */
const readEntryTextViaJSZip = function (entry) {
    // JSZip's UTF-8 decoder is a hand-written loop in the browser; TextDecoder
    // is the platform's, and is much cheaper on a multi-megabyte project.json.
    return entry.async('uint8array')
        .then(bytes => new TextDecoder().decode(bytes));
};

/**
 * Read a zip entry as text, letting the platform inflate it when it can.
 * JSZip inflates in JavaScript on the main thread; DecompressionStream does it
 * natively. Falls back to JSZip for anything unexpected.
 * @param {object} entry A JSZip entry.
 * @param {Function} onProgress Called with (loaded, total) bytes inflated.
 * @returns {Promise<string>} The entry's text.
 */
const readEntryText = function (entry, onProgress) {
    const data = entry._data;
    const canGoNative = typeof DecompressionStream !== 'undefined' &&
        typeof Blob !== 'undefined' &&
        typeof Response !== 'undefined' &&
        typeof TransformStream !== 'undefined' &&
        data && data.compressedContent &&
        data.compression && data.compression.magic === DEFLATE_MAGIC;
    if (!canGoNative) {
        log.warn('Unzipping the project the slow way; the native path was unavailable.');
        return readEntryTextViaJSZip(entry);
    }
    const total = data.uncompressedSize || 0;
    const compressedTotal = data.compressedSize || data.compressedContent.byteLength || 0;
    let compressedLoaded = 0;
    let lastProgress = -1;
    try {
        // Count the compressed input instead of routing the much larger output
        // through another transform just to update the loading screen.
        const counter = new TransformStream({
            transform (chunk, controller) {
                compressedLoaded += chunk.byteLength;
                const loaded = total && compressedTotal ?
                    Math.round((compressedLoaded / compressedTotal) * total) : compressedLoaded;
                const progress = Math.floor(total ? (loaded / total) * 100 : loaded / (1024 * 1024));
                if (progress !== lastProgress) {
                    lastProgress = progress;
                    onProgress(loaded, total || compressedTotal);
                }
                controller.enqueue(chunk);
            }
        });
        const inflated = new Blob([data.compressedContent]).stream()
            .pipeThrough(counter)
            .pipeThrough(new DecompressionStream('deflate-raw'));
        // Collect the bytes and decode them in one go rather than letting
        // Response.text() stitch the string together chunk by chunk.
        return new Response(inflated).arrayBuffer()
            .then(buffer => {
                // The zip directory recorded the expected size. A mismatch
                // means we decoded something other than this entry.
                if (total && buffer.byteLength !== total) {
                    return readEntryTextViaJSZip(entry);
                }
                return new TextDecoder().decode(buffer);
            })
            .catch(() => readEntryTextViaJSZip(entry));
    } catch (e) {
        return readEntryTextViaJSZip(entry);
    }
};

/**
 * Pull the json out of an sb3 ourselves rather than through scratch-parser,
 * which goes through JSZip's slow inflate and UTF-8 decode.
 * @param {*} input Zipped project data.
 * @param {boolean} isSprite Whether this is a sprite rather than a project.
 * @param {Function} callback Called with (error, [json, zip]).
 * @param {Function} onProgress Called with (loaded, total) while unzipping.
 * @returns {void}
 */
const unzipProject = function (input, isSprite, callback, onProgress) {
    JSZip.loadAsync(input)
        .then(zip => {
            const entry = zip.file(isSprite ? SPRITE_JSON_RE : PROJECT_JSON_RE)[0];
            if (!entry) {
                return Promise.reject(new Error('missing project or sprite json'));
            }
            return readEntryText(entry, onProgress).then(text => {
                callback(null, [text, zip]);
            });
        })
        .catch(error => {
            callback(`Failed to unzip and extract project.json, with error: ${error}`);
        });
};

/**
 * @param {*} input Project data.
 * @param {boolean} isSprite Whether to treat the input as a sprite.
 * @param {Function} callback Called with (error, [project, zip]).
 * @param {Function=} optOnProgress Called with (loaded, total) while unzipping.
 * @returns {void}
 */
module.exports = function (input, isSprite, callback, optOnProgress) {
    const onProgress = optOnProgress || function () {};
    const canDecode = typeof TextDecoder !== 'undefined' &&
        (input instanceof ArrayBuffer || ArrayBuffer.isView(input));
    const unpackProject = canDecode ? (looksLikeZip(input) ? unzipProject : unpackJson) : unpack;
    unpackProject(input, isSprite, (unpackError, unpackedProject) => {
        if (unpackError) {
            callback(unpackError);
            return;
        }
        // Let the browser paint the loading screen before JSON.parse blocks the
        // main thread on a large project.
        setTimeout(() => {
            parseProject(unpackedProject[0], (parseError, parsedProject) => {
                if (parseError) {
                    callback(parseError);
                    return;
                }
                validateWithFix(isSprite, parsedProject, (validationError, validatedProject) => {
                    if (validationError) {
                        callback(validationError);
                        return;
                    }
                    callback(null, [validatedProject, unpackedProject[1]]);
                });
            });
        }, 0);
    }, onProgress);
};
